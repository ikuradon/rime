import { isPermissions } from "../sync/wire.ts";
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";

export type OutMessage = ApprovalMessage;

export interface Outbox {
  postMessage(message: OutMessage): void;
}

/** ジョブが終わった（decided・expired）か、SW の処理だけが終わった（released）か。 */
export type Ending = "released" | "decided" | "expired";

const HEX32 = /^[0-9a-f]{64}$/u;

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
  /** この確認を作った試行（begin が返した所有の印）。 */
  owner: symbol;
  /** この確認（pending）の識別子。ページは今のフォームの attempt と合う decide だけ送る。 */
  attempt: string;
  resolve(approval: Approval): void;
  decided: boolean;
}

function key(accountId: string, jobId: string): string {
  return `${accountId}:${jobId}`;
}

/** 試行の識別子（SW の一回の確認）。再配送の後の新しい pending は新しい attempt になる。 */
function newAttempt(): string {
  return crypto.randomUUID();
}

/**
 * 確認ページとの BroadcastChannel の窓口（状態表 v2: docs/architecture.md 5 章、契約は ui/confirm-contract.ts）。
 * ジョブを処理するのは SW だけ。ページは get・decide を送り、SW は pending・accepted・released・closed を返す。
 * - SW が処理する間（begin〜finish）だけジョブを扱い、保留中の確認（S2）を持つ。
 * - finish は**ロックを放す前に**一度だけ呼ぶ。released（SW の待ちの終わり）か closed（ジョブの終わり）を送る。
 *   finish の後は、そのジョブについて何も送らない（U13）。
 * - accepted は、署名器が判断を受け取った後だけ送る。
 */
export class ApprovalHub {
  private readonly pending = new Map<string, Pending>();
  private readonly processing = new Map<string, { token: symbol; attempt: string }>();

  constructor(
    private readonly channel: Outbox,
    private readonly now: () => number,
  ) {}

  /**
   * このジョブの SW の処理（一回の試行）を始める（ロックを取った直後）。返した印は、その試行の所有を表す。
   * 試行ごとの処理（approve のコールバックなど）は、この印を付けて呼ぶ。終わった試行の印は受け付けない。
   */
  begin(accountId: string, jobId: string): symbol {
    const token = Symbol("attempt");
    this.processing.set(key(accountId, jobId), { token, attempt: newAttempt() });
    return token;
  }

  /**
   * 処理を終える。**ロックを放す前に**一度だけ呼ぶ。保留を捨て、released か closed を送る。
   * 送るのはこの一回だけで、解放後に届いた get・decide には何も送らない。
   * 印が今の試行のものでなければ（古い試行の終了処理）、何もしない。
   */
  finish(accountId: string, jobId: string, ending: Ending, token?: symbol): void {
    const id = key(accountId, jobId);
    const current = this.processing.get(id);
    if (current === undefined || (token !== undefined && current.token !== token)) return;
    this.processing.delete(id);
    this.pending.delete(id);
    this.send(
      ending === "released"
        ? { type: "approval.released", accountId, jobId, attempt: current.attempt }
        : { type: "approval.closed", accountId, jobId, reason: ending },
    );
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
   * lib/signer の approve に渡す。処理中でないジョブ・終わった待ち（abort 済み）では何も登録せず、
   * 判断が来ない待ちにする（署名器はすでに待ちを終えている）。
   */
  approve(notice: ApprovalRequest, signal: AbortSignal, token?: symbol): Promise<Approval> {
    const id = key(notice.accountId, notice.jobId);
    const { promise, resolve } = Promise.withResolvers<Approval>();
    const current = this.processing.get(id);
    // 試行の印が今の試行のものでなければ（終わった試行のコールバックが遅れて戻った）、何も出さない。
    if (
      current === undefined ||
      (token !== undefined && current.token !== token) ||
      signal.aborted
    ) {
      return promise;
    }
    const entry: Pending = {
      request: notice,
      owner: current.token,
      attempt: newAttempt(),
      resolve,
      decided: false,
    };
    this.pending.set(id, entry);
    // released は、今ページが出しているフォームの attempt で送る（待ちが先に終わっても覚えておく）。
    this.processing.set(id, { token: current.token, attempt: entry.attempt });
    // ページはすでに approval.get で待っているかもしれない。待たせずにこちらから詳細を送る。
    this.send({ type: "approval.pending", request: notice, attempt: entry.attempt });
    signal.addEventListener(
      "abort",
      () => {
        // 待ちの終わり。ページへの知らせは finish が（ロックを放す前に）まとめて送る。
        if (this.pending.get(id) === entry) this.pending.delete(id);
      },
      { once: true },
    );
    // accepted は、判断が署名器の待ちの連鎖に渡る瞬間（署名器が受け取った後）に送る。decide を受けた時点では
    // 送らない。署名器が先に待ちを終えていれば（abort）、この連鎖は動かず accepted も送らない。
    return promise.then((approval) => {
      if (this.processing.get(id)?.token === entry.owner) {
        this.send({
          type: "approval.accepted",
          accountId: notice.accountId,
          jobId: notice.jobId,
          attempt: entry.attempt,
        });
      }
      return approval;
    });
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
    // 保留がない（処理していない・まだ確認が出ていない・終わった）ときは何も答えない（U9）。
    const entry = this.pending.get(key(accountId, jobId));
    if (entry === undefined) return;
    if (type === "approval.get") {
      // 判断を受け付け済みなら、完了の知らせ（finish）が続く。ここでは何も送らない。
      if (!entry.decided) {
        this.send({ type: "approval.pending", request: entry.request, attempt: entry.attempt });
      }
      return;
    }
    if (entry.decided || data["attempt"] !== entry.attempt) return;
    const approval = parseApproval(data["approval"]);
    if (approval === null) return;
    // 期限（署名器の ask の期限・ジョブの締め切り）を過ぎて届いた判断は受け付けない。何も送らない:
    // released・closed は終了処理（finish）が一度だけ送る。
    if (this.now() >= entry.request.deadline) return;
    entry.decided = true;
    entry.resolve(approval);
  }
}
