/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// スクロールの止め方とキーボード（2.4、6.2 の 4・5、6.3）。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  confirmWindow,
  expectNoBodyLock,
  openGuarded,
  openHarness,
  openSheet,
  sheet,
} from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

function scrollY(page: Page): Promise<number> {
  return page.evaluate(() => window.scrollY);
}

test("開いている間は後ろのページが動かず、閉じると元の位置に戻り、body の固定が残らない", async ({
  page,
}) => {
  await openHarness(page);
  const lower = button(page, "ふだんのシート（下）");
  await lower.scrollIntoViewIfNeeded();
  const y = await scrollY(page);
  expect(y).toBeGreaterThan(200);
  await lower.click();
  await expect(page.getByRole("dialog", { name: "ふだんのシート" })).toBeVisible();
  const locked = await page.evaluate(() => ({
    position: document.body.style.position,
    top: document.body.style.top,
  }));
  expect(locked).toEqual({ position: "fixed", top: `-${y}px` });
  // 背景の上でホイールを回しても、後ろのページは動かない。
  await page.mouse.move(10, 10);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => document.body.style.top)).toBe(`-${y}px`);
  expect(await scrollY(page)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  expect(await scrollY(page)).toBe(y);
  await expectNoBodyLock(page);
});

test("本文の端まで来ても、後ろのページへ渡さない", async ({ page }) => {
  await openHarness(page);
  await openSheet(page, "長い本文のシート", "long");
  const body = page.locator(".sheet-body");
  const box = await body.boundingBox();
  if (box === null) throw new Error("no body");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let turn = 0; turn < 12; turn += 1) await page.mouse.wheel(0, 800);
  await expect
    .poll(() =>
      body.evaluate(
        (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1,
      ),
    )
    .toBe(true);
  // 後ろのページは動かない（開いたときの位置 0 のまま）。
  expect(await page.evaluate(() => document.body.style.top)).toBe("0px");
  expect(await scrollY(page)).toBe(0);
  await page.keyboard.press("Escape");
  await expectNoBodyLock(page);
});

test("確かめの窓が重なっても二重に止めず、閉じたら一度だけ外す", async ({ page }) => {
  await openHarness(page);
  await page.evaluate(() => {
    window.scrollTo(0, 120);
  });
  await expect(button(page, "ガードのシート")).toBeInViewport({ ratio: 1 });
  const y = await scrollY(page);
  expect(y).toBeGreaterThan(50);
  await openGuarded(page);
  await button(page, "中止").click();
  await expect(confirmWindow(page)).toBeVisible();
  expect(await page.evaluate(() => document.body.style.top)).toBe(`-${y}px`);
  await button(page, "操作を続ける").click();
  expect(await page.evaluate(() => document.body.style.position)).toBe("fixed");
  await button(page, "中止").click();
  await button(page, "中止して閉じる").click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await scrollY(page)).toBe(y);
  await expectNoBodyLock(page);
});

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
      fake.height = Number(h);
      fake.offsetTop = Number(top);
      fake.dispatchEvent(new Event(String(kind)));
    },
    [height, offsetTop, type],
  );
}

test.describe("キーボード（visualViewport の差し替え）", () => {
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

  test("入力に焦点があり見える高さが縮むと、高さの上限と下端をキーボードの上に合わせる", async ({
    page,
  }) => {
    await openHarness(page);
    await openSheet(page, "入力のあるシート", "input");
    const dialog = sheet(page);
    await page.getByLabel("名前").focus();
    await viewport(page, 400, 0, "resize");
    await expect(dialog).toHaveAttribute("data-keyboard", "open");
    let box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(400);
    expect(box?.height ?? 0).toBeLessThanOrEqual(400);
    await expect(page.getByLabel("名前")).toBeInViewport();
    const submit = await page.getByTestId("input-submit").boundingBox();
    expect((submit?.y ?? 0) + (submit?.height ?? 0)).toBeLessThanOrEqual(400);
    // 見える領域が下へずれた（offsetTop）ときも、その下端に合わせる。
    await viewport(page, 400, 120, "scroll");
    box = await dialog.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(520);
    // キーボードを閉じたら元の上限に戻る。
    await viewport(page, 844, 0, "resize");
    await expect(dialog).not.toHaveAttribute("data-keyboard", "open");
    box = await dialog.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(844);
    expect(await dialog.evaluate((element) => element.getAttribute("style"))).toBeNull();
  });

  test.describe("中央の窓（F3）", () => {
    test.use({ viewport: { width: 844, height: 600 }, isMobile: false, hasTouch: true });

    test("中央の窓でも、焦点のある入力と下のボタンが見える領域に収まる", async ({ page }) => {
      await openHarness(page);
      await openSheet(page, "入力のあるシート", "input");
      expect(await page.locator(".sheet-grabber").isVisible()).toBe(false);
      await page.getByLabel("名前").focus();
      await viewport(page, 250, 20, "resize");
      await expect(sheet(page)).toHaveAttribute("data-keyboard", "open");
      const box = await sheet(page).boundingBox();
      expect(box?.y ?? 0).toBeGreaterThanOrEqual(20 - 0.5);
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(270 + 0.5);
      const submit = await page.getByTestId("input-submit").boundingBox();
      expect((submit?.y ?? 0) + (submit?.height ?? 0)).toBeLessThanOrEqual(270 + 0.5);
      const input = await page.getByLabel("名前").boundingBox();
      expect(input?.y ?? 0).toBeGreaterThanOrEqual(20 - 0.5);
      expect((input?.y ?? 0) + (input?.height ?? 0)).toBeLessThanOrEqual(270 + 0.5);
      // キーボードを閉じたら、元の中央の窓へ戻る。
      await viewport(page, 600, 0, "resize");
      await expect(sheet(page)).not.toHaveAttribute("data-keyboard", "open");
      const back = await sheet(page).boundingBox();
      expect(Math.abs((back?.y ?? 0) + (back?.height ?? 0) / 2 - 300)).toBeLessThan(1.5);
    });
  });

  test("入力に焦点が無ければ、見える高さが縮んでも変えない（開いた直後にキーボードを出さない）", async ({
    page,
  }) => {
    await openHarness(page);
    await openSheet(page, "入力のあるシート", "input");
    await expect(page.locator("dialog.sheet h2")).toBeFocused();
    await viewport(page, 400, 0, "resize");
    await expect(sheet(page)).not.toHaveAttribute("data-keyboard", "open");
    await page.getByLabel("メモ").focus();
    await expect(sheet(page)).toHaveAttribute("data-keyboard", "open");
    await page.locator("dialog.sheet h2").focus();
    await expect(sheet(page)).not.toHaveAttribute("data-keyboard", "open");
  });
});
