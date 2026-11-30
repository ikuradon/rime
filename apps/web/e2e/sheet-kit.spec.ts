/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 復旧キットのシート（docs/ui-sheets.md 1 章・3.1・6.3 の UI-S2 のゲート）。本物の入口（ホームと端末のページ）で、
// 開閉・閉じ方・履歴・再読み込み・起動中の扱い・焦点・スクロール・形を確かめる（6.2 の 1〜4・8・9）。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  dragDown,
  expectNoBodyLock,
  finishBoot,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";
import { exposed, focused } from "./support.ts";

interface Entry {
  name: string;
  path: string;
  heading: string;
  opener: (page: Page) => Locator;
}

const home: Entry = {
  name: "ホーム",
  path: "/",
  heading: "ホーム",
  opener: (page) => page.getByRole("button", { name: "復旧キットを作る", exact: true }),
};
const devicesPage: Entry = {
  name: "端末",
  path: "/devices",
  heading: "端末",
  opener: (page) => page.getByRole("button", { name: /^復旧キット/u }),
};
const entries = [home, devicesPage];

const sheetUrl = (path: string) => new RegExp(`${path === "/" ? "/" : path}\\?sheet=kit$`, "u");
const pageUrl = (path: string) => new RegExp(`${path === "/" ? "/" : path}$`, "u");

async function openFromPage(page: Page, entry: Entry): Promise<void> {
  await entry.opener(page).click();
  await expect(dialog(page, "復旧キット")).toBeVisible();
  await expect(page).toHaveURL(sheetUrl(entry.path));
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await settled(page);
}

async function start(page: Page, entry: Entry, kits = 0): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits });
  // 前のページ（同じ文書の外）を一つ置き、確定の後の戻るで履歴が余らないことを、次の戻り先で確かめる。
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto(entry.path);
  await expect(page.getByRole("heading", { level: 1, name: entry.heading })).toBeVisible();
  await markDocument(page);
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`復旧キット（${label}）`, () => {
    test.use(device);

    for (const entry of entries) {
      test(`${entry.name}: ページから開く・「×」で閉じる（URL・履歴・焦点・形・スクロール・読み上げ）`, async ({
        page,
      }) => {
        await start(page, entry);
        const opener = entry.opener(page);
        await opener.scrollIntoViewIfNeeded();
        const scrolled = await page.evaluate(() => scrollY);
        const before = await page.evaluate(() => history.length);
        await openFromPage(page, entry);
        expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
        expect(await page.evaluate(() => history.length)).toBe(before + 1);
        // 見出しの横の「×」は小さいまま（狭い画面の「ボタンは幅いっぱい」を当てない）。見出しは一行。
        const close = await page.locator(".sheet-close").boundingBox();
        const title = await page.locator("dialog.sheet h2").boundingBox();
        expect(close?.width).toBeLessThan(80);
        expect(title?.height).toBeLessThan(48);
        // 中身（今の端末のページの文）と、キットのページへのリンク（別のタブ）。
        const kit = dialog(page, "復旧キット");
        await expect(kit.getByText("まだありません")).toBeVisible();
        await expect(kit.getByText(/古いキットは\s*72 時間後に失効します。/u)).toBeVisible();
        const link = kit.getByRole("link", { name: "キットのページを開く" });
        await expect(link).toHaveAttribute("target", "_blank");
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
        // 後ろのページは止まり、読み上げに出ない。名前は見出し。
        expect(await page.evaluate(() => document.body.style.position)).toBe("fixed");
        const tree = await exposed(page);
        expect(tree).toContain("dialog 復旧キット");
        expect(tree.filter((node) => node === `heading ${entry.heading}`)).toEqual([]);
        // Tab・Shift+Tab はシートの中だけを回る。
        for (const key of ["Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
          await page.keyboard.press(key);
          expect((await focused(page)).inPage).toBe(false);
        }
        // URL には秘密やそれに近い値を入れない（種類だけ）。
        expect(new URL(page.url()).search).toBe("?sheet=kit");

        await kit.getByRole("button", { name: "閉じる", exact: true }).click();
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(dialog(page, "復旧キット")).toHaveCount(0);
        await expect(opener).toBeFocused();
        await expectNoBodyLock(page);
        expect(await page.evaluate(() => scrollY)).toBe(scrolled);
        expect(await sameDocument(page)).toBe(true);
        // 確定の後の戻るで閉じたので、履歴は余らない: 次の戻るで前のページへ。
        expect(await page.evaluate(() => history.length)).toBe(before + 1);
        await page.goBack();
        await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
      });

      test(`${entry.name}: Esc・戻る・進む・背景${label === "PC" ? "" : "・下に引く"}で閉じ、ページは残る`, async ({
        page,
      }) => {
        await start(page, entry);
        const opener = entry.opener(page);

        await openFromPage(page, entry);
        await page.keyboard.press("Escape");
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(opener).toBeFocused();

        await openFromPage(page, entry);
        await page.goBack();
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(dialog(page, "復旧キット")).toHaveCount(0);
        await expect(page.getByRole("heading", { level: 1, name: entry.heading })).toBeVisible();
        expect(await sameDocument(page)).toBe(true);
        await page.goForward();
        await expect(dialog(page, "復旧キット")).toBeVisible();
        await expect(page).toHaveURL(sheetUrl(entry.path));
        await settled(page);

        await page.mouse.click(4, 4);
        await expect(dialog(page, "復旧キット")).toHaveCount(0);
        await expect(page).toHaveURL(pageUrl(entry.path));

        if (label !== "PC") {
          await openFromPage(page, entry);
          await dragDown(page, 120);
          await expect(dialog(page, "復旧キット")).toHaveCount(0);
          await expect(page).toHaveURL(pageUrl(entry.path));
        }
        await expectNoBodyLock(page);
        expect(await sameDocument(page)).toBe(true);
      });
    }
  });
}

test.describe("復旧キット（iPhone の幅）: 再読み込み・直リンク・起動中", () => {
  test.use(iPhone);

  for (const entry of entries) {
    test(`${entry.name}: 再読み込みで開き直し、「×」は置き換えで閉じて焦点は h1`, async ({
      page,
    }) => {
      await start(page, entry);
      await openFromPage(page, entry);
      await page.reload();
      await expect(dialog(page, "復旧キット")).toBeVisible();
      await expect(page).toHaveURL(sheetUrl(entry.path));
      await expect(page.locator("dialog.sheet h2")).toBeFocused();
      await settled(page);
      const length = await page.evaluate(() => history.length);
      await page.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page).toHaveURL(pageUrl(entry.path));
      expect(await page.evaluate(() => history.length)).toBe(length);
      await expect(page.getByRole("heading", { level: 1, name: entry.heading })).toBeFocused();
      await expectNoBodyLock(page);
    });

    test(`${entry.name}: 起動中は sheet= を消さずに待ち、ready で開く`, async ({ page }) => {
      await useHarnessApp(page, { phase: "ready", hold: true });
      await page.goto(`${entry.path}?sheet=kit`);
      await page.waitForTimeout(500);
      await expect(page).toHaveURL(sheetUrl(entry.path));
      await expect(dialog(page, "復旧キット")).toHaveCount(0);
      await finishBoot(page);
      await expect(dialog(page, "復旧キット")).toBeVisible();
      await expect(page).toHaveURL(sheetUrl(entry.path));
    });

    for (const phase of ["none", "failed"] as const) {
      test(`${entry.name}: 起動が ${phase} で終わったら、sheet= を外して「開けませんでした」`, async ({
        page,
      }) => {
        await useHarnessApp(page, { phase, bootMs: 300 });
        await page.goto(`${entry.path}?sheet=kit`);
        await expect(page.getByText("この画面は開けませんでした。")).toBeVisible();
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(dialog(page, "復旧キット")).toHaveCount(0);
      });
    }
  }

  test("キットがあるときは件数を出す", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", kits: 2 });
    await page.goto("/devices?sheet=kit");
    const kit = dialog(page, "復旧キット");
    await expect(kit.getByText("登録している復旧キット: 2 件")).toBeVisible();
    await expect(kit.getByText("まだありません")).toHaveCount(0);
  });

  // UI-S4 で端末の追加の欄はシート（`/devices?sheet=add`）に移った。ページに残るのは、追加の待機（ページの部品が
  // 持つ処理と文）なので、それが復旧キットのシートの開閉で外れないことを見る（6.2 の 8）。
  test("端末のページ: シートの開閉で、ページの部品と走っている追加の待機は外れない（6.2 の 8）", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    await page.goto("/settings");
    await page.goto("/devices");
    await markDocument(page);
    await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
    const add = dialog(page, "端末を追加");
    await add.getByLabel("招待コード").fill("rime-pair:試しの値");
    await add.getByRole("button", { name: "追加する", exact: true }).click();
    await devicesHook(page, "ready");
    await add.getByRole("button", { name: "閉じる…" }).click();
    await page
      .getByRole("alertdialog", { name: "閉じますか？" })
      .getByRole("button", { name: "閉じる", exact: true })
      .click();
    await expect(add).toHaveCount(0);
    const waiting = page
      .getByRole("main")
      .getByText("追加の準備ができました。新しい端末の画面で完了を待っています。");
    await expect(waiting).toBeVisible();
    await openFromPage(page, devicesPage);
    await page.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page).toHaveURL(/\/devices$/u);
    await expect(waiting).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("button", { name: "追加をやめる" }),
    ).toBeVisible();
    expect(await devicesLog(page)).toMatchObject({ addCalls: 1, aborted: 0 });
    expect(await sameDocument(page)).toBe(true);
    // 入力した値は URL に入らない。
    await openFromPage(page, devicesPage);
    expect(page.url()).not.toContain("rime-pair");
  });
});

test.describe("動きを減らす", () => {
  test.use({ ...iPhone, reducedMotion: "reduce" });

  test("prefers-reduced-motion では開く動きが無い", async ({ page }) => {
    await start(page, home);
    await home.opener(page).click();
    await expect(dialog(page, "復旧キット")).toBeVisible();
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  });
});
