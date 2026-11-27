import type { PushResult } from "../signer/index.ts";
import type { Ending } from "./approvals.ts";

/**
 * 署名器の結果を、ページへの知らせ（状態表の T3・T6・T7）にする。
 * - 完了・republish: ジョブの終わり（decided）。
 * - サーバが job_closed・not_found を返した（他の端末の完了・取り消し・期限）: ジョブの終わり。
 * - 補正した時計で締め切りを過ぎた: ジョブの終わり（expired）。
 * - それ以外（conflict・lease_lost・通信の失敗など）: ジョブは続きうるので released。ページが確かめる。
 */
export function ending(result: PushResult, ended: boolean, past: boolean): Ending {
  if (result.kind === "completed" || result.kind === "republished") return "decided";
  if (past) return "expired";
  return ended ? "decided" : "released";
}
