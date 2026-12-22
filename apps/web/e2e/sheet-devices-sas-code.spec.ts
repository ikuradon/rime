/* oxlint-disable eslint/max-lines-per-function -- user operations and their observations are kept together. */
import { expect, test, type Page } from "@playwright/test";
import { deriveSasSid } from "../src/lib/pairing/sas-code.ts";
import { openAdd, openBoxes, start } from "./devices-sas-support.ts";
import { devicesLog, iPhone, sasPoint } from "./real-entry.ts";

async function paste(page: Page, value: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate((text) => navigator.clipboard.writeText(text), value);
  await page.keyboard.press("Control+V");
}

test.describe("iPhone width", () => {
  test.use(iPhone);
  test("one numeric input handles typing, selection and paste without starting automatically", async ({
    page,
  }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.name));
    await start(page);
    const sheet = await openAdd(page);
    await openBoxes(sheet);
    const field = sheet.getByRole("textbox", { name: "照合コード（8 桁の数字）" });
    const form = sheet.getByRole("form", { name: "照合コード" });
    const submit = form.getByRole("button", { name: "絵文字で照合する" });
    await expect(form.getByRole("textbox")).toHaveCount(1);
    await expect(field).toHaveAccessibleDescription(
      "追加する端末の画面に出ている 8 桁の数字を入力してください。",
    );
    await expect(field).toHaveAttribute("inputmode", "numeric");
    await expect(field).toHaveAttribute("autocomplete", "one-time-code");
    await expect(field).toHaveAttribute("pattern", "[0-9]*");
    await expect(field).toHaveAttribute("autocorrect", "off");
    await expect(field).toHaveAttribute("spellcheck", "false");
    await expect(field).toHaveAttribute("enterkeyhint", "go");
    await expect(form.locator('[aria-hidden="true"] span')).toHaveCount(8);
    await form.screenshot({ path: info.outputPath("iphone-empty.png") });

    await field.pressSequentially("0123");
    const fourth = form.locator(".group").first().locator("span").last();
    const fifth = form.locator(".group").last().locator("span").first();
    await expect(fifth).toHaveClass(/\bactive\b/u);
    await field.press("ArrowLeft");
    await expect(fourth).toHaveClass(/\bcaret-before\b/u);
    await field.press("ArrowRight");
    await expect(fifth).toHaveClass(/\bcaret-center\b/u);
    await field.pressSequentially("456");
    await expect(submit).toBeDisabled();
    await field.pressSequentially("7");
    await expect(field).toHaveValue("01234567");
    await expect(form.getByText("8 桁を入力しました")).toHaveAttribute("aria-live", "polite");
    await field.pressSequentially("8");
    await expect(field).toHaveValue("01234567");
    await expect(submit).toBeEnabled();
    await expect(form.getByText("8 桁より多い数字が貼り付けられました。")).toHaveCount(0);
    await field.press("Backspace");
    await expect(field).toHaveValue("0123456");
    await expect(submit).toBeDisabled();
    await expect(form.getByText("8 桁を入力しました")).toHaveCount(0);
    await paste(page, "　０９８７−６５４３ ");
    await expect(field).toHaveValue("09876543");
    await expect(form.getByText("8 桁を入力しました")).toHaveAttribute("aria-live", "polite");
    expect(await field.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(8);
    await field.press("Shift+ArrowLeft");
    await paste(page, "⑦");
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(form.getByText("数字だけを入力してください。")).toHaveAttribute(
      "aria-live",
      "polite",
    );
    await expect(field).toHaveValue("09876543");
    await paste(page, "89");
    await expect(form.getByText("8 桁より多い数字が貼り付けられました。")).toBeVisible();
    await expect(submit).toBeDisabled();
    await field.press("Backspace");
    await expect(field).toHaveValue("0987654");
    await paste(page, "00000000");
    await expect(field).toHaveValue("00000000");
    await expect(field).toHaveAttribute("aria-invalid", "false");
    expect(await devicesLog(page)).toMatchObject({ sasCalls: 0 });
    await form.screenshot({ path: info.outputPath("iphone-filled.png") });
    await submit.click();
    await expect.poll(() => sasPoint(page)).toBe("P0");
    const sid = deriveSasSid("00000000") ?? "";
    expect(page.url()).not.toContain("00000000");
    expect(page.url()).not.toContain(sid);
    expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(sid);
    expect(errors).toEqual([]);
  });
});

// 実機の確認（2026-12-06、iPhone）: 途中の枠を押しても編集できなかった。枠を押すと、その位置にカレットが移る。
test.describe("tap a box to edit there", () => {
  test.use(iPhone);
  for (const scale of ["100%", "312%"]) {
    test(`a tap on a middle box puts the caret there and typing and deleting edit at that position (text ${scale})`, async ({
      page,
    }, info) => {
      await start(page);
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, scale);
      const sheet = await openAdd(page);
      await openBoxes(sheet);
      const field = sheet.getByRole("textbox", { name: "照合コード（8 桁の数字）" });
      const form = sheet.getByRole("form", { name: "照合コード" });
      await field.fill("0123456");
      await field.blur();
      const caret = (): Promise<[number | null, number | null]> =>
        field.evaluate((element: HTMLInputElement) => [
          element.selectionStart,
          element.selectionEnd,
        ]);
      const boxes = form.locator(".cells span");
      await boxes.nth(0).scrollIntoViewIfNeeded();
      // 3 つ目の枠（右半分）を押す: カレットは 3 つ目の後ろ（位置 3）。
      const third = await boxes.nth(2).boundingBox();
      if (!third) throw new Error("box 2 must have a layout box");
      await page.touchscreen.tap(third.x + third.width * 0.8, third.y + third.height / 2);
      await expect(field).toBeFocused();
      await expect.poll(caret).toEqual([3, 3]);
      await expect(boxes.nth(3)).toHaveClass(/\bactive\b/u);
      await form.screenshot({ path: info.outputPath(`tap-middle-${scale.replace("%", "")}.png`) });
      await field.pressSequentially("9");
      await expect(field).toHaveValue("01293456");
      // 5 つ目の枠（左半分）を押す: カレットは 5 つ目の前（位置 4）。消すと 4 つ目の数字が消える。
      const fifth = await boxes.nth(4).boundingBox();
      if (!fifth) throw new Error("box 4 must have a layout box");
      await page.touchscreen.tap(fifth.x + fifth.width * 0.2, fifth.y + fifth.height / 2);
      await expect.poll(caret).toEqual([4, 4]);
      await field.press("Backspace");
      await expect(field).toHaveValue("0123456");
      // 最後の枠の外（数字のない枠）を押しても、入力済みの数字の後ろで止まる。
      const last = await boxes.nth(7).boundingBox();
      if (!last) throw new Error("box 7 must have a layout box");
      await page.touchscreen.tap(last.x + last.width / 2, last.y + last.height / 2);
      await expect.poll(caret).toEqual([7, 7]);
      // 1 つ目の枠の左半分は先頭。
      const first = await boxes.nth(0).boundingBox();
      if (!first) throw new Error("box 0 must have a layout box");
      await page.touchscreen.tap(first.x + first.width * 0.2, first.y + first.height / 2);
      await expect.poll(caret).toEqual([0, 0]);
    });
  }
});

for (const width of [390, 320]) {
  const height = width === 320 ? 568 : 844;
  test.describe(`code layout at ${width}px`, () => {
    test.use({ ...iPhone, viewport: { width, height } });

    // Apple's largest Dynamic Type Body size (AX5) is 53pt at a 17pt default.
    for (const scale of ["100%", "200%", "312%"]) {
      test(`fits all eight bold digits on one row at ${scale} root text size`, async ({ page }) => {
        await start(page);
        await page.evaluate((size) => {
          document.documentElement.style.fontSize = size;
        }, scale);
        const sheet = await openAdd(page);
        await openBoxes(sheet);
        const field = sheet.getByRole("textbox", { name: "照合コード（8 桁の数字）" });
        await field.fill("01234567");
        await field.blur();

        const groups = sheet.locator(".cells .group");
        await expect(groups).toHaveCount(2);
        await groups.first().evaluate((group) => {
          group.scrollIntoView({ block: "center" });
        });
        const first = await groups.first().boundingBox();
        const second = await groups.last().boundingBox();
        const body = await sheet.locator(".sheet-body").boundingBox();
        if (!first || !second || !body) throw new Error("The code groups must have layout boxes");
        expect(first.y).toBeCloseTo(second.y, 0);
        expect(first.x).toBeGreaterThanOrEqual(Math.max(0, body.x));
        expect(first.x + first.width).toBeLessThan(second.x);
        expect(second.x + second.width).toBeLessThanOrEqual(Math.min(width, body.x + body.width));
        for (const group of [first, second]) {
          // Allow CSS pixel rounding at the scroll container's clip edge.
          expect(group.y).toBeGreaterThanOrEqual(Math.max(0, body.y) - 1);
          expect(group.y + group.height).toBeLessThanOrEqual(
            Math.min(height, body.y + body.height) + 1,
          );
        }

        const digits = groups.locator("span");
        await expect(digits).toHaveText(["0", "1", "2", "3", "4", "5", "6", "7"]);
        const layout = await digits.evaluateAll((slots) => {
          const context = document.createElement("canvas").getContext("2d");
          if (!context) throw new Error("A canvas context is required to measure digit ink");
          return slots.map((slot) => {
            const range = document.createRange();
            range.selectNodeContents(slot);
            const text = range.getBoundingClientRect();
            const cell = slot.getBoundingClientRect();
            const style = getComputedStyle(slot);
            // A Range's height includes font ascent and descent beyond the digit's ink.
            context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const ink = context.measureText(slot.textContent ?? "");
            return {
              fontSize: Number(style.fontSize.replace("px", "")),
              fontWeight: style.fontWeight,
              fitsHorizontally:
                text.width > 0 && text.left >= cell.left && text.right <= cell.right,
              inkHeight: ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent,
              cellHeight: cell.height,
            };
          });
        });
        for (const digit of layout) {
          expect(digit.fitsHorizontally).toBe(true);
          expect(digit.inkHeight).toBeGreaterThan(0);
          expect(digit.inkHeight).toBeLessThanOrEqual(digit.cellHeight);
          expect(digit.fontWeight).toBe("700");
          expect(digit.fontSize).toBeGreaterThanOrEqual(scale === "100%" ? 30 : 28);
        }
      });
    }
  });
}

test("the default field takes both forms by typing and paste", async ({ page }, info) => {
  await start(page);
  const sheet = await openAdd(page);
  const form = sheet.getByRole("form", { name: "照合コード" });
  const field = form.locator("input");
  const submit = form.getByRole("button", { name: "絵文字で照合する" });
  await form.screenshot({ path: info.outputPath("desktop-empty.png") });
  await field.focus();
  await expect(field).toHaveAttribute("inputmode", "text");
  await paste(page, "0".repeat(32));
  await expect(field).toHaveValue("");
  await expect(submit).toBeDisabled();
  await field.pressSequentially("AB".repeat(16));
  await expect(field).toHaveValue("ab".repeat(16));
  await expect(submit).toBeEnabled();
  await paste(page, "01234567");
  await expect(field).toHaveAttribute("inputmode", "text");
  await expect(field).toHaveValue("01234567");
  await expect(submit).toBeEnabled();
  await openBoxes(sheet);
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("inputmode", "numeric");
  await paste(page, "１".repeat(32));
  await expect(field).toHaveAttribute("inputmode", "text");
  await expect(field).toHaveValue("1".repeat(32));
  await expect(form.getByText("8 桁を入力しました")).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 0 });
  await submit.click();
  await expect.poll(() => sasPoint(page)).toBe("P0");
});
