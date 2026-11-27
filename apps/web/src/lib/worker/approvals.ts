import type { Nip46Method, Permissions } from "../policy/index.ts";
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";

export interface Outbox {
  postMessage(message: ApprovalMessage): void;
}

const HEX32 = /^[0-9a-f]{64}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function permissions(value: unknown): Permissions | null {
  if (!record(value)) return null;
  const { methods, kinds } = value;
  if (!Array.isArray(methods) || !Array.isArray(kinds)) return null;
  const copiedMethods: Nip46Method[] = [];
  for (const method of methods) {
    // 値の意味の検査は署名器（policy）が行う。ここでは形と大きさだけ見て、入力のコピーを渡す。
    if (typeof method !== "string" || method.length > 64 || copiedMethods.length >= 64) return null;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 文字列であることだけ確かめた。
    copiedMethods.push(method as Nip46Method);
  }
  const copiedKinds: { from: number; to: number }[] = [];
  for (const kind of kinds) {
    if (
      !record(kind) ||
      !integer(kind["from"]) ||
      !integer(kind["to"]) ||
      copiedKinds.length >= 1024
    )
      return null;
    copiedKinds.push({ from: kind["from"], to: kind["to"] });
  }
  return { methods: copiedMethods, kinds: copiedKinds };
}

/** ページから来た判断を、契約の形だけ通して作り直す。違えば null。 */
export function parseApproval(value: unknown): Approval | null {
  if (!record(value)) return null;
  if (value["kind"] === "deny") return { kind: "deny" };
  if (value["kind"] !== "allow") return null;
  const granted = permissions(value["permissions"]);
  return granted === null ? null : { kind: "allow", permissions: granted };
}

interface Pending {
  request: ApprovalRequest;
  resolve(approval: Approval): void;
  decided: boolean;
}

function key(accountId: string, jobId: string): string {
  return `${accountId}:${jobId}`;
}

/**
 * 確認ページとの BroadcastChannel の窓口（契約は ui/confirm-contract.ts）。
 * SW が処理中のジョブの保留中の要求を持ち、ページの approval.get に詳細を、approval.decide に受理を返す。
 */
export class ApprovalHub {
  private readonly pending = new Map<string, Pending>();
  private readonly processing = new Set<string>();

  constructor(
    private readonly channel: Outbox,
    private readonly now: () => number,
  ) {}

  /** このジョブを SW が処理している間だけ呼ぶ。始めと終わりで対にする。 */
  begin(accountId: string, jobId: string): void {
    this.processing.add(key(accountId, jobId));
  }

  end(accountId: string, jobId: string): void {
    this.processing.delete(key(accountId, jobId));
  }

  has(accountId: string, jobId: string): boolean {
    return this.pending.has(key(accountId, jobId));
  }

  private send(message: ApprovalMessage): void {
    // BroadcastChannel の postMessage は送り先のオリジンを取らない（同じオリジンだけに届く）。
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
    this.channel.postMessage(message);
  }

  /** lib/signer の approve に渡す。締め切り・リース終了の abort で閉じて、ページに知らせる。 */
  approve(notice: ApprovalRequest, signal: AbortSignal): Promise<Approval> {
    const id = key(notice.accountId, notice.jobId);
    const { promise, resolve } = Promise.withResolvers<Approval>();
    const entry: Pending = { request: notice, resolve, decided: false };
    this.pending.set(id, entry);
    // ページはすでに approval.get で待っているかもしれない。待たせずにこちらから詳細を送る。
    this.send({ type: "approval.pending", request: notice });
    signal.addEventListener(
      "abort",
      () => {
        if (this.pending.get(id) !== entry) return;
        this.pending.delete(id);
        if (!entry.decided) {
          this.send({
            type: "approval.closed",
            accountId: notice.accountId,
            jobId: notice.jobId,
            reason: "expired",
          });
        }
      },
      { once: true },
    );
    return promise;
  }

  /** BroadcastChannel で届いたデータ。契約外・形の違うものは無視する。 */
  receive(data: unknown): void {
    if (!record(data)) return;
    const { type, accountId, jobId } = data;
    if (
      (type !== "approval.get" && type !== "approval.decide") ||
      typeof accountId !== "string" ||
      typeof jobId !== "string" ||
      !HEX32.test(accountId) ||
      !HEX32.test(jobId)
    ) {
      return;
    }
    const id = key(accountId, jobId);
    const entry = this.pending.get(id);
    if (type === "approval.get") {
      if (entry !== undefined) {
        if (entry.decided)
          this.send({ type: "approval.closed", accountId, jobId, reason: "decided" });
        else this.send({ type: "approval.pending", request: entry.request });
      } else if (!this.processing.has(id)) {
        // 処理中なのにまだ詳細がない間は答えない（ページが「終了」と誤解する）。
        this.send({ type: "approval.closed", accountId, jobId, reason: "unknown" });
      }
      return;
    }
    if (entry === undefined) {
      if (!this.processing.has(id))
        this.send({ type: "approval.closed", accountId, jobId, reason: "unknown" });
      return;
    }
    if (entry.decided) {
      this.send({ type: "approval.closed", accountId, jobId, reason: "decided" });
      return;
    }
    const approval = parseApproval(data["approval"]);
    if (approval === null) return;
    if (this.now() >= entry.request.deadline) {
      this.send({ type: "approval.closed", accountId, jobId, reason: "expired" });
      return;
    }
    entry.decided = true;
    entry.resolve(approval);
    this.send({ type: "approval.accepted", accountId, jobId });
  }
}
