/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 端末の追加のシート（docs/ui-sheets.md 1 章・4.2 の端末の行・6.3 の UI-S4 のゲート）。本物の入口（端末のページ）で、
// 開閉・閉じ方・履歴・焦点・形と、QR・貼り付けの準備中の「中止しますか？」、完了待ち・復旧キットの準備と公開の待ちの
// 「閉じますか？」、閉じたあと一覧の上に出る文を確かめる（6.2 の 1〜4・6・8）。処理は作り物
// （`routes/ui-harness/harness-devices.ts`）で、試験が進めるまで続く。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  dragDown,
  expectNoBodyLock,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";
import { exposed, focused } from "./support.ts";

const TITLE = "端末を追加";
const INVITE = "rime-pair:harness-invite-value";
const STARTING_REASON = "追加の準備中は、下に引いても外を押しても閉じません。";
const STARTING_BODY =
  "中止すると、この端末は追加の準備をやめます。やり直すときは、新しい端末で招待コードを作ってください。";
const STOPPED = "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。";
const WAITING = "追加の準備ができました。新しい端末の画面で完了を待っています。";
const WAITING_BODY =
  "閉じても、この画面（端末）を開いている間は、新しい端末の完了を待ち続けます。結果は一覧に出ます。待つのをやめるときは「追加をやめる」を押してください。別の画面へ移ると、この端末は待つのをやめます。";
const KIT_PREPARING_BODY =
  "閉じても、この画面（端末）を開いている間は、キットの登録の準備を続けます。結果はこの画面の一覧の上に出ます。約 1 分たっても終わらないときは、終わっていないことを一覧の上に出します。";
const KIT_ACTIVE = "復旧キットが有効になりました。保存したファイルは安全な場所に保管してください。";
const KIT_WAITING =
  "復旧キットを作成中です。数分以内に、キットのページでファイルを保存して読み戻してください。登録が済むと権限ログを公開します。このページを閉じた場合は、開き直すと公開を再開します。";
const KIT_PUBLISHING_BODY =
  "閉じても、この画面を開いている間は、登録と公開の待ちを続けます。今の状態と次にすることは、一覧の上に出ます。";
const ADDED = "端末が追加されました。";

function opener(page: Page): Locator {
  return page.getByRole("main").getByRole("button", { name: "端末を追加する" });
}

function addSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

function confirmWindow(page: Page, title: string): Locator {
  return page.getByRole("alertdialog", { name: title });
}

async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  // 前のページ（同じ文書の外）を一つ置き、確定の後の戻るで履歴が余らないことを、次の戻り先で確かめる。
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/devices");
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await markDocument(page);
}

async function openFromPage(page: Page): Promise<void> {
  await opener(page).click();
  await expect(addSheet(page)).toBeVisible();
  await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await settled(page);
}

/** 招待コードを貼って「追加する」を押す（QR・貼り付けの準備中になる）。 */
async function startAdding(
  page: Page,
  kind: "ブラウザ" | "復旧キット" = "ブラウザ",
): Promise<void> {
  const sheet = addSheet(page);
  await sheet.getByLabel("招待コード").fill(INVITE);
  await sheet.getByLabel("名前", { exact: true }).fill("試しの新しい端末");
  await sheet.getByLabel("種類").selectOption({ label: kind });
  await sheet.getByRole("button", { name: "追加する", exact: true }).click();
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`端末の追加のシート（${label}）`, () => {
    test.use(device);

    test("ページから開く・「×」で閉じる（URL・履歴・焦点・形・スクロール・読み上げ）", async ({
      page,
    }) => {
      await start(page);
      await opener(page).scrollIntoViewIfNeeded();
      const scrolled = await page.evaluate(() => scrollY);
      const before = await page.evaluate(() => history.length);
      await openFromPage(page);
      expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
      const sheet = addSheet(page);
      await expect(sheet.getByLabel("招待コード")).toBeVisible();
      await expect(sheet.getByRole("button", { name: "QR を読み取る" })).toBeVisible();
      await expect(sheet.getByLabel("照合コード（8 桁の数字）")).toBeVisible();
      await expect(sheet.getByLabel("招待コード")).not.toBeFocused();
      expect(await page.evaluate(() => document.body.style.position)).toBe("fixed");
      const tree = await exposed(page);
      expect(tree).toContain(`dialog ${TITLE}`);
      expect(tree.filter((node) => node === "heading 端末")).toEqual([]);
      for (const key of ["Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        expect((await focused(page)).inPage).toBe(false);
      }
      // 入れた値（招待コード・名前）は URL・履歴に入らない（3.1）。
      await sheet.getByLabel("招待コード").fill(INVITE);
      expect(page.url()).not.toContain("rime-pair");
      expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain("rime-pair");

      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page).toHaveURL(/\/devices$/u);
      await expect(addSheet(page)).toHaveCount(0);
      await expect(opener(page)).toBeFocused();
      await expectNoBodyLock(page);
      expect(await page.evaluate(() => scrollY)).toBe(scrolled);
      expect(await sameDocument(page)).toBe(true);
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
      // 閉じたら最初の段階に戻す（入れた値は残さない。3.3・4.2）。
      await openFromPage(page);
      await expect(addSheet(page).getByLabel("招待コード")).toHaveValue("");
      await page.goBack();
      await expect(addSheet(page)).toHaveCount(0);
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
    });

    test(`Esc・戻る・進む・背景${label === "PC" ? "" : "・下に引く"}で閉じ、ページは残る`, async ({
      page,
    }) => {
      await start(page);
      await openFromPage(page);
      await page.keyboard.press("Escape");
      await expect(addSheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices$/u);
      await expect(opener(page)).toBeFocused();

      await openFromPage(page);
      await page.goBack();
      await expect(addSheet(page)).toHaveCount(0);
      await page.goForward();
      await expect(addSheet(page)).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await page.mouse.click(5, 5);
      await expect(addSheet(page)).toHaveCount(0);
      if (label !== "PC") {
        await openFromPage(page);
        await dragDown(page, 140);
        await expect(addSheet(page)).toHaveCount(0);
      }
      await expectNoBodyLock(page);
      expect(await sameDocument(page)).toBe(true);
    });

    test("QR・貼り付けの準備中は「中止しますか？」。拒んだ戻る・リンクで止めず、中止して閉じると一覧の上に今の文", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      await openFromPage(page);
      await startAdding(page);
      const sheet = addSheet(page);
      await expect(sheet.getByText("追加の準備中です。")).toBeVisible();
      // 背景・引くは理由の一行だけで閉じない（2.3）。
      await page.mouse.click(5, 5);
      await expect(sheet.getByRole("status").filter({ hasText: STARTING_REASON })).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      if (label !== "PC") {
        await dragDown(page, 140);
        await expect(sheet).toBeVisible();
      }
      // 「×」は「中止」に替わり、確かめの窓（L99: 閉じれば止まる操作は「中止しますか？」）。焦点は続ける側。
      await sheet.getByRole("button", { name: "中止", exact: true }).click();
      const window = confirmWindow(page, "追加の準備を中止しますか？");
      await expect(window).toBeVisible();
      await expect(window).toHaveAccessibleDescription(STARTING_BODY);
      await expect(window.getByRole("button", { name: "追加の準備を続ける" })).toBeFocused();
      await window.getByRole("button", { name: "追加の準備を続ける" }).click();
      await expect(window).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: "中止", exact: true })).toBeFocused();
      // シートの中の「追加を中止」も同じ確かめの窓を通る（2.3）。
      await sheet.getByRole("button", { name: "追加を中止" }).click();
      await expect(window).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(window).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: "追加を中止" })).toBeFocused();
      // 同じ文書の中の戻る: 拒んで積み直し、確かめの窓。準備は止めない（2.3・6.2 の 8）。
      await page.goBack();
      await expect(window).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await window.getByRole("button", { name: "追加の準備を続ける" }).click();
      // アプリの中のリンク（下のタブ）も取り消して確かめの窓。ページの寿命は終わらない（3.2）。
      await page
        .locator('nav a[href="/history"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      await expect(window).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await window.getByRole("button", { name: "追加の準備を続ける" }).click();
      expect(await devicesLog(page)).toMatchObject({ addCalls: 1, aborted: 0, abortedAtStart: 0 });
      await expect(sheet.getByText("追加の準備中です。")).toBeVisible();

      await sheet.getByRole("button", { name: "中止", exact: true }).click();
      await window.getByRole("button", { name: "中止して閉じる" }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices$/u);
      await expect(opener(page)).toBeFocused();
      await expectNoBodyLock(page);
      // 閉じたあとは一覧の上に、今の文（4.2）。シートの外の一か所だけ。
      await expect(page.getByRole("main").getByText(STOPPED)).toHaveCount(1);
      expect(await devicesLog(page)).toMatchObject({ addCalls: 1, aborted: 1 });
      expect(await sameDocument(page)).toBe(true);
      expect(await page.evaluate(() => history.length)).toBe(before + 1);

      // 次の試行には、中止済みの signal を渡さない。
      await openFromPage(page);
      await startAdding(page);
      await expect(addSheet(page).getByText("追加の準備中です。")).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ addCalls: 2, abortedAtStart: 0, aborted: 1 });
    });

    test("確かめの窓を出している間に準備が終わったら、窓を閉じて選び直してもらう（2.3）", async ({
      page,
    }) => {
      await start(page);
      await openFromPage(page);
      await startAdding(page);
      const sheet = addSheet(page);
      await sheet.getByRole("button", { name: "中止", exact: true }).click();
      const window = confirmWindow(page, "追加の準備を中止しますか？");
      await expect(window).toBeVisible();
      await devicesHook(page, "ready");
      await expect(window).toHaveCount(0);
      await expect(
        sheet
          .getByRole("status")
          .filter({ hasText: "状態が変わりました。もう一度選んでください。" }),
      ).toBeVisible();
      await expect(sheet.getByText(WAITING)).toBeVisible();
      await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
    });

    test("完了待ちは「閉じますか？」。閉じると一覧の上に今の文と「追加をやめる」「開く」、完了したら「端末が追加されました。」", async ({
      page,
    }) => {
      await start(page);
      await openFromPage(page);
      await startAdding(page);
      await devicesHook(page, "ready");
      const sheet = addSheet(page);
      await expect(sheet.getByText(WAITING)).toBeVisible();
      await expect(sheet.getByRole("button", { name: "追加をやめる" })).toBeVisible();
      // 止まらない操作を「中止」と呼ばない（L99）。
      await sheet.getByRole("button", { name: "閉じる…" }).click();
      const window = confirmWindow(page, "閉じますか？");
      await expect(window).toHaveAccessibleDescription(WAITING_BODY);
      await expect(window.getByRole("button", { name: "シートに戻る" })).toBeFocused();
      await expect(window.getByText(/中止/u)).toHaveCount(0);
      await window.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices$/u);
      const main = page.getByRole("main");
      await expect(main.getByText(WAITING)).toHaveCount(1);
      await expect(main.getByRole("button", { name: "追加をやめる" })).toBeVisible();
      // 「開く」で、同じ待機をシートの中に出す（ページの上からは消える。4.1 の一か所だけ）。
      await main.getByRole("button", { name: "開く", exact: true }).click();
      await expect(addSheet(page).getByText(WAITING)).toBeVisible();
      await expect(main.getByText(WAITING)).toHaveCount(0);
      await addSheet(page).getByRole("button", { name: "閉じる…" }).click();
      await confirmWindow(page, "閉じますか？")
        .getByRole("button", { name: "閉じる", exact: true })
        .click();
      await expect(addSheet(page)).toHaveCount(0);
      // 待機はページで続く。完了したら今の文。
      await devicesHook(page, "complete");
      await expect(main.getByText(ADDED)).toBeVisible({ timeout: 10_000 });
      await expect(main.getByRole("button", { name: /^試しの新しい端末/u })).toBeVisible();
      await expect(main.getByRole("button", { name: "追加をやめる" })).toHaveCount(0);
      expect(await devicesLog(page)).toMatchObject({ addCalls: 1, aborted: 0 });
      expect(await sameDocument(page)).toBe(true);
    });

    test("完了待ちのとき一覧の上の「追加をやめる」で待機を終える", async ({ page }) => {
      await start(page);
      await openFromPage(page);
      await startAdding(page);
      await devicesHook(page, "ready");
      await addSheet(page).getByRole("button", { name: "閉じる…" }).click();
      await confirmWindow(page, "閉じますか？")
        .getByRole("button", { name: "閉じる", exact: true })
        .click();
      const main = page.getByRole("main");
      await main.getByRole("button", { name: "追加をやめる" }).click();
      await expect(main.getByText(STOPPED)).toBeVisible();
      await expect(main.getByText(WAITING)).toHaveCount(0);
      expect((await devicesLog(page)).finishCalls).toBeGreaterThan(0);
    });

    test("復旧キットの登録の準備と公開の待ちは「閉じますか？」。閉じても続き、結果は一覧の上に出る", async ({
      page,
    }) => {
      await start(page);
      await openFromPage(page);
      await startAdding(page, "復旧キット");
      const sheet = addSheet(page);
      await sheet.getByRole("button", { name: "閉じる…" }).click();
      const window = confirmWindow(page, "閉じますか？");
      await expect(window).toHaveAccessibleDescription(KIT_PREPARING_BODY);
      await window.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices$/u);
      // 準備はページの寿命で続く。公開の待ちに入ると、一覧の上に今の文。
      await devicesHook(page, "kitReady");
      const main = page.getByRole("main");
      await expect(main.getByText(KIT_WAITING)).toHaveCount(1);
      // 開き直すと、公開の待ちの「閉じますか？」。
      await opener(page).click();
      await expect(addSheet(page).getByText(KIT_WAITING)).toBeVisible();
      await addSheet(page).getByRole("button", { name: "閉じる…" }).click();
      await expect(confirmWindow(page, "閉じますか？")).toHaveAccessibleDescription(
        KIT_PUBLISHING_BODY,
      );
      await confirmWindow(page, "閉じますか？")
        .getByRole("button", { name: "閉じる", exact: true })
        .click();
      await expect(addSheet(page)).toHaveCount(0);
      await devicesHook(page, "publish", "published");
      await expect(main.getByText(KIT_ACTIVE)).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ aborted: 0, abortedAtStart: 0 });
    });

    test("復旧キットの公開の待ちに拒んだアプリの中のリンクで、公開の待ち（ページの寿命）を止めない", async ({
      page,
    }) => {
      await start(page);
      await openFromPage(page);
      await startAdding(page, "復旧キット");
      await devicesHook(page, "kitReady");
      const sheet = addSheet(page);
      await expect(sheet.getByText(KIT_WAITING)).toBeVisible();
      await page
        .locator('nav a[href="/"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      const window = confirmWindow(page, "閉じますか？");
      await expect(window).toBeVisible();
      await window.getByRole("button", { name: "シートに戻る" }).click();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
      await devicesHook(page, "publish", "expired");
      await expect(
        sheet.getByText(
          "キットの登録を確認できませんでした。キットのページからやり直してください。",
        ),
      ).toBeVisible();
      // 公開の待ちが終わったので、ガードは外れ、「×」で閉じる。
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      // 実際に別のルートへ移ったら、ページの寿命を終える。
      await page
        .locator('nav a[href="/"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      await expect(page).toHaveURL(/\/$/u);
      await expect.poll(async () => (await devicesLog(page)).aborted).toBeGreaterThan(0);
    });
  });
}
