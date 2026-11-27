import type { PushMessage } from "@rime/api-types";
import type { PushResult, SignerOptions } from "../signer/index.ts";
import {
  jobLockName,
  type AccountMessage,
  type Approval,
  type ApprovalMessage,
  type ApprovalRequest,
} from "../ui/confirm-contract.ts";
import { ApprovalHub } from "./approvals.ts";
import { jobNotice, jobTag, updateNotice, type NoticeSpec } from "./notice.ts";
import { parsePushMessage } from "./payload.ts";

/** push を受けた SW が一件の処理に使う、この端末のアカウントの窓口。 */
export interface WorkerSession {
  handlePush(message: PushMessage): Promise<PushResult>;
  /** 自分の鍵宛ての revoked の後始末（照会・compare-and-delete・権限ログの消去）。 */
  applyRevoked(message: Extract<PushMessage, { type: "revoked" }>): Promise<"handled" | "ignored">;
  close(): void;
}

export interface SessionHooks {
  approve: NonNullable<SignerOptions["approve"]>;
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
  approvalChannel: { postMessage(message: ApprovalMessage): void };
  accountChannel: { postMessage(message: AccountMessage): void };
  locks: {
    request<T>(
      name: string,
      options: { ifAvailable: true },
      callback: (lock: object | null) => Promise<T>,
    ): Promise<T>;
  };
  /** UNIX 秒（API の時刻に合わせるのは署名器側。ここは判断の締め切りの確認だけ）。 */
  now(): number;
  /** 想定外の例外の記録。秘密を含めない（名前だけ）。 */
  report?(where: string, error: unknown): void;
}

type JobMessage = Extract<PushMessage, { type: "job" }>;

/**
 * SW の push の処理（A10: 論理は lib、service-worker/index.ts は配線だけ）。
 * どの push でも先に通知を出し（iOS は push ごとに表示を求める、設計書 4.3）、そのあと種類ごとに処理する。
 * 例外は外へ出さない。waitUntil が失敗しても SW が止まらないようにするため。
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
        return;
      }
      if (message.type === "job") {
        await this.job(message);
      } else {
        await this.other(message);
      }
    } catch (error) {
      this.deps.report?.("push", error);
    }
  }

  /** 画面ごとの BroadcastChannel の message。 */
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

  private async job(message: JobMessage): Promise<void> {
    const { account_id: accountId, job_id: jobId, deadline } = message;
    // 通知は処理より先に、ジョブごとの tag で出す（再 push は置き換わる）。
    await this.show(jobNotice(accountId, jobId, deadline, false));
    const id = `${accountId}:${jobId}`;
    if (this.active.has(id)) return;
    this.active.add(id);
    try {
      const outcome = await this.deps.locks.request(
        jobLockName(accountId, jobId),
        { ifAvailable: true },
        async (lock) => {
          // ロックが取れない: ページが処理している。SW は何もしない。
          if (lock === null) return "page" as const;
          this.hub.begin(accountId, jobId);
          try {
            return await this.process(message);
          } finally {
            this.hub.end(accountId, jobId);
          }
        },
      );
      if (outcome !== "page") await this.hide(jobTag(accountId, jobId));
    } finally {
      this.active.delete(id);
    }
  }

  private async process(message: JobMessage): Promise<"done"> {
    const session = await this.deps.open({
      approve: (notice, signal) => this.approve(notice, signal, message.deadline),
    });
    if (session === null) return "done";
    try {
      await session.handlePush(message);
    } catch (error) {
      this.deps.report?.("job", error);
    } finally {
      session.close();
    }
    return "done";
  }

  /** 確認が要るとき: 通知を「確認が必要」に置き換え、詳細は確認ページへ渡す。 */
  private async approve(
    notice: ApprovalRequest,
    signal: AbortSignal,
    deadline: number,
  ): Promise<Approval> {
    const decision = this.hub.approve(notice, signal);
    await this.show(jobNotice(notice.accountId, notice.jobId, deadline, true));
    return decision;
  }

  private async other(message: Exclude<PushMessage, JobMessage>): Promise<void> {
    await this.show(updateNotice());
    // devices_changed・enrollment は画面が取り直すための合図だけ（SW は何も取りに行かない）。
    let relevant = true;
    if (message.type === "sync" || message.type === "revoked") {
      relevant = false;
      let session: WorkerSession | null = null;
      try {
        session = await this.deps.open({
          approve: () => Promise.reject(new Error("no approval for this push")),
        });
        if (session !== null) {
          if (message.type === "revoked") {
            relevant = (await session.applyRevoked(message)) === "handled";
          } else {
            // 署名器が権限ログを head まで取り込む（lib/sync の catchUp）。
            await session.handlePush(message);
            relevant = true;
          }
        }
      } catch (error) {
        this.deps.report?.(message.type, error);
      } finally {
        session?.close();
      }
    }
    // 画面は 30 秒おきと前面に戻ったときにも取り直す。ここで知らせるのは早める合図。
    if (relevant) this.notifyPages(message.type);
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
