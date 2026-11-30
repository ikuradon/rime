/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 自動遷移の通し（6.3 の自動遷移 (a)〜(d)、差し戻し 1 の F5）。本物の見張り（watchSharedApprovals）と、
// ルートと同じ配線（watchApprovalsForSheets）を、試しのページの承認待ち一件（照合の返事は試験が決める）でつなぐ。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  confirmQuery,
  confirmWindow,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

async function startWatcher(page: Page): Promise<void> {
  await button(page, "本物の見張りを始める（試し）").click();
  await expect(page.getByTestId("watcher")).toHaveText("動いています");
  // 承認待ちを読み、照合（outcome）の返事を待っている。
  await expect(page.getByTestId("outcome-requests")).not.toHaveText("0");
}

async function releaseOutcome(page: Page): Promise<void> {
  await page.evaluate(() => {
    (Reflect.get(globalThis, "rimeUiHarness") as { releaseOutcome: () => void }).releaseOutcome();
  });
}

test("(a)(c) 開いている間は移らず、シートの上に件数とリンク。外の出来事なしで閉じると見直しで移る", async ({
  page,
}) => {
  await openHarness(page);
  await startWatcher(page);
  await openSheet(page, "ふだんのシート", "plain");
  await releaseOutcome(page);
  const link = page.getByRole("link", { name: "承認待ちが 1 件あります" });
  await expect(link).toHaveAttribute("href", `/confirm?${confirmQuery}`);
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/sheet=plain/u);
  await expect(sheet(page)).toBeVisible();
  // 見張りの時計（5 秒）より前に、閉じる確定の見直しで移る。
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(confirmPage, { timeout: 2500 });
});

test("(b) 照合の途中で開いて閉じると、照合が終わったときに一度だけ移る", async ({ page }) => {
  await openHarness(page);
  await startWatcher(page);
  await openSheet(page, "ふだんのシート", "plain");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByTestId("hold")).toHaveText("止めていません");
  await expect(page).toHaveURL(/\/ui-harness$/u);
  await releaseOutcome(page);
  await expect(page).toHaveURL(confirmPage, { timeout: 2500 });
});

test("(b') 照合の途中で開き、開いたまま照合が終わると移らない", async ({ page }) => {
  await openHarness(page);
  await startWatcher(page);
  await openSheet(page, "長い本文のシート", "long");
  await releaseOutcome(page);
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/sheet=long/u);
  await expect(page.getByRole("link", { name: "承認待ちが 1 件あります" })).toBeVisible();
});

type Hooks = {
  releaseOutcome: () => void;
  pauseRestack: () => void;
  resumeRestack: () => void;
  rechecks: () => number;
};

function hook(page: Page, name: keyof Hooks): Promise<number | undefined> {
  return page.evaluate(
    (key) =>
      (Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => number | undefined>)[
        key
      ]?.(),
    name,
  );
}

// 差し戻し 1 の形（記録として残す）: `history.back()` と照合の返事を同じ時に起こすと、Chromium では照合の評価が
// popstate より先（制御が `idle` の間）に終わり、積み直しの最中を通らない（t252-2 の指摘）。
test("(d0) 照合が戻るより先に終わる形: 評価は積み直しの前で、移らない（記録）", async ({
  page,
}) => {
  await openHarness(page);
  await startWatcher(page);
  await openGuarded(page);
  await page.evaluate(() => {
    history.back();
    (Reflect.get(globalThis, "rimeUiHarness") as { releaseOutcome: () => void }).releaseOutcome();
  });
  await expect(confirmWindow(page)).toBeVisible();
  await expect(page.getByTestId("outcome-evaluated")).not.toHaveText("");
  test.info().annotations.push({
    type: "busy-when-outcome-evaluated (d0)",
    description: (await page.getByTestId("outcome-evaluated").textContent()) ?? "",
  });
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/sheet=guard/u);
  await button(page, "中止して閉じる").click();
  await expect(page).toHaveURL(confirmPage, { timeout: 2500 });
});

test("(d) 照合の完了を拒否した戻るの積み直しの最中に入れても移らない。積み直しの確定のあと、閉じると決めて見直しが走ってから移る", async ({
  page,
}) => {
  await openHarness(page);
  await startWatcher(page);
  await openGuarded(page);
  const rechecks = Number(await page.getByTestId("rechecks").textContent());
  // 積み直しを止めてから戻る。制御は URL を積み直す途中（restacking）で待つ。
  await hook(page, "pauseRestack");
  await page.goBack();
  await expect(page.getByTestId("busy")).toHaveText("restacking");
  await expect(page).toHaveURL(/sheet=guard/u);
  await expect(confirmWindow(page)).toHaveCount(0);
  // 積み直しの区間の中で照合を終える。見張りの評価は、この区間の中で起きる。
  await hook(page, "releaseOutcome");
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/ui-harness\?sheet=guard$/u);
  await expect(page.getByTestId("outcome-evaluated")).toHaveText("restacking");
  await expect(page.getByTestId("busy")).toHaveText("restacking");
  await expect(page.getByTestId("hold")).toHaveText("止めています");
  await expect(page.getByTestId("rechecks")).toHaveText(String(rechecks));
  // 積み直しを終える: 確かめの窓が出る。まだ止めたままで、見直しも走らない。
  await hook(page, "resumeRestack");
  await expect(page.getByTestId("busy")).toHaveText("idle");
  await expect(confirmWindow(page)).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/ui-harness\?sheet=guard$/u);
  await expect(page.getByTestId("rechecks")).toHaveText(String(rechecks));
  // 閉じると決めると、止めが外れて見直しが一度走り、確認ページへ移る（見張りの時計の 5 秒より前）。
  await button(page, "中止して閉じる").click();
  await expect(page).toHaveURL(confirmPage, { timeout: 2500 });
  expect(await hook(page, "rechecks")).toBe(rechecks + 1);
});
