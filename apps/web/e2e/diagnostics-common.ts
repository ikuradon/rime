/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 通知の診断の、両方のビルド（既定と検証）に共通のゲート（docs/ui-sheets.md 6.3 の UI-S2、差し戻し 1 の F2）。
// 既定のビルドは sheet-diagnostics.spec.ts、検証のビルドは probe-build.spec.ts から呼ぶ。
// - 通知の設定の行を押すと、シートで開ける。
// - `/diagnostics` の直リンクはページで開き、アカウントが `ready` でない（起動中・未登録・起動の失敗）ときも、
//   SW の情報と、保存した診断の記録を読める。
import { expect, test } from "@playwright/test";
import {
  dialog,
  harnessCall,
  iPhone,
  records,
  settled,
  useHarnessApp,
  type HarnessApp,
} from "./real-entry.ts";

export function diagnosticsCommon(build: "既定" | "検証"): void {
  test.describe(`通知の診断の共通のゲート（${build}のビルド）`, () => {
    test.use(iPhone);

    test("通知の設定の行を押すと、診断がシートで開く", async ({ page }) => {
      await useHarnessApp(page, { phase: "ready" });
      await page.goto("/settings/notifications");
      await page.getByRole("button", { name: /^通知の診断/u }).click();
      await expect(dialog(page, "通知の診断")).toBeVisible();
      await expect(page).toHaveURL(/\/settings\/notifications\?sheet=diagnostics$/u);
      await settled(page);
      expect(await records(page)).toMatch(/registrations \d+/u);
    });

    const configs: [string, HarnessApp][] = [
      ["ready", { phase: "ready" }],
      ["起動中", { phase: "ready", hold: true }],
      ["未登録", { phase: "none" }],
      ["起動の失敗", { phase: "failed" }],
    ];
    for (const [name, config] of configs) {
      test(`/diagnostics の直リンク（${name}）: ページで開き、SW の情報と保存した記録を読める`, async ({
        page,
      }) => {
        await useHarnessApp(page, config);
        await page.goto("/diagnostics");
        await expect(page.getByRole("heading", { level: 1, name: "通知の診断" })).toBeVisible();
        await expect(page.locator("dialog")).toHaveCount(0);
        await harnessCall(page, "recordDiagnostic");
        await page.getByRole("button", { name: "更新", exact: true }).click();
        await expect
          .poll(() => records(page))
          .toMatch(/controller .*\nregistrations \d+[\s\S]*approval-landed job=d{64}/u);
        await expect(page).toHaveURL(/\/diagnostics$/u);
      });
    }
  });
}
