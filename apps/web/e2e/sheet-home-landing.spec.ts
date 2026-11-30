/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// ホーム（/）に開いたガードのシートと R1c（6.3、差し戻し 1 の F5）。ホームのシートの入口は試験用のビルドだけ。
import { expect, test, type Page } from "@playwright/test";
import { button, confirmQuery, controlled, sheet } from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

async function openHomeGuard(page: Page): Promise<void> {
  await button(page, "ホームのガードのシート（試し）").click();
  await expect(page.getByRole("dialog", { name: "ホームのガードのシート" })).toBeVisible();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await button(page, "始める（ホーム）").click();
  await expect(button(page, "中止")).toBeVisible();
}

function countDialogs(page: Page): () => number {
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  return () => dialogs;
}

test("ホームのガード中のシートに通知の URL（/#approve&…）が来ても、止まらず確認ページへ着地する", async ({
  page,
}) => {
  await page.goto("/");
  await openHomeGuard(page);
  const dialogs = countDialogs(page);
  await page.evaluate((query) => {
    location.href = `/#approve&${query}`;
  }, confirmQuery);
  await expect(page).toHaveURL(confirmPage);
  expect(dialogs()).toBe(0);
});

test("ホームのガード中のシートでも、SW の移動の頼み（rime.navigate）と WindowClient.navigate() の着地は止まらない", async ({
  page,
}) => {
  const worker = await controlled(page);
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await openHomeGuard(page);
  const dialogs = countDialogs(page);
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
  await expect(page).toHaveURL(confirmPage);
  await page.goto("/");
  await openHomeGuard(page);
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    const [client] = await scope.clients.matchAll({ type: "window" });
    void client?.navigate(url);
  }, `/#approve&${confirmQuery}`);
  await expect(page).toHaveURL(confirmPage);
  expect(dialogs()).toBe(0);
});

test("/?sheet=harness#approve&… は移らずハッシュだけ消え、Kit の page.url にも戻る・進むでも戻ってこない", async ({
  page,
}) => {
  await page.goto("/ui-harness/other");
  await page.goto(`/?sheet=harness#approve&${confirmQuery}`);
  await expect(page.getByRole("dialog", { name: "ホームのガードのシート" })).toBeVisible();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  const kitUrl = page.getByTestId("home-kit-url");
  await expect(kitUrl).not.toContainText("approve");
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/u);
  await expect(kitUrl).not.toContainText("approve");
  await button(page, "ホームのガードのシート（試し）").click();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/$/u);
  await expect(kitUrl).not.toContainText("approve");
  await page.goForward();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await expect(kitUrl).not.toContainText("approve");
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/\/$/u);
  expect(await page.evaluate(() => location.hash)).toBe("");
  await expect(kitUrl).not.toContainText("approve");
});
