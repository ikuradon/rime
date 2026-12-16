import type { PushMessage } from "@rime/api-types";
import type { PushResult, SignerOptions } from "../signer/index.ts";
import type { AccountMessage } from "../ui/confirm-contract.ts";
import type { Outbox } from "./approvals.ts";
import type { NoticeSpec } from "./notice.ts";
import type { ApprovalMailbox } from "./approval-mailbox.ts";
import type { WorkerDiagnostics, WorkerEvent } from "./diagnostics.ts";
import type { JobWriter } from "../storage/index.ts";

/** push を受けた SW が一件の処理に使う、この端末のアカウントの窓口。 */
export interface WorkerSession {
  handlePush(message: PushMessage): Promise<PushResult>;
  /** この処理の中で、サーバがジョブの確定した終わり（job_closed など）を返したか。 */
  jobEnded(): boolean;
  /** このジョブの claim を、ほかの端末の有効なリースが拒んだか。 */
  claimHeld(): boolean;
  /** 処理中のジョブ自身の GET outcome（完了か、完了せずに終わったか）。確かめられなければ unknown。 */
  outcome(): Promise<"open" | "completed" | "closed" | "unknown">;
  /** 自分の鍵宛ての revoked の後始末（照会・compare-and-delete・権限ログの消去）。 */
  applyRevoked(message: Extract<PushMessage, { type: "revoked" }>): Promise<"handled" | "ignored">;
  /** devices_changed: GET /v1/devices を取り直して、見えた持ち分を保存する。 */
  refreshDevices(): Promise<void>;
  close(): void;
}

export interface SessionHooks {
  approve: NonNullable<SignerOptions["approve"]>;
  /** ジョブの締め切りで abort する。通信（fetch）はこれで打ち切る。 */
  signal: AbortSignal;
  /** 後始末（release）の所有期間。SW がロックを放す前に失効し、失効後は何も送らない。 */
  releaseSignal: AbortSignal;
  /** release を始めるたびに呼ぶ（署名器の失敗・例外の経路でも、所有期間の上限を数え始める）。 */
  onRelease?: () => void;
  /** 処理するジョブ（終了の根拠はこのジョブ自身の応答だけ）。 */
  jobId?: string;
  writer?: JobWriter;
  trace?: (event: WorkerEvent) => void;
}

export interface Notifier {
  /** 許可がない・失敗のときは例外。呼び出し側が握る。 */
  show(spec: NoticeSpec, instance?: string): Promise<void>;
  close(tag: string, instance: string): Promise<void>;
}

export interface WorkerDeps {
  /** 端末がアカウントに入っていなければ null。 */
  open(hooks: SessionHooks): Promise<WorkerSession | null>;
  notifier: Notifier;
  reserveUpdate?(instance: string): Promise<void>;
  onRevoked?(account: string): Promise<void>;
  revokeCurrent?(message: Extract<PushMessage, { type: "revoked" }>): Promise<boolean>;
  approvalChannel: Outbox;
  approvalMailbox?: ApprovalMailbox;
  diagnostics?: WorkerDiagnostics<"worker">;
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
  /**
   * B1 (t443): keep work this handler stopped waiting for (a race loser, a mailbox write it does not await) inside the
   * SW event in flight (`EventScopes.adopt`), so no transaction of it is left queued when the event ends.
   */
  adopt?(pending: Promise<unknown>): void;
}
