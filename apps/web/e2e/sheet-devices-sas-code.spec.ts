/* oxlint-disable eslint/max-lines-per-function -- user operations and their observations are kept together. */
import { expect, test, type Page } from "@playwright/test";
import { deriveSasSid } from "../src/lib/pairing/sas-code.ts";
import { openAdd, start } from "./devices-sas-support.ts";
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

test("desktop legacy mode accepts typing and paste in both directions", async ({ page }, info) => {
  await start(page);
  const sheet = await openAdd(page);
  const form = sheet.getByRole("form", { name: "照合コード" });
  const field = form.locator("input");
  const submit = form.getByRole("button", { name: "絵文字で照合する" });
  await form.screenshot({ path: info.outputPath("desktop-empty.png") });
  await form.getByRole("button", { name: "32 桁の英数字のコードを入力する（古い形）" }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("inputmode", "text");
  await paste(page, "0".repeat(32));
  await expect(field).toHaveValue("");
  await expect(submit).toBeDisabled();
  await field.pressSequentially("AB".repeat(16));
  await expect(field).toHaveValue("ab".repeat(16));
  await expect(submit).toBeEnabled();
  await paste(page, "01234567");
  await expect(field).toHaveAttribute("inputmode", "numeric");
  await expect(field).toHaveValue("01234567");
  await expect(form.getByText("8 桁を入力しました")).toHaveCount(1);
  await paste(page, "１".repeat(32));
  await expect(field).toHaveAttribute("inputmode", "text");
  await expect(field).toHaveValue("1".repeat(32));
  await expect(form.getByText("8 桁を入力しました")).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 0 });
  await submit.click();
  await expect.poll(() => sasPoint(page)).toBe("P0");
});
