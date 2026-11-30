/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 通知の診断の検証のビルド（`VITE_RIME_NOTIFICATION_PROBE=1`、docs/ui-sheets.md 3.5・6.3 の UI-S2 のゲート）:
// - 試験の通知の操作が出る（ページと、通知の設定からのシート）。
// - `/diagnostics?tap=1&variant=…&probe=…` と `/#probe=` の着地で、記録が一回だけで、`variant`・`probe` が消えて
//   `/diagnostics` に残る。
// - シートの形では、これらの問い合わせを読まない・消さない。
import { expect, test, type Page } from "@playwright/test";
import { diagnosticsCommon } from "./diagnostics-common.ts";
import { PROBE_ID, dialog, iPhone, records, useHarnessApp } from "./real-entry.ts";

diagnosticsCommon("検証");

test.use(iPhone);

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

async function refreshedRecords(page: Page): Promise<string> {
  await page.getByRole("button", { name: "更新", exact: true }).click();
  return records(page);
}

test("ページ: 試験の通知の操作が出て、着地の印を出す", async ({ page }) => {
  await useHarnessApp(page, { phase: "none" });
  await page.goto("/diagnostics?tap=1");
  await expect(page.getByRole("button", { name: "試験通知を出す" })).toBeVisible();
  await expect(page.getByText("試験通知から開きました。")).toBeVisible();
});

for (const variant of ["v6", "v7"] as const) {
  test(`/diagnostics?tap=1&variant=${variant}&probe=… の着地は一回だけ記録し、variant と probe を消す`, async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "none" });
    await page.goto(`/diagnostics?tap=1&variant=${variant}&probe=${PROBE_ID}`);
    await expect(page).toHaveURL(/\/diagnostics\?tap=1$/u);
    const line = new RegExp(`${PROBE_ID} probe-landed variant=${variant.toUpperCase()}`, "gu");
    await expect.poll(async () => count(await refreshedRecords(page), line)).toBe(1);
    await page.reload();
    await expect(page).toHaveURL(/\/diagnostics\?tap=1$/u);
    await page.waitForTimeout(500);
    expect(count(await refreshedRecords(page), line)).toBe(1);
  });
}

test("/#probe= の着地は /diagnostics?tap=1 へ移り、一回だけ記録する", async ({ page }) => {
  await useHarnessApp(page, { phase: "none" });
  await page.goto(`/#probe=${PROBE_ID}`);
  await expect(page).toHaveURL(/\/diagnostics\?tap=1$/u);
  const line = new RegExp(`${PROBE_ID} probe-landed variant=V6A landing=load`, "gu");
  await expect.poll(async () => count(await refreshedRecords(page), line)).toBe(1);
  await page.reload();
  await page.waitForTimeout(500);
  expect(count(await refreshedRecords(page), /probe-landed/gu)).toBe(1);
});

test("通知の設定からのシート: 試験の通知の操作は畳んで出し、着地の問い合わせは読まない・消さない", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready" });
  await page.goto(`/settings/notifications?sheet=diagnostics&tap=1&variant=v6&probe=${PROBE_ID}`);
  const sheet = dialog(page, "通知の診断");
  await expect(sheet).toBeVisible();
  const fold = sheet.locator("details").filter({ hasText: "試験の通知（検証ビルドだけ）" });
  await expect(fold).not.toHaveAttribute("open");
  await fold.locator("summary").click();
  await expect(sheet.getByRole("button", { name: "試験通知を出す" })).toBeVisible();
  await expect(sheet.getByText("試験通知から開きました。")).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(new URL(page.url()).search).toBe(`?sheet=diagnostics&tap=1&variant=v6&probe=${PROBE_ID}`);
  expect(await records(page)).not.toContain("probe-landed");
});
