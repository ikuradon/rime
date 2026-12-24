/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// What the two devices show around an add, and what 「端末」 shows when the list cannot be read.
import { expect } from "@playwright/test";
import { button, link } from "./browser.mjs";
import { webOrigin } from "./server.mjs";

/** A slow link: the new key epoch (the permissions for a new device) stays unpublished until `release`. */
export async function holdPublication(page) {
  const epochs = "**/v1/sync/epochs/**";
  const { promise: released, resolve: release } = Promise.withResolvers();
  await page.route(epochs, async (route) => {
    await released;
    await route.continue();
  });
  return {
    async release() {
      release();
      await page.unroute(epochs, { behavior: "wait" });
    },
  };
}

/** The new device waits for its permissions without an alarm, and goes on by itself when they arrive. */
export async function permissionsArrive(page, held) {
  const waiting = page
    .getByRole("status")
    .filter({ hasText: "アプリの許可が届くのを待っています" });
  await page.reload();
  await expect(waiting).toBeVisible();
  const alarm = page.getByText("アプリの許可を確認できなかったため");
  await expect(alarm).toHaveCount(0);
  // The page of the apps cannot read its list yet either, and leaves the word to the notice (t549).
  await page.goto(`${webOrigin}/clients`);
  await expect(waiting).toBeVisible();
  await expect(page.getByText("読み込んでいます…")).toHaveCount(0);
  await expect(alarm).toHaveCount(0);
  await expect(page.getByText("アプリの一覧を読めませんでした。")).toHaveCount(0);
  await held.release();
  // Well before the 30 second refresh of the list, and without a press.
  await expect(waiting).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText("まだアプリはありません。")).toBeVisible();
  await expect(alarm).toHaveCount(0);
}

/** 「端末」 opened while the server cannot be reached: what was read before is never shown as the state now. */
export async function unreachableDeviceList(page) {
  await page.goto(webOrigin);
  await expect(link(page, "端末")).toBeVisible();
  await page.route("**/v1/devices", (route) => route.abort());
  await link(page, "端末").click();
  await expect(
    page.getByRole("alert").filter({ hasText: "端末の一覧を読めませんでした。" }),
  ).toBeVisible();
  const rows = page.getByRole("list").first().getByRole("listitem");
  const current = rows.filter({ hasText: /・(?:有効|失効の猶予中|権限ログの公開待ち)・/u });
  // The server orders the rows by device key, which is random: name the row, never take the first one.
  await expect(rows.filter({ hasText: "この端末" })).toContainText("最後に読めたときは「有効」");
  await expect(current).toHaveCount(0);
  await page.unroute("**/v1/devices");
  await button(page, "もう一度読む").click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(current).toHaveCount(await rows.count());
}
