/**
 * 承認の見張りと、シートの取り決めの配線（docs/ui-sheets.md 3.4）。ルート（`+layout.svelte`）が使い、
 * 試しのページも同じ配線を通す。
 *
 * - シートの開き始めから閉じる確定まで、自動遷移を止める（`held`）。
 * - 最後の止めが外れたら、外の出来事を待たずに一度見直す（`recheck`）。
 * - 承認待ちの件数と確認ページの問い合わせを、シートの上の帯に写す（今のバナーと同じ数と URL）。
 * - 承認待ちの箱が時間内に答えなければ、件数も依頼も出さず、保存の文に替える（`approvals.stalled`。t542）。
 * - 前面に戻ったときの着地（t541）は、離れると何かを失うページでは行わない（`pageKept`）。
 * - 見張りが動いている間は、シートが帯の枠を先に確保する（`approvals.watching`。R1d-2）。
 */
import type { Account } from "../account-flow.ts";
import type { SurfaceHead } from "../approval-diagnostics.ts";
import {
  watchSharedApprovals,
  type OpenedBy,
  type SharedApprovalWatchOptions,
} from "../shared-navigation.ts";
import {
  approvals,
  autoNavigationHeld,
  onAutoNavigationRelease,
  pageKept,
  setPendingApprovals,
  startWatchingApprovals,
} from "./auto-navigation.svelte.ts";

export function watchApprovalsForSheets(
  account: Account,
  navigate: (url: string, by?: OpenedBy) => void,
  updateBanner: (count: number, url: string | undefined, head?: SurfaceHead) => void,
  options: Pick<SharedApprovalWatchOptions, "mailbox" | "diagnostics" | "home"> = {},
): ReturnType<typeof watchSharedApprovals> {
  const endWatching = startWatchingApprovals();
  const watcher = watchSharedApprovals(
    account,
    navigate,
    (count, url, head) => {
      updateBanner(count, url, head);
      setPendingApprovals(
        url === undefined
          ? undefined
          : {
              count,
              query: new URL(url, location.origin).searchParams.toString(),
              ...(head !== undefined && { head }),
            },
      );
    },
    {
      ...options,
      held: autoNavigationHeld,
      stay: pageKept,
      waiting: (rows) => {
        approvals.waiting = rows;
      },
      stalled: (now) => {
        approvals.stalled = now;
      },
    },
  );
  const stopRelease = onAutoNavigationRelease(() => {
    watcher.recheck();
  });
  return {
    ...watcher,
    stop: () => {
      stopRelease();
      watcher.stop();
      setPendingApprovals(undefined);
      approvals.waiting = [];
      approvals.stalled = false;
      endWatching();
    },
  };
}
