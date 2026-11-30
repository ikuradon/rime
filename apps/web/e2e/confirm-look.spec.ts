// 確認ページのシート風の見た目（docs/ui-sheets.md 5 章、模型 a14）。URL のあるページのままで、`<dialog>`・「×」・
// つまみ・引いて閉じる・背景を押して閉じる、は無い。見た目（板の角と背景）だけを変える。
import { expect, test, type Page } from "@playwright/test";
import { iPhone, pc, useHarnessApp } from "./real-entry.ts";
import { confirmQuery } from "./support.ts";

const confirmUrl = `/confirm?${confirmQuery}`;

function board(page: Page): Promise<Record<string, string>> {
  return page.locator("main").evaluate((main) => {
    const style = getComputedStyle(main);
    return {
      top: style.borderTopLeftRadius,
      bottom: style.borderBottomLeftRadius,
      background: style.backgroundColor,
    };
  });
}

for (const [label, device, bottom] of [
  ["iPhone の幅", iPhone, "0px"],
  ["PC", pc, "16px"],
] as const) {
  test.describe(label, () => {
    test.use(device);

    test("ページのまま、板の見た目だけ。閉じる部品は無く、URL・見出しは変わらない", async ({
      page,
    }) => {
      await useHarnessApp(page, { phase: "none" });
      await page.goto(confirmUrl);
      await expect(page.getByRole("heading", { level: 1, name: "つなぐ許可の確認" })).toBeVisible();
      await expect(page.getByText("この端末は登録されていないか、失効しています。")).toBeVisible();
      expect(await board(page)).toEqual({ top: "16px", bottom, background: "rgb(17, 29, 63)" });
      await expect(page.locator("dialog")).toHaveCount(0);
      await expect(page.locator(".sheet-grabber")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "閉じる", exact: true })).toHaveCount(0);
      // 背景を押しても何も起きない（ページのまま）。
      await page.mouse.click(2, 2);
      await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
      await expect(page.getByRole("heading", { level: 1, name: "つなぐ許可の確認" })).toBeVisible();
    });
  });
}
