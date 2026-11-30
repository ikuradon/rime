/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、SW の中の値を読む */
// 表示中の失効と、通知からの着地（R1c）が重なるとき（差し戻し 2 の F3）。ホームでボタンから復旧キットのシートを
// 開き（この文書で積んだ項目）、本物の SW が始めた文書の遷移（WindowClient.navigate()・rime.navigate）の応答を
// 待っている間に失効が確定しても、失効による自動の閉じが R1c の着地を取り消さないこと（docs/ui-sheets.md 3.4）。
// 遷移が成り立たずに元のページが残る場合と、遷移の無い失効（sheet-revoke.spec.ts）は、閉じて履歴を余らせない。
import { expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { dialog, iPhone, useHarnessApp } from "./real-entry.ts";
import { confirmQuery, controlled } from "./support.ts";

test.use(iPhone);

const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");
const HOLD_MS = 550;
const REVOKE_AFTER_MS = 250;

/** トップレベルの文書の応答を、決めた行き先だけ保留する（応答を待つ間に失効を起こすため）。 */
async function holdDocument(
  context: BrowserContext,
  match: (url: URL) => boolean,
  hold = HOLD_MS,
): Promise<void> {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && match(new URL(request.url())))
      await new Promise<void>((resolve) => {
        setTimeout(resolve, hold);
      });
    await route.continue();
  });
}

/** ホームで、ボタンから復旧キットのシートを開く（この文書で積んだ項目）。 */
async function openKitFromButton(page: Page): Promise<void> {
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await page.getByRole("button", { name: "復旧キットを作る", exact: true }).click();
  await expect(dialog(page, "復旧キット")).toBeVisible();
  await expect(page).toHaveURL(/\/\?sheet=kit$/u);
}

/** 遷移を始める前に、元の文書のタイマーで失効を起こす（遷移が始まると evaluate で待てないため）。 */
async function revokeSoon(page: Page, after = REVOKE_AFTER_MS): Promise<void> {
  await page.evaluate((delay) => {
    setTimeout(() => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => void>;
      hooks["revoke"]?.();
    }, delay);
  }, after);
}

async function workerNavigate(worker: Worker, url: string): Promise<void> {
  await worker.evaluate(async (target) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    const [client] = await scope.clients.matchAll({ type: "window" });
    void client?.navigate(target);
  }, url);
}

async function workerMessage(worker: Worker, url: string): Promise<void> {
  await worker.evaluate(async (target) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ postMessage: (data: unknown) => void }[]>;
      };
    };
    for (const client of await scope.clients.matchAll({ type: "window" }))
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage（SW から窓へ）
      client.postMessage({ type: "rime.navigate", url: target });
  }, url);
}

test("SW の WindowClient.navigate() の応答を待つ間に失効しても、確認ページへ着地する", async ({
  page,
  context,
}) => {
  await useHarnessApp(page, { phase: "ready", kits: 0 });
  const worker = await controlled(page);
  await openKitFromButton(page);
  await holdDocument(context, (url) => url.pathname === "/" && url.search === "");
  await revokeSoon(page);
  await workerNavigate(worker, `/#approve&${confirmQuery}`);
  await expect(page).toHaveURL(confirmPage, { timeout: 10_000 });
});

test("SW の rime.navigate（ページの location.assign）の応答を待つ間に失効しても、確認ページへ着地する", async ({
  page,
  context,
}) => {
  await useHarnessApp(page, { phase: "ready", kits: 0 });
  const worker = await controlled(page);
  await openKitFromButton(page);
  await holdDocument(context, (url) => url.pathname === "/confirm");
  await revokeSoon(page);
  await workerMessage(worker, `/confirm?${confirmQuery}`);
  await expect(page).toHaveURL(confirmPage, { timeout: 10_000 });
});

test("遷移が成り立たず（204）元のページが残るときも、失効したシートは閉じて sheet= を外す", async ({
  page,
  context,
}) => {
  await useHarnessApp(page, { phase: "ready", kits: 0 });
  const worker = await controlled(page);
  await openKitFromButton(page);
  await context.route("**/confirm*", async (route) => {
    if (!route.request().isNavigationRequest()) return route.continue();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, HOLD_MS);
    });
    return route.fulfill({ status: 204 });
  });
  await revokeSoon(page);
  await workerMessage(worker, `/confirm?${confirmQuery}`);
  await expect(dialog(page, "復旧キット")).toHaveCount(0);
  await page.waitForTimeout(HOLD_MS + 300);
  await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/u);
  await expect(page.getByText(/この端末は失効されています。/u)).toBeVisible();
  await expect(dialog(page, "復旧キット")).toHaveCount(0);
  expect(await page.evaluate(() => document.body.getAttribute("style"))).toBeNull();
});

// 差し戻し 3: 文書の応答の待ちが 10 秒を超えても、失効の自動の閉じは履歴を戻らない（時間で戻りを許さない）。
const LONG_HOLD_MS = 11_200;
const LATE_REVOKE_MS = 10_400;

test.describe("応答の待ちが 10 秒を超えるとき", () => {
  test.setTimeout(45_000);

  test("SW の WindowClient.navigate() の応答を 11 秒待つ間の 10.4 秒の失効でも、確認ページへ着地する", async ({
    page,
    context,
  }) => {
    await useHarnessApp(page, { phase: "ready", kits: 0 });
    const worker = await controlled(page);
    await openKitFromButton(page);
    await holdDocument(context, (url) => url.pathname === "/" && url.search === "", LONG_HOLD_MS);
    await revokeSoon(page, LATE_REVOKE_MS);
    await workerNavigate(worker, `/#approve&${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage, { timeout: 20_000 });
  });

  test("SW の rime.navigate の応答を 11 秒待つ間の 10.4 秒の失効でも、確認ページへ着地する", async ({
    page,
    context,
  }) => {
    await useHarnessApp(page, { phase: "ready", kits: 0 });
    const worker = await controlled(page);
    await openKitFromButton(page);
    await holdDocument(context, (url) => url.pathname === "/confirm", LONG_HOLD_MS);
    await revokeSoon(page, LATE_REVOKE_MS);
    await workerMessage(worker, `/confirm?${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage, { timeout: 20_000 });
  });
});
