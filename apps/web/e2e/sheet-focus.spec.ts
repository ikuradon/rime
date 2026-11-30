/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 焦点と読み上げ（2.2、6.2 の 1、6.3 の焦点）。
import { expect, test } from "@playwright/test";
import {
  button,
  confirmWindow,
  exposed,
  focused,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
} from "./support.ts";

for (const { name, viewport, mobile } of [
  { name: "iPhone", viewport: { width: 390, height: 844 }, mobile: true },
  { name: "PC", viewport: { width: 1280, height: 800 }, mobile: false },
]) {
  test.describe(name, () => {
    test.use({ viewport, isMobile: mobile, hasTouch: mobile });

    test("開くと見出しへ。Tab・Shift+Tab はシートの中だけを回り、後ろのページへ出ない", async ({
      page,
    }) => {
      await openHarness(page);
      await openSheet(page, "ふだんのシート", "plain");
      await expect(page.getByRole("heading", { level: 2, name: "ふだんのシート" })).toBeFocused();
      const visited = new Set<string>();
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let step = 0; step < 8; step += 1) {
          await page.keyboard.press(key);
          const now = await focused(page);
          // 最後の要素の次はブラウザの外（body）を一度通って、シートの最初へ戻る（top layer の決まり）。
          expect(now.inPage, `${key} ${step}: ${now.label}`).toBe(false);
          if (now.inSheet) visited.add(now.label);
        }
      }
      expect([...visited].toSorted()).toEqual([
        "BUTTON ",
        "BUTTON 完了",
        "BUTTON 長い本文のシートへ",
      ]);
    });

    test("読み上げの木: 後ろのページは出ず、名前は見出し", async ({ page }) => {
      await openHarness(page);
      expect(await exposed(page)).toContain("heading シートの試し");
      await openSheet(page, "ふだんのシート", "plain");
      const names = await exposed(page);
      expect(names).toContain("dialog ふだんのシート");
      expect(names).not.toContain("heading シートの試し");
      expect(names.some((line) => line.includes("試しの本文"))).toBe(false);
      await expect(sheet(page)).toMatchAriaSnapshot(`
        - dialog "ふだんのシート":
          - heading "ふだんのシート" [level=2]
          - button "閉じる"
          - paragraph: 五つのどの手段でも、そのまま閉じます。
          - button "長い本文のシートへ"
          - button "完了"
      `);
    });

    test("閉じると開いたボタンへ戻る", async ({ page }) => {
      await openHarness(page);
      await openSheet(page, "ふだんのシート", "plain");
      await page.keyboard.press("Escape");
      await expect(sheet(page)).toHaveCount(0);
      await expect(button(page, "ふだんのシート")).toBeFocused();
      await openSheet(page, "長い本文のシート", "long");
      await page.getByRole("button", { name: "閉じる", exact: true }).last().click();
      await expect(sheet(page)).toHaveCount(0);
      await expect(button(page, "長い本文のシート")).toBeFocused();
    });

    test("URL から開いたシートを閉じると、ページの h1 へ", async ({ page }) => {
      await page.goto("/ui-harness?sheet=plain");
      await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
      await expect(page.locator("dialog.sheet h2")).toBeFocused();
      await page.getByRole("button", { name: "閉じる" }).click();
      await expect(sheet(page)).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    });

    test("確かめの窓: 題と説明を結び、焦点は戻る側。Esc で窓だけ閉じ、元の位置へ戻る", async ({
      page,
    }) => {
      await openHarness(page);
      await openGuarded(page);
      await button(page, "段階を進める").focus();
      await button(page, "中止する").click();
      const window = confirmWindow(page);
      await expect(window).toBeVisible();
      await expect(window).toHaveAccessibleName("試しの操作を中止しますか？");
      await expect(window).toHaveAccessibleDescription("中止すると、この操作は続けられません。");
      await expect(button(page, "操作を続ける")).toBeFocused();
      const names = await exposed(page);
      expect(names).toContain("alertdialog 試しの操作を中止しますか？");
      expect(names).not.toContain("button 始める");
      await page.keyboard.press("Escape");
      await expect(window).toHaveCount(0);
      await expect(sheet(page)).toBeVisible();
      await expect(button(page, "中止する")).toBeFocused();
    });

    test("段階が変わって窓が閉じたら、シートの元の位置へ戻り、一行で知らせる", async ({ page }) => {
      await openHarness(page);
      await openGuarded(page);
      await button(page, "1 秒後に段階を進める").click();
      await button(page, "中止").click();
      await expect(confirmWindow(page)).toHaveAccessibleName("試しの操作を中止しますか？");
      await expect(confirmWindow(page)).toHaveCount(0, { timeout: 3000 });
      await expect(page.getByRole("status")).toHaveText(
        "状態が変わりました。もう一度選んでください。",
      );
      await expect(button(page, "閉じる…")).toBeFocused();
      // 古い文のまま危ない側を押せない。新しい段階の窓は「閉じますか？」。
      await button(page, "閉じる…").click();
      await expect(confirmWindow(page)).toHaveAccessibleName("閉じますか？");
      await expect(button(page, "シートに戻る")).toBeFocused();
    });
  });
}
