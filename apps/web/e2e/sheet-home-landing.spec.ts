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

test("/?sheet=harness#approve&… は移らずハッシュだけ消え、開閉と戻る・進むで URL に戻ってこない", async ({
  page,
}) => {
  await page.goto("/ui-harness/other");
  await page.goto(`/?sheet=harness#approve&${confirmQuery}`);
  await expect(page.getByRole("dialog", { name: "ホームのガードのシート" })).toBeVisible();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/u);
  await button(page, "ホームのガードのシート（試し）").click();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/\?sheet=harness$/u);
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/\/$/u);
  expect(await page.evaluate(() => location.hash)).toBe("");
  // Kit の履歴の印（`sveltekit:metadata.pageUrl`）は、下の既知の制限と同じ理由で退けたハッシュを持つことがある
  // （差し戻し 2 の反復で 300 回に 1 回観測）。ここではブラウザの URL だけを見て、印の値は既知の試験で記録する。
});

// 既知の制限（差し戻し 1 で見つけた。直さずに報告の UNCERTAINTIES へ）: notification-landing.ts は退けたハッシュを
// `history.replaceState` で消すので、Kit の `page.url` には `#approve&…` が残る。設計 3.4 の「page.url で戻って
// こない」を満たしていない。R1c の着地のコード（5 章で変えないと決めた範囲）の変更が要るので、この PR では
// 試験を「失敗する予定」として残し、値を記録する。直ったら、この試験は成功して失敗の予定を外すよう知らせる。
// Kit は浅い goto の履歴の印に `page.url.href` を `pageUrl` として書くので、同じハッシュが印にも入りうる（記録）。
// 失敗の予定は、前提（シートが開く・閉じる）を確かめたあと、最後の確かめの直前に付ける。
test("既知: 退けた #approve&… が Kit の page.url に残る（記録）", async ({ page }) => {
  await page.goto(`/?sheet=harness#approve&${confirmQuery}`);
  await expect(page.getByRole("dialog", { name: "ホームのガードのシート" })).toBeVisible();
  const kitUrl = page.getByTestId("home-kit-url");
  test.info().annotations.push({
    type: "kit-page-url-after-rejected-landing",
    description: (await kitUrl.textContent())?.replaceAll(/[0-9a-f]{64}/gu, "…") ?? "",
  });
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page).toHaveURL(/\/$/u);
  test.info().annotations.push({
    type: "kit-history-metadata-after-close",
    description: (await page.evaluate(() => JSON.stringify(history.state)))
      .replaceAll(/[0-9a-f]{64}/gu, "…")
      .replaceAll(/[0-9]{13}/gu, "…"),
  });
  test.fail();
  await expect(kitUrl).not.toContainText("approve", { timeout: 1000 });
});
