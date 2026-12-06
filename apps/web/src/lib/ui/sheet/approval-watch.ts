/**
 * 承認の見張りと、シートの取り決めの配線（docs/ui-sheets.md 3.4）。ルート（`+layout.svelte`）が使い、
 * 試しのページも同じ配線を通す。
 *
 * - シートの開き始めから閉じる確定まで、自動遷移を止める（`held`）。
 * - 最後の止めが外れたら、外の出来事を待たずに一度見直す（`recheck`）。
 * - 承認待ちの件数と確認ページの問い合わせを、シートの上の帯に写す（今のバナーと同じ数と URL）。
 * - 見張りが動いている間は、シートが帯の枠を先に確保する（`approvals.watching`。R1d-2）。
 */
import type { Account } from "../account-flow.ts";
import type { SurfaceHead } from "../approval-diagnostics.ts";
import { confirmUrl } from "../confirm-contract.ts";
import type { SharedApprovalRow } from "../../worker/shared-mailbox.ts";
import { watchSharedApprovals, type SharedApprovalWatchOptions } from "../shared-navigation.ts";
import {
  approvals,
  autoNavigationHeld,
  onAutoNavigationRelease,
  setPendingApprovals,
  startWatchingApprovals,
  type PendingApprovalRow,
} from "./auto-navigation.svelte.ts";

/** 帯の一件ごとの確認ページの問い合わせ（バナーと同じ URL の形）。 */
function pendingRows(
  accountId: string,
  ready: readonly Pick<SharedApprovalRow, "job" | "fence" | "deadline">[],
): PendingApprovalRow[] {
  return ready.map(({ job, fence, deadline }) => ({
    job,
    fence,
    query: new URL(confirmUrl(accountId, job, deadline), location.origin).searchParams.toString(),
  }));
}

export function watchApprovalsForSheets(
  account: Account,
  navigate: (url: string) => void,
  updateBanner: (count: number, url: string | undefined, head?: SurfaceHead) => void,
  options: Pick<SharedApprovalWatchOptions, "mailbox" | "diagnostics" | "home"> = {},
): ReturnType<typeof watchSharedApprovals> {
  const endWatching = startWatchingApprovals();
  // 承認待ちの全件（帯から、接続のシートの中に出している一件だけを除くため。4.5）。帯の更新より先に届く。
  let rows: PendingApprovalRow[] | undefined;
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
              ...(rows !== undefined && { rows }),
            },
      );
    },
    {
      ...options,
      held: autoNavigationHeld,
      readyRows: (ready) => {
        rows = pendingRows(account.accountId, ready);
        // 件数と先頭が同じで、残りだけが替わったとき（帯の更新は来ない）。
        if (approvals.pending !== undefined) setPendingApprovals({ ...approvals.pending, rows });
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
      endWatching();
    },
  };
}
