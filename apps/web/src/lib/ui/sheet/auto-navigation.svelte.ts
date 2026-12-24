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
 * - 前面に戻ったときの着地（t541）と、古い画面の読み込み直し（t548）は、離れると何かを失うページ（`keepPage`・
 *   入れかけの欄・`KEPT_PAGES`）では行わない。
 * - 読み込めなかった画面（t568）は `KEPT_PAGES` でも何も持っていないので、`workOnPage` だけを見て読み込み直す。
 */
import { hasUnsentInput } from "../unsent-input.ts";
import type { WaitingApproval } from "../shared-navigation.ts";
import type { SurfaceHead } from "../approval-diagnostics.ts";

export interface PendingApprovals {
  count: number;
  /** 確認ページの問い合わせ（`/confirm?<query>`）。今のバナーと同じもの。 */
  query: string;
  /** 先頭の承認待ちのジョブと fence（R1d-2 の帯の表示の診断だけに使う）。 */
  head?: SurfaceHead;
}

const holders = new Set<symbol>();
const releaseListeners = new Set<() => void>();
let landing: () => boolean = () => false;

export const approvals = $state<{
  pending: PendingApprovals | undefined;
  watching: boolean;
  /** この端末の判断を待つ依頼の全部（新しい順）。確認ページの「ほかに」の行が読む。 */
  waiting: readonly WaitingApproval[];
  /** 承認待ちの箱が応答しない。件数も依頼も出さず、保存の文を出す（t542）。 */
  stalled: boolean;
}>({
  pending: undefined,
  watching: false,
  waiting: [],
  stalled: false,
});
/** 登録・端末の追加・復旧の途中のページ。 */
const KEPT_PAGES: ReadonlySet<string> = new Set(["/register", "/join", "/recover"]);
const keepers = new Set<() => boolean>();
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

/** 判断を待つ依頼がありうる。箱が応答しない間は、件数を下げていても、無いとは言えない（t542）。 */
export function approvalMayWait(): boolean {
  return approvals.pending !== undefined || approvals.stalled;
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

/** `probe` が真の間は、前面に戻ってもこのページを離れない（ガード・進行中の操作）。返した関数で外す。 */
export function keepPage(probe: () => boolean): () => void {
  keepers.add(probe);
  return () => {
    keepers.delete(probe);
  };
}

/** 登録・端末の追加・復旧の途中のページにいる。 */
export function enrolling(): boolean {
  return KEPT_PAGES.has(location.pathname);
}

/** 今の画面に、離れると失うものがある（操作の途中・表示中の URI・入れかけの欄）。 */
export function workOnPage(): boolean {
  return [...keepers].some((probe) => probe()) || hasUnsentInput(document);
}

export function pageKept(): boolean {
  return landing() || enrolling() || workOnPage();
}
