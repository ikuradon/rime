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
import { parsePushMessage } from "./payload.ts";

/** push を受けた SW が一件の処理に使う、この端末のアカウントの窓口。 */
export interface WorkerSession {
  handlePush(message: PushMessage): Promise<PushResult>;
  /** 自分の鍵宛ての revoked の後始末（照会・compare-and-delete・権限ログの消去）。 */
  applyRevoked(
    message: Extract<PushMessage, { type: "revoked" }>,
  ): Promise<"handled" | "ignored">;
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
  /** UNIX 秒（API の時刻）。ジョブの締め切りとの比較に使う。 */
  now(): number;
  /** 想定外の例外の記録。秘密を含めない（名前だけ）。 */
  report?(where: string, error: unknown): void;
}

type JobMessage = Extract<PushMessage, { type: "job" }>;

/** 署名器の結果を、ページへの知らせ（状態表の T3・T6・T7）にする。 */
function ending(result: PushResult, past: boolean): Ending {
  // 完了・republish はジョブの終わり（T3）。
  if (result.kind === "completed" || result.kind === "republished") return "decided";
  // 締め切りを過ぎていればジョブは終わっている（T7）。
  // それ以外（released・ignored: リース切れ・他端末・すでに終了）は、ジョブが開いているかを SW は
  // 決められないので、ページにロックを取り直して確かめてもらう（T6）。
  return past ? "expired" : "released";
}

/**
 * SW の push の処理（A10: 論理は lib、service-worker/index.ts は配線だけ。状態表は docs/architecture.md 5 章）。
 * どの push でも先に通知を出し（iOS は push ごとに表示を求める、設計書 4.3）、そのあと種類ごとに処理する。
 * 例外は外へ出さない。ジョブはロックを持つ間だけ処理し、ロックを放す前に必ずページへ終わりを知らせる。
 */
export class PushHandler {
  readonly hub: ApprovalHub;
  private readonly active = new Set<string>();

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
    // 締め切りを過ぎた push はジョブを開かない（T14）。
    if (this.active.has(id) || this.deps.now() >= deadline) return;
    this.active.add(id);
    try {
      const outcome = await this.deps.locks.request(
        jobLockName(accountId, jobId),
        { ifAvailable: true },
        // ロックが取れない: ページが処理している。SW は何もしない。
        (lock) => (lock === null ? Promise.resolve(null) : this.locked(message)),
      );
      if (outcome === "decided" || outcome === "expired") await this.hide(jobTag(accountId, jobId));
    } finally {
      this.active.delete(id);
    }
  }

  /** ロックを持つ間の処理。どの経路でも finish（released か closed）を呼んでから返す。 */
  private async locked(message: JobMessage): Promise<Ending> {
    const { account_id: accountId, job_id: jobId, deadline } = message;
    this.hub.begin(accountId, jobId);
    let result: Ending = "released";
    try {
      result = await this.process(message);
    } catch (error) {
      this.deps.report?.("job", error);
    } finally {
      this.hub.finish(accountId, jobId, result, deadline);
    }
    return result;
  }

  /** 締め切りで通信を打ち切り、署名器の終わりを待たずにロックを放せるようにする。 */
  private async process(message: JobMessage): Promise<Ending> {
    const deadline = message.deadline;
    const controller = new AbortController();
    const wait = Math.max(0, (deadline - this.deps.now()) * 1000);
    const expired = Promise.withResolvers<Ending>();
    const timer = setTimeout(() => {
      controller.abort();
      expired.resolve("expired");
    }, wait);
    try {
      return await Promise.race([this.run(message, controller.signal), expired.promise]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async run(message: JobMessage, signal: AbortSignal): Promise<Ending> {
    let session: WorkerSession | null = null;
    try {
      session = await this.deps.open({
        approve: (notice, abort) => this.approve(notice, abort, message.deadline),
        signal,
      });
      if (session === null) return "released";
      const result = await session.handlePush(message);
      return ending(result, this.deps.now() >= message.deadline);
    } catch (error) {
      this.deps.report?.("job", error);
      return this.deps.now() >= message.deadline ? "expired" : "released";
    } finally {
      session?.close();
    }
  }

  /** T4: 確認が要るとき、通知を「確認が必要」に置き換え、詳細は確認ページへ渡す。 */
  private async approve(
    notice: ApprovalRequest,
    signal: AbortSignal,
    deadline: number,
  ): Promise<Approval> {
    const decision = this.hub.approve(notice, signal);
    if (this.hub.has(notice.accountId, notice.jobId)) {
      await this.show(jobNotice(notice.accountId, notice.jobId, deadline, true));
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
