/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 試験用のビルド（`VITE_RIME_LEAVE_CONFIRM=1`）の離脱の確かめ（4.4、6.3 の beforeunload）。
// 有効にする条件（4.4・7 章の 13）は実機で確かめる。ここでは部品の動きと、Chromium での記録だけ。
import { expect, test } from "@playwright/test";
import {
  button,
  confirmQuery,
  controlled,
  expectRunning,
  openGuarded,
  openHarness,
  reloadFromPage,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("試験用のビルドには印がある", async ({ page }) => {
  await openHarness(page);
  expect(await page.evaluate(() => document.documentElement.dataset["rimeLeaveConfirm"])).toBe(
    "armed",
  );
});

test("ガード中の再読み込みで確かめが出る。「留まる」と、部品・寿命・処理はそのまま", async ({
  page,
}) => {
  await openHarness(page);
  await openGuarded(page);
  const dialog = page.waitForEvent("dialog");
  await reloadFromPage(page);
  const shown = await dialog;
  expect(shown.type()).toBe("beforeunload");
  await shown.dismiss();
  await page.waitForTimeout(300);
  await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
  await expect(page.getByTestId("lifetime")).toHaveText("0");
  await expect(page.getByTestId("mounts")).toHaveText("1/0");
  await expect(page.getByTestId("op")).toContainText("running");
  await expectRunning(page);
  // 次の試行に中止済みの signal が渡らない。
  await button(page, "始める").click();
  await expect(page.getByTestId("op")).toContainText("2 running");
  await expect(page.getByTestId("op")).toContainText("有効な signal");
  // 「離れる」を選ぶと、再読み込みして最初の段階で開き直す。
  const again = page.waitForEvent("dialog");
  await reloadFromPage(page);
  await (await again).accept();
  await page.waitForEvent("load");
  await expect(page.getByTestId("op")).toHaveText("なし");
});

test("ガードが無い間は、試験用のビルドでも確かめは出ない", async ({ page }) => {
  await openHarness(page);
  await openGuarded(page);
  await button(page, "終える").click();
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await reloadFromPage(page);
  await page.waitForEvent("load");
  expect(dialogs).toBe(0);
});

test("ページからの R1c の移動（confirm-navigation の assign）は、移る前に確かめを外す", async ({
  page,
}) => {
  const worker = await controlled(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  // SW から、通知を押したときと同じ形の移動の頼み（`rime.navigate`）を送る。ページは検証して location.assign する。
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ postMessage: (data: unknown) => void }[]>;
      };
    };
    for (const client of await scope.clients.matchAll({ type: "window" }))
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage（SW から窓へ）
      client.postMessage({ type: "rime.navigate", url });
  }, `/confirm?${confirmQuery}`);
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  expect(dialogs).toBe(0);
});

test("記録: SW の WindowClient.navigate() で着地するとき、試験用のビルドの確かめが出るか", async ({
  page,
}) => {
  const worker = await controlled(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  // 確かめの窓が出ると navigate() の約束が決まらないので、待たずに結果を SW の中に残す。
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      navigateResult: string;
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    scope.navigateResult = "pending";
    const [client] = await scope.clients.matchAll({ type: "window" });
    void (async () => {
      try {
        const moved = await client?.navigate(url);
        scope.navigateResult = moved === null ? "null" : "client";
      } catch (error) {
        scope.navigateResult = `error ${String(error)}`;
      }
    })();
  }, `/#approve&${confirmQuery}`);
  await page.waitForTimeout(1500);
  const result = await worker
    .evaluate(() => (globalThis as unknown as { navigateResult: string }).navigateResult)
    .catch((error: unknown) => `worker gone ${String(error)}`);
  test.info().annotations.push({
    type: "chromium-sw-navigate-leave-build",
    description: `dialogs=${dialogs} navigate=${result} url=${page.url().replace(/\?.*/u, "?…")}`,
  });
  expect(result).not.toBe("");
});
