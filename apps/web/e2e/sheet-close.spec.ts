/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 閉じ方とガード（2.3、6.2 の 2、6.3 の Esc）。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  confirmWindow,
  expectRunning,
  focused,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
} from "./support.ts";

async function dragDown(page: Page, distance: number): Promise<void> {
  const box = await page.locator(".sheet-grab").boundingBox();
  if (box === null) throw new Error("no grabber");
  const x = box.x + box.width / 3;
  const y = box.y + 6;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + distance / 2);
  await page.mouse.move(x, y + distance);
  await page.mouse.up();
}

async function clickBackdrop(page: Page): Promise<void> {
  await page.mouse.click(4, 4);
}

const ways: { name: string; close: (page: Page) => Promise<void> }[] = [
  {
    name: "「×」",
    close: async (page) => {
      await page.getByRole("button", { name: "閉じる", exact: true }).click();
    },
  },
  {
    name: "Esc",
    close: async (page) => {
      await page.keyboard.press("Escape");
    },
  },
  {
    name: "戻る",
    close: async (page) => {
      await page.goBack();
    },
  },
  { name: "背景", close: clickBackdrop },
  {
    name: "下に引く",
    close: async (page) => {
      await dragDown(page, 120);
    },
  },
];

test.describe("ふだん（iPhone の幅）", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  for (const { name, close } of ways) {
    test(`${name}でそのまま閉じ、ページは残る`, async ({ page }) => {
      await openHarness(page);
      await openSheet(page, "ふだんのシート", "plain");
      await close(page);
      await expect(sheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/\/ui-harness$/u);
      await expect(page.getByTestId("lifetime")).toHaveText("0");
      await expect(page.getByTestId("mounts")).toHaveText("1/1");
    });
  }

  test("少しだけ引いても閉じない", async ({ page }) => {
    await openHarness(page);
    await openSheet(page, "ふだんのシート", "plain");
    await dragDown(page, 30);
    await expect(sheet(page)).toBeVisible();
  });
});

test.describe("中央の窓（PC）", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("背景を押すと閉じる。つまみは無く、引いても閉じない", async ({ page }) => {
    await openHarness(page);
    await openSheet(page, "ふだんのシート", "plain");
    await dragDown(page, 120);
    await expect(sheet(page)).toBeVisible();
    await clickBackdrop(page);
    await expect(sheet(page)).toHaveCount(0);
  });
});

test.describe("ガード中（iPhone の幅）", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  for (const { name, act } of [
    { name: "背景を押す", act: clickBackdrop },
    { name: "下に引く", act: (page: Page) => dragDown(page, 160) },
  ]) {
    test(`${name}では閉じず、理由の一行だけ。処理は続く`, async ({ page }) => {
      await openHarness(page);
      await openGuarded(page);
      await act(page);
      await expect(page.getByRole("status")).toHaveText(
        "操作中は、下に引いても外を押しても閉じません。",
      );
      await expect(sheet(page)).toBeVisible();
      await expect(confirmWindow(page)).toHaveCount(0);
      await expect(page).toHaveURL(/sheet=guard/u);
      await expectRunning(page);
    });
  }

  for (const source of ["「中止」", "Esc", "明示の「中止する」"] as const) {
    test(`${source}で確かめの窓。続けると処理はそのまま、中止すると止まって閉じる`, async ({
      page,
    }) => {
      await openHarness(page);
      await openGuarded(page);
      const ask = async () => {
        if (source === "Esc") await page.keyboard.press("Escape");
        else await button(page, source === "「中止」" ? "中止" : "中止する").click();
        await expect(confirmWindow(page)).toHaveAccessibleName("試しの操作を中止しますか？");
      };
      await ask();
      await button(page, "操作を続ける").click();
      await expect(confirmWindow(page)).toHaveCount(0);
      await expect(sheet(page)).toBeVisible();
      await expect(page).toHaveURL(/sheet=guard/u);
      await expectRunning(page);
      await expect(page.getByTestId("op")).not.toContainText("stopped");
      await ask();
      await button(page, "中止して閉じる").click();
      await expect(sheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/\/ui-harness$/u);
      await expect(page.getByTestId("op")).toContainText("stopped");
      await expect(page.getByTestId("lifetime")).toHaveText("0");
    });
  }

  test("止まらない段階は「閉じる…」と「閉じますか？」。閉じても処理は止めない", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    await button(page, "段階を進める").click();
    await button(page, "閉じる…").click();
    await expect(confirmWindow(page)).toHaveAccessibleName("閉じますか？");
    await button(page, "閉じる").click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.getByTestId("op")).toContainText("late");
    await expectRunning(page);
  });

  test("Esc を間を置かず 2 回押しても、確かめずに閉じない（URL・焦点・部品の寿命・処理が変わらない）", async ({
    page,
  }) => {
    await openHarness(page);
    await openGuarded(page);
    const url = page.url();
    // Chromium の close watcher が cancel を出さずに閉じたかを記録する（制御はどちらでも開き直す）。
    await page.evaluate(() => {
      const record = { cancel: 0, close: 0 };
      Object.assign(globalThis, { escRecord: record });
      document.querySelector("dialog.sheet")?.addEventListener("cancel", () => {
        record.cancel += 1;
      });
      document.querySelector("dialog.sheet")?.addEventListener("close", () => {
        record.close += 1;
      });
    });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await expect(sheet(page)).toBeVisible();
    await expect(page).toHaveURL(url);
    await expect(page.getByTestId("mounts")).toHaveText("1/0");
    await expect(page.getByTestId("lifetime")).toHaveText("0");
    await expect(page.getByTestId("op")).toContainText("running");
    const now = await focused(page);
    expect(now.inSheet, now.label).toBe(true);
    await expectRunning(page);
    const record = await page.evaluate(() => JSON.stringify(Reflect.get(globalThis, "escRecord")));
    test.info().annotations.push({ type: "chromium-esc-twice", description: record });
    // さらに続けて押しても同じ。
    for (let count = 0; count < 4; count += 1) await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    test.info().annotations.push({
      type: "chromium-esc-six",
      description: await page.evaluate(() => JSON.stringify(Reflect.get(globalThis, "escRecord"))),
    });
    await expect(sheet(page)).toBeVisible();
    await expect(page).toHaveURL(url);
    await expect(page.getByTestId("mounts")).toHaveText("1/0");
    expect((await focused(page)).inSheet).toBe(true);
  });

  test("操作が終わればガードが外れ、五つの手段でそのまま閉じる", async ({ page }) => {
    await openHarness(page);
    await openGuarded(page);
    await button(page, "終える").click();
    await expect(page.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    await clickBackdrop(page);
    await expect(sheet(page)).toHaveCount(0);
  });
});
