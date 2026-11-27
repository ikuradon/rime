import type { PushResult } from "../signer/index.ts";
import type { Ending } from "./approvals.ts";
import type { WorkerSession } from "./handler-types.ts";

/**
 * 署名器の結果を、ページへの知らせ（状態表 v2 の U3・U6・U7）にする。decided（ページの「完了」）は成功が確定したときだけ。
 * - 完了・republish: 成功（decided）。
 * - サーバが処理中のジョブ自身に job_closed・not_found を返した（「終わった」ことだけが分かる）: 同じジョブの
 *   GET outcome で確かめる。completed なら decided、closed（完了せずに終わった）なら expired。確かめられなければ
 *   締め切りの後は expired、前は released（ページが outcome を見続ける）。
 * - それ以外で補正した時計の締め切りを過ぎた: expired。
 * - それ以外（conflict・lease_lost・通信の失敗など）: ジョブは続きうるので released。
 */
export function ending(
  result: PushResult,
  session: Pick<WorkerSession, "jobEnded" | "outcome"> | null,
  past: boolean,
): Promise<Ending> {
  if (result.kind === "completed" || result.kind === "republished")
    return Promise.resolve("decided");
  return afterError(session, past);
}

/** 例外・完了以外の終わりのとき。 */
export async function afterError(
  session: Pick<WorkerSession, "jobEnded" | "outcome"> | null,
  past: boolean,
): Promise<Ending> {
  if (session?.jobEnded() === true) {
    const state = await session.outcome().catch(() => {});
    if (state === "completed") return "decided";
    if (state === "closed") return "expired";
  }
  return past ? "expired" : "released";
}
