import type { ClientSession } from "@rime/api-types";

/*
 * 設定からの承認の、開始の要求（StartSessionRequest）の期限（設計 5.1.1 の R3・補題 L1）。純粋な関数だけ。
 * - B: 利用者に見せた一覧の応答から決める。`known`・`blocked`・行なしは、その一覧の要求の署名の時刻 − 60 秒。
 *   `logged_out` は、その行の `updated_at`。フォームを開いているあいだは更新しない（呼び出し元が持ち続ける）。
 * - startBy = min(作った時刻 + 24 時間, B + 安全上限)。送るのは、署名の ts について ts + 60 < startBy のときだけ。
 * 安全上限・作るときの残りの下限は暫定（余裕の内訳を運用で決めるまでの値。決めたら置き換える）。
 * サーバの `LOGOUT_RETENTION`（30 日）を短くする、または `MAX_SKEW_SECS`（60 秒）を長くするときは、ここも同時に変える。
 */

/** 署名の時刻とサーバの時刻の差の上限（サーバの `MAX_SKEW_SECS`）。 */
export const MAX_SKEW_SECONDS = 60;
/** 操作を作ってから送ってよい長さ（leader の決定: 一晩の中断は許し、古い同意での自動の再開を抑える）。 */
export const START_WINDOW_SECONDS = 24 * 60 * 60;
/** 暫定: B + 30 日 − 余裕 1 日（余裕は、署名の時刻の許容・認証から書き込みまでの待ち・時計の巻き戻しの上限）。 */
export const SAFETY_SECONDS = 29 * 24 * 60 * 60;
/** 暫定: 安全上限までの残りがこれより短ければ、仮記録を書かずに一覧を取り直してもらう。 */
export const MIN_REMAINING_SECONDS = 10 * 60;

/** 見せた行と、その一覧の要求の署名の時刻から B を決める。 */
export function startBasis(row: ClientSession | undefined, listedAt: number): number {
  return row?.state === "logged_out" ? row.updated_at : listedAt - MAX_SKEW_SECONDS;
}

/** 作るときに決める期限。 */
export function startDeadline(createdAt: number, basis: number): number {
  return Math.min(createdAt + START_WINDOW_SECONDS, basis + SAFETY_SECONDS);
}

/** 安全上限までの残りが十分か（足りなければ、仮記録を書かない）。 */
export function basisFresh(createdAt: number, basis: number): boolean {
  return basis + SAFETY_SECONDS - createdAt >= MIN_REMAINING_SECONDS;
}

/** 署名の ts で送ってよいか（ts + 60 = startBy は送らない）。期限の無い写しは期限切れ。 */
export function mayStart(startBy: number | undefined, ts: number): boolean {
  return startBy !== undefined && ts + MAX_SKEW_SECONDS < startBy;
}
