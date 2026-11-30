/**
 * 文書を離れる遷移（`beforeunload`、Kit の `beforeNavigate` の型 `leave`）の確かめ（docs/ui-sheets.md 4.4、L101）。
 *
 * 出荷のビルドでは無効: `RIME_LEAVE_CONFIRM` が偽なので、`shouldBlockLeave` はいつも偽になり、印の文字列も
 * バンドルに残らない（`scripts/check-ui-harness.mjs` が確かめる）。試験用のビルド（`VITE_RIME_LEAVE_CONFIRM=1`）
 * だけで効く。効かせても、守りとしては言わない。
 *
 * ページの側から確認ページへ移る経路（`navigateLanding` の `location.replace`、`confirm-navigation` の
 * `location.assign`）は、移る前に `leaveFromPage` で確かめを外す。
 */

declare const RIME_LEAVE_CONFIRM: boolean;

let released = false;

if (RIME_LEAVE_CONFIRM && typeof window !== "undefined") {
  // 試験が、どちらのビルドかを読む印。出荷のビルドには入らない。
  document.documentElement.dataset["rimeLeaveConfirm"] = "armed";
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) released = false;
  });
}

/** 試験用のビルドで、守りたい間（`want`）だけ真。 */
export function shouldBlockLeave(want: boolean): boolean {
  return RIME_LEAVE_CONFIRM && want && !released;
}

/** ページの側から文書を離れる移動の前に呼ぶ。確かめを外してから `move` を走らせる。 */
export function leaveFromPage(move: () => void): void {
  released = true;
  move();
}
