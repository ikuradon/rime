import type { Approval, ApprovalMessage, ApprovalRequest } from "./confirm-contract.ts";

export type ConfirmState =
  | { phase: "looking" }
  /** 詳細を受け取った。via=worker なら判断は SW に返し、page ならこのページが処理している。 */
  | { phase: "ready"; request: ApprovalRequest; via: "sw" | "page" }
  | { phase: "sending"; request: ApprovalRequest }
  | { phase: "done"; decision: "allow" | "deny" | "finished" }
  | { phase: "closed"; reason: "expired" | "unknown" | "decided" | "failed" };

/** ページ自身が署名器でジョブを処理し直す関数（lib/signer の Signer.handlePush を呼ぶ）。 */
export type TakeOver = (
  approve: (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>,
  /** 離脱・締め切りで abort される。claim・renew など進行中の通信を打ち切るのに使う（release は別に上限つきで試みる）。 */
  cancel: AbortSignal,
) => Promise<"completed" | "republished" | "released" | "ignored" | "handled">;

export interface ConfirmDeps {
  channel: {
    postMessage(message: ApprovalMessage): void;
    addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    close(): void;
  };
  locks: {
    request(
      name: string,
      options: { ifAvailable: true },
      callback: (lock: object | null) => Promise<void>,
    ): Promise<void>;
  };
  /** UNIX 秒（API の時刻）。 */
  now(): number;
  takeOver: TakeOver;
  /** 待ち時間（ミリ秒）。試験で短くする。 */
  pollMs?: number;
}
