import type { PushMessage } from "@rime/api-types";
import type { PushResult, SignerOptions } from "../signer/index.ts";
import {
  jobLockName,
  type AccountMessage,
  type Approval,
  type ApprovalRequest,
} from "../ui/confirm-contract.ts";
import { ApprovalHub, type Ending, type Outbox } from "./approvals.ts";
import { jobNotice, jobTag, updateNotice, type NoticeSpec } from "./notice.ts";
import { ending } from "./ending.ts";
import { parsePushMessage } from "./payload.ts";

/** push を受けた SW が一件の処理に使う、この端末のアカウントの窓口。 */
export interface WorkerSession {
  handlePush(message: PushMessage): Promise<PushResult>;
  /** 自分の鍵宛ての revoked の後始末（照会・compare-and-delete・権限ログの消去）。 */
  /** この処理の中で、サーバがジョブの確定した終わり（job_closed など）を返したか。 */
  jobEnded(): boolean;
  applyRevoked(message: Extract<PushMessage, { type: "revoked" }>): Promise<"handled" | "ignored">;
  /** devices_changed: GET /v1/devices を取り直して、見えた持ち分を保存する。 */
  refreshDevices(): Promise<void>;
  close(): void;
}

export interface SessionHooks {
  approve: NonNullable<SignerOptions["approve"]>;
  /** ジョブの締め切りで abort する。通信（fetch）はこれで打ち切る。 */
  signal: AbortSignal;
}

export interface Notifier {
  /** 許可がない・失敗のときは例外。呼び出し側が握る。 */
  show(spec: NoticeSpec): Promise<void>;
  close(tag: string): Promise<void>;
}

export interface WorkerDeps {
  /** 端末がアカウントに入っていなければ null。 */
  open(hooks: SessionHooks): Promise<WorkerSession | null>;
  notifier: Notifier;
  approvalChannel: Outbox;
  accountChannel: { postMessage(message: AccountMessage): void };
  locks: {
    request<T>(
      name: string,
      options: { ifAvailable: true },
      callback: (lock: object | null) => Promise<T>,
    ): Promise<T>;
  };
  /** UNIX 秒。サーバに補正した時刻（署名器の api.now() と同じ時計）。 */
  now(): number;
  /** サーバの時刻で補正できたか（できる間は true を返す）。できなければ端末の時計だけで期限切れと決めない。 */
  syncClock(): Promise<boolean>;
  /** 想定外の例外の記録。秘密を含めない（名前だけ）。 */
  report?(where: string, error: unknown): void;
}

type JobMessage = Extract<PushMessage, { type: "job" }>;

/**
 * SW の push の処理（A10: 論理は lib、service-worker/index.ts は配線だけ。状態表は docs/architecture.md 5 章）。
 * どの push でも先に通知を出し（iOS は push ごとに表示を求める、設計書 4.3）、そのあと種類ごとに処理する。
 * 例外は外へ出さない。ジョブはロックを持つ間だけ処理し、ロックを放す前に必ずページへ終わりを知らせる。
 */
export class PushHandler {
  readonly hub: ApprovalHub;
  private readonly active = new Set<string>();
  /** 確認の通知の表示（待たずに出す）。ジョブが終わってから表示された場合も片付けるために覚える。 */
  private readonly askShown = new Map<string, Promise<void>>();

  constructor(private readonly deps: WorkerDeps) {
    this.hub = new ApprovalHub(deps.approvalChannel, () => deps.now());
  }

  /** push イベントの本文（復号済み・JSON 解析済み）を処理する。例外は投げない。 */
  async handle(data: unknown): Promise<void> {
    try {
      const message = parsePushMessage(data);
      if (message === null) {
        // 読めない push でも、通知を出さないと iOS は購読を失効させる。
        await this.show(updateNotice());
      } else if (message.type === "job") {
        await this.job(message);
      } else {
        await this.other(message);
      }
    } catch (error) {
      this.deps.report?.("push", error);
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

  private async show(spec: NoticeSpec): Promise<void> {
    try {
      await this.deps.notifier.show(spec);
    } catch (error) {
      // 通知の許可がない・ブラウザが拒んだ。署名の処理は続ける。
      this.deps.report?.("notification", error);
    }
  }

  private async hide(tag: string): Promise<void> {
    try {
      await this.deps.notifier.close(tag);
    } catch (error) {
      this.deps.report?.("notification", error);
    }
  }

  /** T1: 通知（毎回）→ ロック → 処理 → 終わりの知らせ → ロックを放す。 */
  private async job(message: JobMessage): Promise<void> {
    const { account_id: accountId, job_id: jobId, deadline } = message;
    // 通知は処理より先に、ジョブごとの tag で出す（再 push は置き換わる）。確認待ちの間の再 push で
    // 確認の通知を一般の文言に戻さない。
    await this.show(jobNotice(accountId, jobId, deadline, this.hub.has(accountId, jobId)));
    const id = `${accountId}:${jobId}`;
    // 締め切りを過ぎた push はジョブを開かない（T14）。サーバの時刻で補正できていないときは、
    // 端末の時計だけで捨てず、サーバ（claim）に決めてもらう。
    const trusted = await this.deps.syncClock();
    if (this.active.has(id) || (trusted && this.deps.now() >= deadline)) return;
    this.active.add(id);
    try {
      const outcome = await this.deps.locks.request(
        jobLockName(accountId, jobId),
        { ifAvailable: true },
        // ロックが取れない: ページが処理している。SW は何もしない。
        (lock) => (lock === null ? Promise.resolve(null) : this.locked(message, trusted)),
      );
      if (outcome === "decided" || outcome === "expired") {
        const tag = jobTag(accountId, jobId);
        const late = this.askShown.get(id);
        await this.hide(tag);
        // 確認の通知の表示がまだ終わっていなければ、表示のあとにもう一度片付ける。
        if (late !== undefined) void late.then(() => this.hide(tag));
      }
      this.askShown.delete(id);
    } finally {
      this.active.delete(id);
    }
  }

  /** ロックを持つ間の処理。どの経路でも finish（released か closed）を呼んでから返す。 */
  private async locked(message: JobMessage, trusted: boolean): Promise<Ending> {
    const { account_id: accountId, job_id: jobId } = message;
    this.hub.begin(accountId, jobId);
    let result: Ending = "released";
    try {
      result = await this.process(message, trusted);
    } catch (error) {
      this.deps.report?.("job", error);
    } finally {
      // ロックを放す前に、ページへ released か closed を一度だけ送る。
      this.hub.finish(accountId, jobId, result);
    }
    return result;
  }

  /**
   * 締め切りで通信を打ち切り、署名器の終わりを待たずにロックを放せるようにする。
   * 署名器が知らせた早い有効期限（ask の待ち）にも張り直す。そちらで切れたときは、ジョブは続くので released。
   */
  private async process(message: JobMessage, trusted: boolean): Promise<Ending> {
    const controller = new AbortController();
    const cut = Promise.withResolvers<Ending>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (until: number, result: Ending): void => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          controller.abort();
          cut.resolve(result);
        },
        Math.max(0, (until - this.deps.now()) * 1000),
      );
    };
    // サーバの時刻に補正できていない間は、端末の時計だけでジョブの終わりと確定しない。
    arm(message.deadline, trusted ? "expired" : "released");
    try {
      return await Promise.race([
        this.run(message, trusted, controller.signal, (until) => {
          if (until < message.deadline) arm(until, "released");
        }),
        cut.promise,
      ]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async run(
    message: JobMessage,
    trusted: boolean,
    signal: AbortSignal,
    tighten: (until: number) => void,
  ): Promise<Ending> {
    let session: WorkerSession | null = null;
    try {
      session = await this.deps.open({
        approve: (notice, abort) => {
          tighten(notice.deadline);
          return this.approve(notice, abort, message.deadline);
        },
        signal,
      });
      if (session === null) return "released";
      const result = await session.handlePush(message);
      return ending(result, session.jobEnded(), trusted && this.deps.now() >= message.deadline);
    } catch (error) {
      this.deps.report?.("job", error);
      return session?.jobEnded() === true ? "decided" : "released";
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
  ): Promise<Approval> {
    const decision = this.hub.approve(notice, signal);
    if (this.hub.has(notice.accountId, notice.jobId)) {
      const key = `${notice.accountId}:${notice.jobId}`;
      this.askShown.set(key, this.show(jobNotice(notice.accountId, notice.jobId, deadline, true)));
    }
    return decision;
  }

  private async other(message: Exclude<PushMessage, JobMessage>): Promise<void> {
    await this.show(updateNotice());
    // enrollment は画面が取り直すための合図だけ（SW は何も取りに行かない）。
    let relevant = message.type === "enrollment";
    if (message.type !== "enrollment") {
      relevant = await this.withSession(message);
    }
    // 画面は 30 秒おきと前面に戻ったときにも取り直す。ここで知らせるのは早める合図。
    if (relevant) this.notifyPages(message.type);
  }

  /** sync・devices_changed・revoked: 取りに行く側。画面に知らせてよいときだけ true。 */
  private async withSession(
    message: Exclude<PushMessage, JobMessage | { type: "enrollment" }>,
  ): Promise<boolean> {
    let session: WorkerSession | null = null;
    try {
      session = await this.deps.open({
        approve: () => Promise.reject(new Error("no approval for this push")),
        signal: AbortSignal.timeout(25_000),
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
