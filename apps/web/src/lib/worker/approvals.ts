import { isPermissions } from "../sync/wire.ts";
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";

/** 状態表（docs/architecture.md 5 章）で足された、SW の待ちが終わったがジョブは終わっていない知らせ。 */
export type ReleasedMessage = { type: "approval.released"; accountId: string; jobId: string };
export type OutMessage = ApprovalMessage | ReleasedMessage;

export interface Outbox {
  postMessage(message: OutMessage): void;
}

/** ジョブが終わった（decided・expired）か、SW の処理だけが終わった（released）か。 */
export type Ending = "released" | "decided" | "expired";

const HEX32 = /^[0-9a-f]{64}$/u;
const REMEMBERED = 64;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * ページから来た判断を、署名器の権限ログと同じ検査（sync/wire.ts の isPermissions）を通してから、
 * 入力のコピーとして作り直す。違えば null（受理せず、有効な判断をやり直せる）。
 */
export function parseApproval(value: unknown): Approval | null {
  if (!record(value)) return null;
  if (value["kind"] === "deny") return { kind: "deny" };
  const granted = value["permissions"];
  if (value["kind"] !== "allow" || !isPermissions(granted)) return null;
  return {
    kind: "allow",
    permissions: {
      methods: [...granted.methods],
      kinds: granted.kinds.map(({ from, to }) => ({ from, to })),
    },
  };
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
 * 確認ページとの BroadcastChannel の窓口（状態表 docs/architecture.md 5 章、契約は ui/confirm-contract.ts）。
 * - SW がロックを持つ間（begin〜finish）だけジョブを扱い、保留中の要求（S2）を持つ。
 * - finish は**ロックを放す前に**一度だけ呼ぶ。released（処理だけの終わり）か closed（ジョブの終わり）を送る。
 * - ロックを持たないジョブについて、状態を作り出す通知（pending・accepted）は送らない。
 */
export class ApprovalHub {
  private readonly pending = new Map<string, Pending>();
  private readonly processing = new Set<string>();
  /** 終わったジョブの最後の知らせ。遅れて届いた approval.get・decide に同じ答えを返す（締め切りまで）。 */
  private readonly ended = new Map<string, { message: OutMessage; deadline: number }>();

  constructor(
    private readonly channel: Outbox,
    private readonly now: () => number,
  ) {}

  /** このジョブの SW の処理を始める（ロックを取った直後）。 */
  begin(accountId: string, jobId: string): void {
    const id = key(accountId, jobId);
    this.ended.delete(id);
    this.processing.add(id);
  }

  /** 処理を終える（ロックを放す前）。保留を捨て、released か closed を一度だけ送る。 */
  finish(accountId: string, jobId: string, ending: Ending, deadline: number): void {
    const id = key(accountId, jobId);
    if (!this.processing.delete(id)) return;
    this.pending.delete(id);
    const message: OutMessage =
      ending === "released"
        ? { type: "approval.released", accountId, jobId }
        : { type: "approval.closed", accountId, jobId, reason: ending };
    this.ended.set(id, { message, deadline });
    for (const [old, entry] of this.ended) {
      if (this.ended.size <= REMEMBERED && entry.deadline > this.now()) break;
      this.ended.delete(old);
    }
    this.send(message);
  }

  has(accountId: string, jobId: string): boolean {
    return this.pending.has(key(accountId, jobId));
  }

  private send(message: OutMessage): void {
    // BroadcastChannel の postMessage は送り先のオリジンを取らない（同じオリジンだけに届く）。
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
    this.channel.postMessage(message);
  }

  /**
   * lib/signer の approve に渡す。ロックを持たないジョブ・終わった待ち（abort 済み）では何も登録せず、
   * 判断が来ない待ちにする（署名器はすでに待ちを終えている）。
   */
  approve(notice: ApprovalRequest, signal: AbortSignal): Promise<Approval> {
    const id = key(notice.accountId, notice.jobId);
    const { promise, resolve } = Promise.withResolvers<Approval>();
    if (!this.processing.has(id) || signal.aborted) return promise;
    const entry: Pending = { request: notice, resolve, decided: false };
    this.pending.set(id, entry);
    // ページはすでに approval.get で待っているかもしれない。待たせずにこちらから詳細を送る。
    this.send({ type: "approval.pending", request: notice });
    signal.addEventListener(
      "abort",
      () => {
        // 待ちの終わり。ページへの知らせは finish が（ロックを放す前に）まとめて送る。
        if (this.pending.get(id) === entry) this.pending.delete(id);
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
    if (entry === undefined) {
      // 保留がない。終わった後なら同じ知らせを返す（released・closed。ページはこれでロックの取得か終了表示に進む）。
      // 処理中でまだ詳細がないとき、または SW が知らないジョブには答えない（ページはロックを取って代行する）。
      const last = this.ended.get(id);
      if (last !== undefined && !this.processing.has(id)) this.send(last.message);
      return;
    }
    if (type === "approval.get") {
      // 判断を受け付け済みなら、完了の知らせ（finish）が続く。ここでは何も送らない。
      if (!entry.decided) this.send({ type: "approval.pending", request: entry.request });
      return;
    }
    if (entry.decided) return;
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
