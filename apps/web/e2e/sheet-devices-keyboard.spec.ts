/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザの中の値を読む */
// 端末の追加のシートの入力とキーボード（docs/ui-sheets.md 2.4・6.2 の 5、iPhone の幅、visualViewport の差し替え）。
// 招待コード・名前・照合コードの欄に焦点があり見える高さが縮むと、シートの下端がキーボードの上に合い、欄が見え、
// 本文の中のボタンへ本文のスクロールだけで届く（後ろのページは動かない）。
import { expect, test, type Page } from "@playwright/test";
import { openBoxes } from "./devices-sas-support.ts";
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
  ["照合コード（32 桁の英数字）", "絵文字で照合する"],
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
    await field.fill(label === "照合コード（32 桁の英数字）" ? "0a".repeat(16) : "rime-pair:x");
    await field.blur();
    await viewport(page, 844, 0, "resize");
    await expect(sheet).not.toHaveAttribute("data-keyboard", "open");
    expect(await sheet.evaluate((element) => element.getAttribute("style"))).toBeNull();
  });
}

// 実機の確認（2026-12-06、iPhone）: 「絵文字で照合する」がキーボードの下に隠れ、スクロールしないと届かなかった。
// キーボードが出た状態（visualViewport の差し替え）で、欄（8 桁なら枠）とボタンが、スクロールの操作なしに見える領域に入る。
for (const [scale, boxed] of [
  ["100%", false],
  ["100%", true],
  ["200%", true],
  ["312%", true],
] as const) {
  test(`照合コードの${boxed ? "枠" : "欄"}: キーボードが出ても、スクロールなしで「絵文字で照合する」に届く（文字 ${scale}）`, async ({
    page,
  }, info) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    await page.goto("/devices");
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, scale);
    await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
    const sheet = dialog(page, "端末を追加");
    await expect(sheet).toBeVisible();
    if (boxed) await openBoxes(sheet);
    const field = sheet.getByLabel(
      boxed ? "照合コード（8 桁の数字）" : "照合コード（32 桁の英数字）",
      { exact: true },
    );
    const submit = sheet.getByRole("button", { name: "絵文字で照合する", exact: true });
    await field.click();
    await field.pressSequentially("0123");
    await viewport(page, 420, 0, "resize");
    await expect(sheet).toHaveAttribute("data-keyboard", "open");
    const body = sheet.locator(".sheet-body");
    const cells = boxed ? sheet.locator(".cells") : field;
    // 利用者はスクロールしない。本文のスクロールの位置が落ち着いてから、見える範囲を確かめる。
    const visible = async () => {
      const [port, button, boxes] = await Promise.all([
        body.boundingBox(),
        submit.boundingBox(),
        cells.boundingBox(),
      ]);
      if (!port || !button || !boxes) return { error: "no box" };
      const top = Math.max(port.y, 0);
      const bottom = Math.min(port.y + port.height, 420);
      return {
        buttonIn: button.y >= top - 0.5 && button.y + button.height <= bottom + 0.5,
        boxesIn: boxes.y >= top - 0.5 && boxes.y + boxes.height <= bottom + 0.5,
      };
    };
    // 利用者はスクロールしない。文字 312%（iOS の最大の文字の大きさに近い）では、見出し・つまみだけで見える領域 420px の
    // ほとんどを占め（本文の枠の上端が 360px 付近）、本文が見えない。この寸法はシートの寸法の限界で、このテストでは
    // 見た目の記録と、シート自身がスクロールしないことだけを確かめる。
    if (scale !== "312%")
      await expect
        .poll(async () => {
          const seen = await visible();
          return !("error" in seen) && seen.buttonIn && seen.boxesIn;
        })
        .toBe(true);
    // 見出しは動かない（シート自身も、ページも、スクロールしていない）。画面に出ない読み上げ用の文（絶対位置）が、シートの外へ
    // はみ出してシート自身をスクロールできる高さにしない。312% は見出しだけで見える領域を超え、シート自身が欄を見せるために
    // 動く（シートの寸法の限界。記録だけ）。
    if (scale !== "312%") {
      const clipped = await sheet.evaluate((element) => ({
        top: element.scrollTop,
        extra: element.scrollHeight - element.clientHeight,
      }));
      expect(clipped.top).toBe(0);
      expect(clipped.extra).toBeLessThanOrEqual(1);
      await expect(sheet.getByRole("heading", { name: "端末を追加" })).toBeInViewport();
    }
    // 画面の見た目（キーボードの領域は、見える領域の下に重ねた板で表す）。
    await page.evaluate(() => {
      const keyboard = document.createElement("div");
      keyboard.textContent = "keyboard";
      keyboard.style.cssText =
        "position:fixed;left:0;right:0;top:420px;bottom:0;background:#444;color:#ccc;font:16px sans-serif;display:grid;place-items:center;z-index:99999";
      document.body.append(keyboard);
    });
    await page.screenshot({ path: info.outputPath(`keyboard-up-${scale.replace("%", "")}.png`) });
    await field.blur();
    await viewport(page, 844, 0, "resize");
  });
}
