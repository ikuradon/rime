/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 通知の診断（docs/ui-sheets.md 3.5・6.3 の UI-S2 のゲート）。既定のビルド（試験の通知なし）の側:
// - 通知の設定から、シート（`/settings/notifications?sheet=diagnostics`）で開ける。
// - `/diagnostics` の直リンクはページで開き、アカウントが `ready` でない（起動中・未登録・起動の失敗）ときも、
//   SW と診断の記録を読める。
// - 試験の通知の操作（NotificationProbe）と、その記録・問い合わせの消費が無い。`#probe=` を着地として扱わない。
import { expect, test } from "@playwright/test";
import { diagnosticsCommon } from "./diagnostics-common.ts";
import {
  PROBE_ID,
  dialog,
  expectNoBodyLock,
  finishBoot,
  iPhone,
  pc,
  records,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";

const settingsSheet = /\/settings\/notifications\?sheet=diagnostics$/u;

diagnosticsCommon("既定");

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`通知の設定からのシート（${label}）`, () => {
    test.use(device);

    test("行を押すとシートで開き、記録は畳んである。「×」で閉じると行へ焦点が戻る", async ({
      page,
    }) => {
      await useHarnessApp(page, { phase: "ready" });
      await page.goto("/settings/notifications");
      const row = page.getByRole("button", { name: /^通知の診断/u });
      const before = await page.evaluate(() => history.length);
      await row.click();
      const sheet = dialog(page, "通知の診断");
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(settingsSheet);
      await expect(page.locator("dialog.sheet h2")).toBeFocused();
      await settled(page);
      expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
      // 記録（SW の登録の行を含む）は畳んである。開くと読める。
      const fold = sheet.locator("details").filter({ hasText: /^記録/u });
      await expect(fold).toBeVisible();
      await expect(fold).not.toHaveAttribute("open");
      expect(await records(page)).toMatch(/registrations \d+/u);
      await fold.locator("summary").click();
      await expect(sheet.locator("pre")).toBeVisible();
      // 既定のビルドには、試験の通知の操作が無い。
      await expect(sheet.getByText(/試験の通知/u)).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: "試験通知を出す" })).toHaveCount(0);

      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page).toHaveURL(/\/settings\/notifications$/u);
      await expect(row).toBeFocused();
      await expectNoBodyLock(page);
    });
  });
}

test.describe("通知の診断（iPhone の幅）", () => {
  test.use(iPhone);

  test("再読み込みでシートを開き直す。戻るで閉じ、ページは残る", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready" });
    await page.goto("/settings/notifications");
    await page.getByRole("button", { name: /^通知の診断/u }).click();
    await expect(page).toHaveURL(settingsSheet);
    await page.reload();
    await expect(dialog(page, "通知の診断")).toBeVisible();
    await expect(page).toHaveURL(settingsSheet);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings\/notifications$/u);
    await expect(dialog(page, "通知の診断")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "通知" })).toBeVisible();
  });

  test("起動中は sheet= を消さずに待ち、ready で開く", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", hold: true });
    await page.goto("/settings/notifications?sheet=diagnostics");
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(settingsSheet);
    await expect(dialog(page, "通知の診断")).toHaveCount(0);
    await finishBoot(page);
    await expect(dialog(page, "通知の診断")).toBeVisible();
  });

  for (const phase of ["none", "failed"] as const) {
    test(`アカウントが ${phase} のとき、設定のシートは開かず、診断はページへのリンク`, async ({
      page,
    }) => {
      await useHarnessApp(page, { phase, bootMs: 300 });
      await page.goto("/settings/notifications?sheet=diagnostics");
      await expect(page.getByText("この画面は開けませんでした。")).toBeVisible();
      await expect(page).toHaveURL(/\/settings\/notifications$/u);
      await expect(dialog(page, "通知の診断")).toHaveCount(0);
      await page.getByRole("link", { name: "通知の診断" }).click();
      await expect(page).toHaveURL(/\/diagnostics$/u);
      await expect(page.getByRole("heading", { level: 1, name: "通知の診断" })).toBeVisible();
      expect(await records(page)).toMatch(/registrations \d+/u);
    });
  }

  for (const config of [
    { phase: "ready" },
    { phase: "none" },
    { phase: "failed" },
    { phase: "ready", hold: true },
  ] as const) {
    const name = "hold" in config ? "起動中" : config.phase;
    test(`/diagnostics の直リンクはページで開き、${name} でも SW と記録を読める`, async ({
      page,
    }) => {
      await useHarnessApp(page, config);
      await page.goto("/diagnostics");
      await expect(page.getByRole("heading", { level: 1, name: "通知の診断" })).toBeVisible();
      await expect(page.locator("dialog")).toHaveCount(0);
      expect(await records(page)).toMatch(/controller .*\nregistrations \d+/u);
      await expect(page.getByRole("button", { name: "更新", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "試験通知を出す" })).toHaveCount(0);
      await expect(page).toHaveURL(/\/diagnostics$/u);
    });
  }

  test("既定のビルド: /diagnostics の試験の通知の問い合わせを読まない・消さない・記録しない", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "none" });
    const landing = `/diagnostics?tap=1&variant=v6&probe=${PROBE_ID}`;
    await page.goto(landing);
    await expect(page.getByRole("heading", { level: 1, name: "通知の診断" })).toBeVisible();
    await page.waitForTimeout(800);
    expect(new URL(page.url()).search).toBe(`?tap=1&variant=v6&probe=${PROBE_ID}`);
    await expect(page.getByText("試験通知から開きました。")).toHaveCount(0);
    await page.getByRole("button", { name: "更新", exact: true }).click();
    expect(await records(page)).not.toContain("probe");
  });

  test("既定のビルド: /#probe= を着地として扱わない", async ({ page }) => {
    await useHarnessApp(page, { phase: "none" });
    await page.goto(`/#probe=${PROBE_ID}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForTimeout(800);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(new URL(page.url()).hash).toBe(`#probe=${PROBE_ID}`);
    await page.goto("/diagnostics");
    expect(await records(page)).not.toContain("probe");
  });

  test("既定のビルド: シートの形でも、問い合わせを読まない・消さない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready" });
    await page.goto(`/settings/notifications?sheet=diagnostics&tap=1&variant=v6&probe=${PROBE_ID}`);
    await expect(dialog(page, "通知の診断")).toBeVisible();
    await page.waitForTimeout(800);
    expect(new URL(page.url()).search).toBe(
      `?sheet=diagnostics&tap=1&variant=v6&probe=${PROBE_ID}`,
    );
    expect(await records(page)).not.toContain("probe");
  });
});
