/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザの中の値を読む */
// 端末の追加のシートの入力とキーボード（docs/ui-sheets.md 2.4・6.2 の 5、iPhone の幅、visualViewport の差し替え）。
// 招待コード・名前・照合コードの欄に焦点があり見える高さが縮むと、シートの下端がキーボードの上に合い、欄が見え、
// 本文の中のボタンへ本文のスクロールだけで届く（後ろのページは動かない）。
import { expect, test, type Page } from "@playwright/test";
import { dialog, iPhone, useHarnessApp } from "./real-entry.ts";

async function viewport(
  page: Page,
  height: number,
  offsetTop: number,
  type: string,
): Promise<void> {
  await page.evaluate(
    ([h, top, kind]) => {
      const fake = Reflect.get(globalThis, "fakeViewport") as EventTarget & {
        height: number;
        offsetTop: number;
      };
      fake.height = h;
      fake.offsetTop = top;
      fake.dispatchEvent(new Event(kind));
    },
    [height, offsetTop, type] as const,
  );
}

test.use(iPhone);
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const fake = Object.assign(new EventTarget(), {
      height: window.innerHeight,
      width: window.innerWidth,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
      onresize: null,
      onscroll: null,
      onscrollend: null,
    });
    Object.defineProperty(window, "visualViewport", { value: fake, configurable: true });
    Reflect.set(globalThis, "fakeViewport", fake);
  });
});

for (const [label, button] of [
  ["招待コード", "追加する"],
  ["名前", "追加する"],
  ["照合コード（カメラなし）", "絵文字で照合する"],
] as const) {
  test(`${label}の欄: キーボードの上に欄が見え、「${button}」へ本文のスクロールで届く。閉じたら戻る`, async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    await page.goto("/devices");
    await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
    const sheet = dialog(page, "端末を追加");
    await expect(sheet).toBeVisible();
    const field = sheet.getByLabel(label, { exact: true });
    // 開いた直後は欄に焦点を置かない（キーボードを出さない。2.2・2.4）。
    await expect(field).not.toBeFocused();
    const pageScroll = await page.evaluate(() => scrollY);
    await field.click();
    await viewport(page, 420, 0, "resize");
    await expect(sheet).toHaveAttribute("data-keyboard", "open");
    const box = await sheet.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(420);
    await expect(field).toBeInViewport();
    const fieldBox = await field.boundingBox();
    // 小数点以下の丸め（部分画素）は許す。
    expect((fieldBox?.y ?? 0) + (fieldBox?.height ?? 0)).toBeLessThanOrEqual(420.5);
    const target = sheet.getByRole("button", { name: button, exact: true });
    await target.scrollIntoViewIfNeeded();
    const targetBox = await target.boundingBox();
    expect(targetBox?.y ?? 0).toBeGreaterThanOrEqual((box?.y ?? 0) - 0.5);
    expect((targetBox?.y ?? 0) + (targetBox?.height ?? 0)).toBeLessThanOrEqual(420.5);
    expect(await page.evaluate(() => scrollY)).toBe(pageScroll);
    // 見える領域が下へずれた（offsetTop）ときも、その下端に合わせる。
    await viewport(page, 420, 100, "scroll");
    const shifted = await sheet.boundingBox();
    expect(Math.round((shifted?.y ?? 0) + (shifted?.height ?? 0))).toBe(520);
    await viewport(page, 420, 0, "scroll");
    await field.fill(label === "照合コード（カメラなし）" ? "ab".repeat(16) : "rime-pair:x");
    await field.blur();
    await viewport(page, 844, 0, "resize");
    await expect(sheet).not.toHaveAttribute("data-keyboard", "open");
    expect(await sheet.evaluate((element) => element.getAttribute("style"))).toBeNull();
  });
}
