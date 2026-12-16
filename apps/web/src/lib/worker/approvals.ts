import {
  parseApproval,
  type Approval,
  type ApprovalMessage,
  type ApprovalRequest,
} from "../ui/confirm-contract.ts";
import type { ApprovalMailbox } from "./approval-mailbox.ts";
import type { WorkerDiagnostics } from "./diagnostics.ts";
import type { JobWriter } from "../storage/index.ts";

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

interface Pending {
  request: ApprovalRequest;
  /** この確認を作った試行（begin が返した所有の印）。 */
  owner: symbol;
  /** この確認（pending）の識別子。ページは今のフォームの attempt と合う decide だけ送る。 */
  attempt: string;
  resolve(approval: Approval): void;
  decided: boolean;
  stop?(): void;
}

interface Processing {
  token: symbol;
  attempt: string;
  signal: AbortSignal | undefined;
  activity: AbortController;
  write?: Promise<void>;
  writer: JobWriter | undefined;
}

function key(accountId: string, jobId: string): string {
  return `${accountId}:${jobId}`;
}

const MAIL_POLL_MS = 500;

/**
 * 確認ページとの窓口（状態表 v2: docs/architecture.md 5 章、契約は ui/confirm-contract.ts）。
 * ジョブを処理するのは SW だけ。ページは get・decide を送り、SW は pending・accepted・released・closed を返す。
 * - SW が処理する間（begin〜finish）だけジョブを扱い、保留中の確認（S2）を持つ。
 * - finish は**ロックを放す前に**一度だけ呼ぶ。released（SW の待ちの終わり）か closed（ジョブの終わり）を送る。
 *   finish の後は、そのジョブについて何も送らない（U13）。
 * - accepted は、署名器が判断を受け取った後だけ送る。
 */
export class ApprovalHub {
  private readonly pending = new Map<string, Pending>();
  private readonly processing = new Map<string, Processing>();

  constructor(
    private readonly channel: Outbox,
    private readonly now: () => number,
    private readonly mailbox?: ApprovalMailbox,
    private readonly diagnostics?: WorkerDiagnostics<"worker">,
    /** B1 (t443): the SW event keeps the mailbox writes this hub does not await (`EventScopes.adopt`). */
    private readonly adopt?: (pending: Promise<unknown>) => void,
  ) {}

  /**
   * このジョブの SW の処理（一回の試行）を始める（ロックを取った直後）。返した印は、その試行の所有を表す。
   * 試行ごとの処理（approve のコールバックなど）は、この印を付けて呼ぶ。終わった試行の印は受け付けない。
   */
  begin(
    accountId: string,
    jobId: string,
    attempt: string = crypto.randomUUID(),
    signal?: AbortSignal,
    writer?: JobWriter,
  ): symbol {
    const token = Symbol("attempt");
    this.processing.set(key(accountId, jobId), {
      token,
      attempt,
      signal,
      activity: new AbortController(),
      writer,
    });
    return token;
  }

  /**
   * 処理を終える。**ロックを放す前に**一度だけ呼ぶ。保留を捨て、released か closed を送る。
   * 送るのはこの一回だけで、解放後に届いた get・decide には何も送らない。
   * 印が今の試行のものでなければ（古い試行の終了処理）、何もしない。
   */
  finish(
    accountId: string,
    jobId: string,
    ending: Ending,
    token?: symbol,
  ): Promise<void> | undefined {
    const id = key(accountId, jobId);
    const current = this.processing.get(id);
    if (current === undefined || (token !== undefined && current.token !== token)) return undefined;
    this.processing.delete(id);
    this.pending.get(id)?.stop?.();
    this.pending.delete(id);
    // The terminal reply takes precedence over any in-flight pending or accepted write.
    current.activity.abort();
    const reply =
      ending === "released"
        ? ({ type: "approval.released", accountId, jobId, attempt: current.attempt } as const)
        : ({ type: "approval.closed", accountId, jobId, reason: ending } as const);
    this.send(reply);
    return this.mailbox?.end(reply, current.attempt, current.signal, current.writer).catch(() => {
      this.diagnostics?.record("mailbox-failed", current.attempt);
    });
  }

  has(accountId: string, jobId: string): boolean {
    return this.pending.has(key(accountId, jobId));
  }

  private send(message: OutMessage): void {
    // BroadcastChannel の postMessage は送り先のオリジンを取らない（同じオリジンだけに届く）。
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
      this.channel.postMessage(message);
    } catch (error) {
      if (this.mailbox === undefined) throw error;
    }
  }

  private save(
    current: Processing,
    action: (mailbox: ApprovalMailbox) => Promise<void>,
  ): Promise<void> | undefined {
    const mailbox = this.mailbox;
    if (mailbox === undefined) return undefined;
    current.write = (current.write ?? Promise.resolve())
      .then(() => action(mailbox))
      .catch(() => {
        if (!current.activity.signal.aborted)
          this.diagnostics?.record("mailbox-failed", current.attempt);
      });
    this.adopt?.(current.write);
    return current.write;
  }

  private listen(id: string, entry: Pending, signal?: AbortSignal, writer?: JobWriter): void {
    const mailbox = this.mailbox;
    if (mailbox === undefined) return;
    let reading = false;
    const pull = async (): Promise<void> => {
      if (reading || this.pending.get(id) !== entry) return;
      reading = true;
      try {
        const decision = await mailbox.take(entry.request, entry.attempt, signal, writer);
        if (decision !== null && this.pending.get(id) === entry) this.receive(decision);
      } catch {
        if (signal?.aborted !== true) this.diagnostics?.record("mailbox-failed", entry.attempt);
      } finally {
        reading = false;
      }
    };
    const timer = setInterval(() => {
      void pull();
    }, MAIL_POLL_MS);
    entry.stop = () => {
      clearInterval(timer);
    };
  }

  private publish(current: Processing, entry: Pending): void {
    this.diagnostics?.record("ask", entry.attempt);
    const reply = {
      type: "approval.pending",
      request: entry.request,
      attempt: entry.attempt,
    } as const;
    this.send(reply);
    void this.save(current, async (mailbox) => {
      await mailbox.publish(reply, current.activity.signal, current.writer);
      this.diagnostics?.record("pending", entry.attempt);
    });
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
      attempt: current.attempt,
      resolve,
      decided: false,
    };
    this.pending.set(id, entry);
    this.publish(current, entry);
    this.listen(id, entry, current.activity.signal, current.writer);
    signal.addEventListener(
      "abort",
      () => {
        // 待ちの終わり。ページへの知らせは finish が（ロックを放す前に）まとめて送る。
        entry.stop?.();
        if (this.pending.get(id) === entry) this.pending.delete(id);
      },
      { once: true },
    );
    // accepted は、判断が署名器の待ちの連鎖に渡る瞬間（署名器が受け取った後）に送る。decide を受けた時点では
    // 送らない。署名器が先に待ちを終えていれば（abort）、この連鎖は動かず accepted も送らない。
    return promise.then((approval) => {
      if (this.processing.get(id)?.token === entry.owner) {
        const accepted = {
          type: "approval.accepted",
          accountId: notice.accountId,
          jobId: notice.jobId,
          attempt: entry.attempt,
        } as const;
        this.send(accepted);
        void this.save(current, (mailbox) =>
          mailbox.end(accepted, entry.attempt, current.activity.signal, current.writer),
        );
      }
      return approval;
    });
  }

  /** メールボックスや BroadcastChannel で届いたデータ。契約外・形の違うものは無視する。 */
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
    entry.stop?.();
    this.diagnostics?.record("decide", entry.attempt);
    entry.resolve(approval);
  }
}
