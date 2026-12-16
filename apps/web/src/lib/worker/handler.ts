// oxlint-disable import/max-dependencies -- the push handler ties notification and processing to the lock
/* oxlint-disable eslint/max-lines -- Keep the push lifecycle and lock ownership in one class. */
import type { PushMessage } from "@rime/api-types";
import {
  type AccountMessage,
  type Approval,
  type ApprovalRequest,
} from "../ui/confirm-contract.ts";
import { ApprovalHub, type Ending } from "./approvals.ts";
import type { WorkerDeps, WorkerSession } from "./handler-types.ts";
import { jobNotice, jobTag, repairNotice, updateNotice, type NoticeSpec } from "./notice.ts";
import { afterError, ending } from "./ending.ts";
import { parsePushMessage, type OperationalPush } from "./payload.ts";
import { Tenure } from "./tenure.ts";
import { MAILBOX_IO_MS } from "./approval-mailbox.ts";
import type { WorkerEvent } from "./diagnostics.ts";
import { withJobWriter, type JobWriter } from "../storage/index.ts";

export type { Notifier, SessionHooks, WorkerDeps, WorkerSession } from "./handler-types.ts";

/** 時刻が分からないときの処理枠（ミリ秒）。 */
const UNTRUSTED_FRAME_MS = 60_000;

type JobMessage = Extract<PushMessage, { type: "job" }>;
type JobEnding = Ending | "held";

function pageEnding(result: JobEnding): Ending {
  return result === "held" ? "released" : result;
}

/**
 * SW の push の処理（A10: 論理は lib、service-worker/index.ts は配線だけ。状態表は docs/architecture.md 5 章）。
 * どの push でも先に通知を出し（iOS は push ごとに表示を求める、設計書 4.3）、そのあと種類ごとに処理する。
 * 例外は外へ出さない。ジョブはロックを持つ間だけ処理し、ロックを放す前に必ずページへ終わりを知らせる。
 */
export class PushHandler {
  readonly hub: ApprovalHub;
  /** 処理中の試行に属する通知の個体。ロック解放後の片付けで、次の試行の通知を巻き込まない。 */
  private readonly active = new Map<string, Set<string>>();

  constructor(private readonly deps: WorkerDeps) {
    this.hub = new ApprovalHub(
      deps.approvalChannel,
      () => deps.now(),
      deps.approvalMailbox,
      deps.diagnostics,
      (pending) => deps.adopt?.(pending),
    );
  }

  /** push イベントの本文（復号済み・JSON 解析済み）を処理する。例外は投げない。 */
  async handle(
    data: unknown,
    keepAlive?: (cleanup: Promise<void>) => void,
    attempt: string = crypto.randomUUID(),
  ): Promise<void> {
    const trace = (event: WorkerEvent): void => this.deps.diagnostics?.record(event, attempt);
    trace("push");
    try {
      const message = parsePushMessage(data);
      if (message === null) {
        // 読めない push でも、通知を出さないと iOS は購読を失効させる。
        await this.show(updateNotice());
      } else if (message.type === "job") {
        await this.job(message, attempt, trace);
      } else {
        await this.other(message, keepAlive);
      }
    } catch (error) {
      this.deps.report?.("push", error);
    } finally {
      if (this.deps.diagnostics !== undefined) await this.deps.diagnostics.flush();
    }
  }

  /** BroadcastChannel の message。 */
  receiveApproval(data: unknown): void {
    try {
      this.hub.receive(data);
    } catch (error) {
      this.deps.report?.("approval", error);
    }
  }

  private async show(
    spec: NoticeSpec,
    instance?: string,
    trace?: (event: WorkerEvent) => void,
  ): Promise<void> {
    try {
      await this.deps.notifier.show(spec, instance);
    } catch (error) {
      // 通知の許可がない・ブラウザが拒んだ。署名の処理は続ける。
      this.deps.report?.("notification", error);
      trace?.("notification-failed");
    }
  }

  private async hide(tag: string, instance: string): Promise<void> {
    try {
      await this.deps.notifier.close(tag, instance);
    } catch (error) {
      this.deps.report?.("notification", error);
    }
  }

  /** U1: 通知（毎回）→ ロック → 処理 → 終わりの知らせ → ロックを放す（状態表 v2）。 */
  private async job(
    message: JobMessage,
    attempt: string,
    trace: (event: WorkerEvent) => void,
  ): Promise<void> {
    const { account_id: accountId, job_id: jobId, deadline } = message;
    const instance = crypto.randomUUID();
    // 通知は処理より先に、ジョブごとの tag で出す（再 push は置き換わる）。確認待ちの間の再 push で
    // 確認の通知を一般の文言に戻さない。
    await this.show(
      jobNotice(accountId, jobId, deadline, this.hub.has(accountId, jobId)),
      instance,
      trace,
    );
    const id = `${accountId}:${jobId}`;
    // 締め切りを過ぎた push はジョブを開かない（U11）。サーバの時刻で補正できていないときは、
    // 端末の時計だけで捨てず、サーバ（claim）に決めてもらう。
    const trusted = await this.deps.syncClock();
    const running = this.active.get(id);
    if (running !== undefined) {
      running.add(instance);
      return;
    }
    if (trusted && this.deps.now() >= deadline) return;
    const notices = new Set([instance]);
    this.active.set(id, notices);
    let outcome: JobEnding | null;
    try {
      outcome = await withJobWriter(
        this.deps.locks,
        accountId,
        jobId,
        // ロックが取れない: 同じジョブを SW の別の試行が処理している。何もしない。
        (writer) =>
          writer === null
            ? Promise.resolve(null)
            : this.locked(message, trusted, attempt, trace, writer),
      );
    } finally {
      this.active.delete(id);
    }
    if (outcome === "decided" || outcome === "expired" || outcome === "held") {
      const tag = jobTag(accountId, jobId);
      await Promise.all([...notices].map((shown) => this.hide(tag, shown)));
    }
  }

  /** ロックを持つ間の処理。どの経路でも finish（released か closed）を呼んでから返す。 */
  private async locked(
    message: JobMessage,
    trusted: boolean,
    attempt: string,
    trace: (event: WorkerEvent) => void,
    writer: JobWriter,
  ): Promise<JobEnding> {
    const { account_id: accountId, job_id: jobId } = message;
    const tenure = new Tenure(this.deps.approvalMailbox === undefined ? 0 : MAILBOX_IO_MS);
    const token = this.hub.begin(accountId, jobId, attempt, tenure.mailboxSignal, writer);
    let result: JobEnding = "released";
    try {
      result = await this.process(message, trusted, token, trace, tenure, writer);
    } catch (error) {
      this.deps.report?.("job", error);
    } finally {
      // ロックを放す前に、ページへ released か closed を一度だけ送る。
      tenure.start();
      try {
        const finishing = this.hub.finish(accountId, jobId, pageEnding(result), token);
        if (finishing !== undefined) this.deps.adopt?.(finishing);
        await Promise.race([finishing, tenure.expired]);
        trace(result);
      } finally {
        tenure.end();
      }
    }
    return result;
  }

  /**
   * 締め切りで通信を打ち切り、署名器の終わりを待たずにロックを放せるようにする。
   * 署名器が知らせた早い有効期限（ask の待ち）にも張り直す。そちらで切れたときは、ジョブは続くので released。
   */
  // oxlint-disable-next-line eslint/max-lines-per-function -- Keep cancellation, release and the final reply in one scope.
  private async process(
    message: JobMessage,
    trusted: boolean,
    token: symbol,
    trace: (event: WorkerEvent) => void,
    tenure: Tenure,
    writer: JobWriter,
  ): Promise<JobEnding> {
    const controller = new AbortController();
    const cut = Promise.withResolvers<Ending>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armFor = (ms: number, result: Ending): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort();
        tenure.start();
        cut.resolve(result);
      }, ms);
    };
    const arm = (until: number, result: Ending): void => {
      armFor(Math.max(0, (until - this.deps.now()) * 1000), result);
    };
    // 補正前は絶対時刻を使わず、経過時間の枠だけ置く（有効な claim を応答前に中断しない）。
    if (trusted) arm(message.deadline, "expired");
    else armFor(UNTRUSTED_FRAME_MS, "released");
    const work = this.run(
      message,
      trusted,
      token,
      {
        signal: controller.signal,
        releaseSignal: tenure.releaseSignal,
        onRelease: tenure.startRelease,
        trace,
        writer,
      },
      (until) => {
        // 署名器の ask の期限がジョブの締め切りより早いときは、SW の待ちの終わり（released）。
        if (trusted && until < message.deadline) arm(until, "released");
      },
    );
    try {
      const first = await Promise.race([
        work.then((result) => ({ result, cut: false })),
        cut.promise.then((result) => ({ result, cut: true })),
        // 署名器が先に失敗して release に入り、それが応答しない: 上限で諦めて終了処理とロックの解放へ。
        tenure.releaseExpired.then(() => ({ result: "released" as Ending, cut: true })),
      ]);
      tenure.start();
      if (first.cut) {
        controller.abort();
        // The signer's work lost the race: the event keeps it until it settles (its writes included).
        this.deps.adopt?.(work);
      }
      // release が先に時間切れになっても、保存の signal は共有の上限まで有効。
      const finishing = this.hub.finish(
        message.account_id,
        message.job_id,
        pageEnding(first.result),
        token,
      );
      if (finishing !== undefined) this.deps.adopt?.(finishing);
      // IDB の書き込みと release は同じ 5 秒を共有する。満了時は両方を打ち切る。
      await Promise.race([Promise.all([finishing, first.cut ? work : undefined]), tenure.expired]);
      return first.result;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async run(
    message: JobMessage,
    trusted: boolean,
    token: symbol,
    gate: {
      signal: AbortSignal;
      releaseSignal: AbortSignal;
      onRelease: () => void;
      trace: (event: WorkerEvent) => void;
      writer: JobWriter;
    },
    tighten: (until: number) => void,
  ): Promise<JobEnding> {
    let session: WorkerSession | null = null;
    try {
      session = await this.deps.open({
        approve: (notice, abort) => {
          // この試行の処理。終わった試行（通信の signal か所有期間が失効済み）のコールバックが遅れて戻っても、
          // 新しい試行が同じジョブを持つ間は何も出さない（U13）。
          if (gate.signal.aborted || gate.releaseSignal.aborted)
            return Promise.withResolvers<Approval>().promise;
          tighten(notice.deadline);
          return this.approve(notice, abort, message.deadline, token, gate.trace);
        },
        signal: gate.signal,
        releaseSignal: gate.releaseSignal,
        onRelease: gate.onRelease,
        jobId: message.job_id,
        writer: gate.writer,
        trace: gate.trace,
      });
      if (session === null) return "released";
      const result = await session.handlePush(message);
      // 先着端末が確認する。こちらの通知だけを片付け、再配送されたら新しく claim する。
      if (session.claimHeld()) return "held";
      return await ending(result, session, trusted && this.deps.now() >= message.deadline);
    } catch (error) {
      this.deps.report?.("job", error);
      return await afterError(session, trusted && this.deps.now() >= message.deadline);
    } finally {
      session?.close();
    }
  }

  /**
   * T4: 確認が要るとき、判断の受け渡し（hub）を先に整え、通知は待たずに出す。
   * 通知の表示が遅れても、ページの判断は署名器へ渡る（accepted は署名器が待っている間だけ）。
   * 処理が終わってから表示された確認の通知は、表示のあとで片付ける。
   */
  private approve(
    notice: ApprovalRequest,
    signal: AbortSignal,
    deadline: number,
    token: symbol,
    trace: (event: WorkerEvent) => void,
  ): Promise<Approval> {
    const decision = this.hub.approve(notice, signal, token);
    if (this.hub.has(notice.accountId, notice.jobId)) {
      const key = `${notice.accountId}:${notice.jobId}`;
      const instance = crypto.randomUUID();
      this.active.get(key)?.add(instance);
      void this.show(jobNotice(notice.accountId, notice.jobId, deadline, true), instance, trace);
    }
    return decision;
  }

  private async other(
    message: Exclude<OperationalPush, JobMessage>,
    keepAlive?: (cleanup: Promise<void>) => void,
  ): Promise<void> {
    const instance = crypto.randomUUID();
    const notice =
      message.type === "devices_changed" && message.repair_target_count !== undefined
        ? repairNotice(message.repair_target_count)
        : updateNotice();
    const cleanup = this.deps.reserveUpdate?.(instance).catch((error: unknown) => {
      this.deps.report?.("notification", error);
    });
    if (cleanup !== undefined) keepAlive?.(cleanup);
    await this.show(notice, instance);
    // enrollment は画面が取り直すための合図だけ（SW は何も取りに行かない）。
    let relevant = message.type === "enrollment";
    if (message.type !== "enrollment") {
      relevant = await this.withSession(message);
    }
    // 画面は 30 秒おきと前面に戻ったときにも取り直す。ここで知らせるのは早める合図。
    if (relevant) {
      this.notifyPages(message.type);
      if (message.type === "revoked") await this.deps.onRevoked?.(message.account_id);
    }
  }

  /** sync・devices_changed・revoked: 取りに行く側。画面に知らせてよいときだけ true。 */
  private async withSession(
    message: Exclude<OperationalPush, JobMessage | { type: "enrollment" }>,
  ): Promise<boolean> {
    let session: WorkerSession | null = null;
    try {
      if (message.type === "revoked" && this.deps.revokeCurrent !== undefined)
        return await this.deps.revokeCurrent(message);
      session = await this.deps.open({
        approve: () => Promise.reject(new Error("no approval for this push")),
        signal: AbortSignal.timeout(25_000),
        releaseSignal: AbortSignal.abort(),
      });
      if (session === null) return message.type === "devices_changed";
      if (message.type === "revoked") return (await session.applyRevoked(message)) === "handled";
      if (message.type === "devices_changed") {
        // 開いている画面がなくても一覧を最新にしてから知らせる。取れなくても画面は自分で取り直す。
        await session.refreshDevices().catch((error: unknown) => {
          this.deps.report?.("devices", error);
        });
        return true;
      }
      // 署名器が権限ログを head まで取り込む（lib/sync の catchUp）。
      await session.handlePush(message);
      return true;
    } catch (error) {
      this.deps.report?.(message.type, error);
      return message.type === "devices_changed";
    } finally {
      session?.close();
    }
  }

  private notifyPages(type: AccountMessage["type"]): void {
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
      this.deps.accountChannel.postMessage({ type });
    } catch (error) {
      this.deps.report?.("account-channel", error);
    }
  }
}
