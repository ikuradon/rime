// 形の切り替え（2.1）: 幅 40rem 以上かつ高さ 30rem 以上で中央の窓、それ以外はボトムシート。
import { expect, test, type Page } from "@playwright/test";
import { openHarness, openSheet, sheet } from "./support.ts";

async function shape(page: Page): Promise<"bottom" | "center"> {
  const viewport = page.viewportSize();
  const box = await sheet(page).boundingBox();
  const grabber = await page.locator(".sheet-grabber").isVisible();
  if (viewport === null || box === null) throw new Error("no layout");
  const touchesBottom = Math.abs(box.y + box.height - viewport.height) < 1.5;
  const fullWidth = Math.abs(box.width - viewport.width) < 1.5;
  if (touchesBottom && fullWidth && grabber) return "bottom";
  expect(grabber).toBe(false);
  expect(box.width).toBeLessThanOrEqual(640);
  // 中央に置く。
  expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(1.5);
  expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(1.5);
  return "center";
}

const cases = [
  { name: "iPhone の縦", viewport: { width: 390, height: 844 }, mobile: true, want: "bottom" },
  { name: "iPhone の横", viewport: { width: 844, height: 390 }, mobile: true, want: "bottom" },
  { name: "PC", viewport: { width: 1280, height: 800 }, mobile: false, want: "center" },
  { name: "幅 40rem の手前", viewport: { width: 639, height: 800 }, mobile: false, want: "bottom" },
  { name: "幅 40rem", viewport: { width: 640, height: 800 }, mobile: false, want: "center" },
  {
    name: "高さ 30rem の手前",
    viewport: { width: 1280, height: 479 },
    mobile: false,
    want: "bottom",
  },
  { name: "高さ 30rem", viewport: { width: 1280, height: 480 }, mobile: false, want: "center" },
] as const;

for (const { name, viewport, mobile, want } of cases) {
  test.describe(name, () => {
    test.use({ viewport, isMobile: mobile, hasTouch: mobile });

    test(`${want === "bottom" ? "ボトムシート" : "中央の窓"}になる`, async ({ page }) => {
      await openHarness(page);
      await openSheet(page, "ふだんのシート", "plain");
      expect(await shape(page)).toBe(want);
    });
  });
}

test.describe("横向きは全高", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("高さ 30rem 未満のボトムシートは、上の余白を残して全高になる", async ({ page }) => {
    await openHarness(page);
    await openSheet(page, "ふだんのシート", "plain");
    const box = await sheet(page).boundingBox();
    expect(box?.height).toBeGreaterThan(390 - 20);
    expect(box?.y).toBeGreaterThan(0);
  });
});

test.describe("長い本文", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("見出しと下のボタンは固定し、間の本文だけがスクロールする", async ({ page }) => {
    await openHarness(page);
    await openSheet(page, "長い本文のシート", "long");
    const body = page.locator(".sheet-body");
    const overflow = await body.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        overflowY: style.overflowY,
        overscroll: style.overscrollBehaviorY,
        scrollable: element.scrollHeight > element.clientHeight,
      };
    });
    expect(overflow).toEqual({ overflowY: "auto", overscroll: "contain", scrollable: true });
    const heading = await page.locator("dialog.sheet h2").boundingBox();
    const footer = await page.locator(".sheet-foot").boundingBox();
    await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await page.locator("dialog.sheet h2").boundingBox()).toEqual(heading);
    expect(await page.locator(".sheet-foot").boundingBox()).toEqual(footer);
    await expect(page.getByRole("button", { name: "閉じる", exact: true }).last()).toBeInViewport();
  });
});

test.describe("動きを減らす", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("prefers-reduced-motion: reduce では動かさない", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openHarness(page);
    await openSheet(page, "ふだんのシート", "plain");
    expect(await sheet(page).evaluate((element) => getComputedStyle(element).animationName)).toBe(
      "none",
    );
  });

  test("ふだんは下から出す", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openHarness(page);
    await openSheet(page, "ふだんのシート", "plain");
    expect(
      await sheet(page).evaluate((element) => getComputedStyle(element).animationName),
    ).not.toBe("none");
  });
});
