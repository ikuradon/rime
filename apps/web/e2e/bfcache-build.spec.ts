/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 文書を実際に離れたときのページの寿命（docs/ui-sheets.md 3.2・4.4、PR #130 のレビュー t279 の F2）。BFCache に入れる
// 配信と、BFCache を止めない Chromium（playwright.config.ts の bfcache-api1。版 1 のビルド）で:
// - 別の文書へ移る（`pagehide`）と、ページの寿命を終える（キットの公開の待ちなどを止める）。
// - BFCache から戻ったら、前の試行とその入力を捨て、新しい試行には新しい寿命（中止されていない signal）を渡す。
// - 同じ文書の中の離脱（アプリの中のリンク）でも寿命を終える。取り消された遷移では終えない（ほかの試験）。
// 版 1 のビルドで動かすのは、既定の版 2 のページが文書を離れるときに BFCache へ入ったり入らなかったりして、
// `pageshow.persisted` の断言が揺れるため（`notRestoredReasons` は masked／navigation-canceled）。
import { expect, test, type Page } from "@playwright/test";
import { devicesHook, devicesLog, dialog, iPhone, useHarnessApp } from "./real-entry.ts";

test.use(iPhone);

const KIT_WAITING = /キットのページでファイルを保存して読み戻してください/u;

async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  await page.addInitScript(() => {
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      Reflect.set(globalThis, "rimeRestored", event.persisted);
    });
  });
  await page.goto("/devices");
  await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
  const add = dialog(page, "端末を追加");
  await add.getByLabel("招待コード").fill("rime-pair:harness-invite-value");
  await add.getByLabel("種類").selectOption({ label: "復旧キット" });
  await add.getByRole("button", { name: "追加する", exact: true }).click();
  await devicesHook(page, "kitReady");
  await expect(add.getByText(KIT_WAITING)).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ addCalls: 1, aborted: 0 });
}

test("別の文書へ移って BFCache から戻ると、前の公開の待ちは終わり、新しい試行には新しい寿命を渡す", async ({
  page,
}) => {
  await start(page);
  await page.goto("/settings?leave=document");
  await page.goBack({ waitUntil: "commit" });
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(globalThis, "rimeRestored") === true)).toBe(true);
  // 前の試行（キットの登録と公開の待ち）は、文書を離れたときに止めた。戻っても続けない。
  const log = await devicesLog(page);
  expect(log.aborted).toBeGreaterThan(0);
  const add = dialog(page, "端末を追加");
  await expect(add).toBeVisible();
  await expect(add.getByText(KIT_WAITING)).toHaveCount(0);
  await expect(add.getByLabel("招待コード")).toHaveValue("");
  await expect(add.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
  // 新しい試行には、中止されていない signal を渡す。
  await add.getByLabel("招待コード").fill("rime-pair:harness-invite-value");
  await add.getByRole("button", { name: "追加する", exact: true }).click();
  await expect(add.getByText("追加の準備中です。")).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ addCalls: 2, abortedAtStart: 0 });
  expect((await devicesLog(page)).aborted).toBe(log.aborted);
});

test("同じ文書の中で別のルートへ移っても、ページの寿命を終える", async ({ page }) => {
  await start(page);
  // 公開の待ちの間はガードがある。閉じると決めてから、アプリの中のリンクで移る。
  await dialog(page, "端末を追加").getByRole("button", { name: "閉じる…" }).click();
  await page
    .getByRole("alertdialog", { name: "閉じますか？" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await expect(page).toHaveURL(/\/devices$/u);
  await page.locator('nav a[href="/history"]').first().click();
  await expect(page).toHaveURL(/\/history$/u);
  await expect.poll(async () => (await devicesLog(page)).aborted).toBeGreaterThan(0);
});
