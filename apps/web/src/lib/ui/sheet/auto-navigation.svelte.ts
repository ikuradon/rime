/**
 * シートと承認の自動遷移のあいだの取り決め（docs/ui-sheets.md 3.4）。
 *
 * - シートの制御は、開き始め（浅い `goto` の前）から閉じることが確定するまで `holdAutoNavigation()` で止める。
 *   止めている間の判断は、URL の `sheet=` ではなく、この数で決める。
 * - 最後の止めが外れたら、見張り（`watchSharedApprovals`）に見直しを一度頼む。
 * - 承認待ちの件数とリンクは、ルートの配線（`+layout.svelte`）が見張りから受けて、ここに写す。シートは上の帯に出す。
 *   見張りが動いている間（版 2）は `approvals.watching` が真で、シートは帯の枠を先に確保する（R1d-2。帯の出し入れで
 *   本文とボタンを動かさない）。
 * - 通知からの着地（R1c、`navigateLanding`）の最中かを、シートの制御が読む（着地はガードを通さない）。
 */
import type { SurfaceHead } from "../approval-diagnostics.ts";

export interface PendingApprovals {
  count: number;
  /** 確認ページの問い合わせ（`/confirm?<query>`）。今のバナーと同じもの。 */
  query: string;
  /** 先頭の承認待ちのジョブと fence（R1d-2 の帯の表示の診断だけに使う）。 */
  head?: SurfaceHead;
  /**
   * 承認待ちの全件（期限の早い順。先頭が `query`）。シートの中に出している一件（4.5）を帯から除くために使う。
   */
  rows?: readonly PendingApprovalRow[];
}

export interface PendingApprovalRow {
  job: string;
  fence: number;
  /** この一件の確認ページの問い合わせ。 */
  query: string;
}

/** 接続のシートの中で承認を出している一件（docs/ui-sheets.md 4.5）。 */
export interface InlineApproval {
  job: string;
  fence: number;
}

const holders = new Set<symbol>();
const releaseListeners = new Set<() => void>();
let landing: () => boolean = () => false;

export const approvals = $state<{
  pending: PendingApprovals | undefined;
  watching: boolean;
  /** シートの中に出している承認（4.5）。帯は、この一件を数えずリンクもしない。 */
  inline: InlineApproval | undefined;
}>({
  pending: undefined,
  watching: false,
  inline: undefined,
});
let watchers = 0;
/** 止めている数（画面と試験の読み取り用。判断は `autoNavigationHeld()`）。 */
export const autoNavigation = $state({ holds: 0 });

/** 自動遷移を止める。返した関数で外す（何度呼んでもよい）。 */
export function holdAutoNavigation(): () => void {
  const token = Symbol("sheet");
  holders.add(token);
  autoNavigation.holds = holders.size;
  return () => {
    if (!holders.delete(token)) return;
    autoNavigation.holds = holders.size;
    if (holders.size > 0) return;
    for (const listener of releaseListeners) listener();
  };
}

export function autoNavigationHeld(): boolean {
  return holders.size > 0;
}

/** 最後の止めが外れたときに呼ぶ（見張りの見直し）。 */
export function onAutoNavigationRelease(listener: () => void): () => void {
  releaseListeners.add(listener);
  return () => {
    releaseListeners.delete(listener);
  };
}

export function setPendingApprovals(pending: PendingApprovals | undefined): void {
  approvals.pending = pending;
}

/**
 * 接続のシートが、この一件を中に出している間だけ印を付ける（4.5）。返した関数で外す（何度呼んでもよい。後から
 * 付けた印は外さない）。シートを閉じると部品が外れて印も外れ、帯はまたこの一件を出す。
 */
export function showInlineApproval(shown: InlineApproval): () => void {
  const mark = { job: shown.job, fence: shown.fence };
  approvals.inline = mark;
  return () => {
    if (approvals.inline?.job === mark.job && approvals.inline.fence === mark.fence)
      approvals.inline = undefined;
  };
}

/**
 * 帯に出す承認待ち。シートの中に出している一件（同じジョブと fence）だけを除く。除いた残りが無ければ帯を出さない。
 * 全件が分からない（`rows` が無い）ときは、そのまま出す。
 */
export function stripPending(
  pending: PendingApprovals | undefined,
  inline: InlineApproval | undefined,
): PendingApprovals | undefined {
  if (pending?.rows === undefined || inline === undefined) return pending;
  const rows = pending.rows.filter((row) => row.job !== inline.job || row.fence !== inline.fence);
  if (rows.length === pending.rows.length) return pending;
  const first = rows[0];
  if (first === undefined) return undefined;
  return {
    count: rows.length,
    query: first.query,
    head: { count: rows.length, job: first.job, fence: first.fence },
    rows,
  };
}

/** 見張りが動き始めた（版 2）。返した関数で終わりを知らせる（何度呼んでもよい）。 */
export function startWatchingApprovals(): () => void {
  watchers += 1;
  approvals.watching = true;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    watchers -= 1;
    approvals.watching = watchers > 0;
  };
}

/** ルートの配線が、通知からの着地の最中かを教える。 */
export function provideLandingProbe(probe: () => boolean): () => void {
  landing = probe;
  return () => {
    if (landing === probe) landing = () => false;
  };
}

export function landingInProgress(): boolean {
  return landing();
}
