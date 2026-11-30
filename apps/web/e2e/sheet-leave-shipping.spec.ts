/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 出荷の構成（`VITE_RIME_LEAVE_CONFIRM` なし）では、文書の離脱の確かめは無効（4.4、L101）。
import { expect, test } from "@playwright/test";
import {
  confirmQuery,
  controlled,
  openGuarded,
  openHarness,
  reloadFromPage,
  sheet,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("出荷の構成には印が無い", async ({ page }) => {
  await openHarness(page);
  expect(await page.evaluate(() => document.documentElement.dataset["rimeLeaveConfirm"])).toBe(
    undefined,
  );
});

test("ガード中の再読み込みで確かめが出ず、最初の段階で開き直す", async ({ page }) => {
  await openHarness(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await reloadFromPage(page);
  await page.waitForEvent("load");
  await expect(page.getByRole("dialog", { name: "ガードのシート" })).toBeVisible();
  await expect(page.getByTestId("op")).toHaveText("なし");
  expect(dialogs).toBe(0);
});

test("ガード中の文書の離脱（別の文書へ）で確かめが出ない", async ({ page }) => {
  await openHarness(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await page.evaluate(() => {
    location.assign("/ui-harness/other");
  });
  await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  expect(dialogs).toBe(0);
});

test("ガード中に R1c の着地（/#approve&…）が止まらない", async ({ page }) => {
  await openHarness(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await page.evaluate((query) => {
    location.href = `/#approve&${query}`;
  }, confirmQuery);
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  expect(dialogs).toBe(0);
});

test("ガード中に SW の WindowClient.navigate() で着地しても止まらない", async ({ page }) => {
  const worker = await controlled(page);
  await openGuarded(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    const [client] = await scope.clients.matchAll({ type: "window" });
    void client?.navigate(url);
  }, `/#approve&${confirmQuery}`);
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  expect(dialogs).toBe(0);
});
