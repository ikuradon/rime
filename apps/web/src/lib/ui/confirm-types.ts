import type { ApprovalMessage, ApprovalRequest } from "./confirm-contract.ts";

/** Only the current device's mailbox restores these states. */
export type SavedApproval =
  | { phase: "submitted"; request: ApprovalRequest; attempt: string }
  | { phase: "accepted"; request?: ApprovalRequest; attempt: string };

/** 確認ページの表示の状態（docs/architecture.md 5 章の状態表 v2）。 */
export type ConfirmState =
  /** 詳細を待つ・SW の確認のやり直しを待つ。 */
  | { phase: "waiting" }
  /** フォーム。again は、前に別のフォームを出していた（再配送などで確認をやり直す）。 */
  | { phase: "ready"; request: ApprovalRequest; attempt: string; again: boolean }
  /** 判断を送った、または SW が受け付けて完了を待っている。 */
  | SavedApproval
  | { phase: "done" }
  | { phase: "closed"; reason: "expired" };

export type OutcomeState = "open" | "closed" | "completed";

export interface ConfirmDeps {
  channel: {
    postMessage(message: ApprovalMessage): void;
    addEventListener(
      type: "message",
      listener: (event: MessageEvent<unknown>) => void,
      restore?: (saved: SavedApproval) => void,
    ): void;
    /** A persistent transport checks for new replies regardless of the current form state. */
    poll?(): void;
    close(): void;
  };
  /** UNIX 秒（補正した API の時刻）。 */
  now(): number;
  /** `GET /v1/jobs/{id}/outcome`。ページがジョブについてサーバに送る唯一の通信。 */
  outcome(): Promise<OutcomeState>;
  /** 周期の間隔（ミリ秒）。試験で短くする。 */
  pollMs?: number;
  /** `outcome` を照会する間隔（秒）。 */
  outcomeEverySec?: number;
  /** decide のあと accepted を待つ時間（秒）。過ぎたら waiting に戻る。 */
  acceptWithinSec?: number;
}
