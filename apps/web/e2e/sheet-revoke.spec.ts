/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 表示中の失効（差し戻し 1 の F1）。見るだけのシート（復旧キット・通知の診断）を開いている間に、端末の一覧の
// 更新で失効が確定したら、シートは制御を通して閉じ、`sheet=` を外す（docs/ui-sheets.md 3.3。アカウントが使えない
// ときは開けない）。履歴は余らない（6.2 の 3: 次の戻るで前のページ）。登録済みのキットがあるのに「まだありません」
// と言わない（L73）。通知の設定では、診断のページへのリンクが使える（3.5）。
import { expect, test, type Page } from "@playwright/test";
import {
  dialog,
  expectNoBodyLock,
  harnessCall,
  iPhone,
  settled,
  useHarnessApp,
} from "./real-entry.ts";

test.use(iPhone);

interface Case {
  name: string;
  path: string;
  sheet: string;
  open: (page: Page) => Promise<void>;
  kits: number;
}

const cases: Case[] = [
  {
    name: "ホームの復旧キット（URL から開く・キット 1 件）",
    path: "/",
    sheet: "復旧キット",
    kits: 1,
    open: async (page) => {
      await page.goto("/?sheet=kit");
    },
  },
  {
    name: "ホームの復旧キット（ボタンから開く・キットなし）",
    path: "/",
    sheet: "復旧キット",
    kits: 0,
    open: async (page) => {
      await page.goto("/");
      await page.getByRole("button", { name: "復旧キットを作る", exact: true }).click();
    },
  },
  {
    name: "端末の復旧キット（行から開く・キット 1 件）",
    path: "/devices",
    sheet: "復旧キット",
    kits: 1,
    open: async (page) => {
      await page.goto("/devices");
      await page.getByRole("button", { name: /^復旧キット/u }).click();
    },
  },
  {
    name: "通知の設定の診断（行から開く）",
    path: "/settings/notifications",
    sheet: "通知の診断",
    kits: 1,
    open: async (page) => {
      await page.goto("/settings/notifications");
      await page.getByRole("button", { name: /^通知の診断/u }).click();
    },
  },
];

for (const entry of cases) {
  test(`${entry.name}: 表示中に失効すると、シートを閉じて sheet= を外し、履歴を余らせない`, async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", kits: entry.kits });
    await page.goto("/settings");
    await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
    await entry.open(page);
    await expect(dialog(page, entry.sheet)).toBeVisible();
    await settled(page);
    if (entry.kits > 0 && entry.sheet === "復旧キット")
      await expect(page.getByText(`登録している復旧キット: ${entry.kits} 件`)).toBeVisible();

    await harnessCall(page, "revoke");
    await expect(dialog(page, entry.sheet)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${entry.path === "/" ? "" : entry.path}/?$`, "u"));
    expect(new URL(page.url()).search).toBe("");
    await expectNoBodyLock(page);
    // 登録済みのキットがあるのに「まだありません」と言わない。
    if (entry.kits > 0) await expect(page.getByText("まだありません")).toHaveCount(0);
    if (entry.path === "/settings/notifications")
      await expect(page.getByRole("link", { name: "通知の診断" })).toHaveAttribute(
        "href",
        "/diagnostics",
      );
    if (entry.path === "/")
      await expect(page.getByText(/この端末は失効されています。/u)).toBeVisible();

    // 履歴は余らない: 次の戻るで、開く前のページ（設定）へ。
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  });
}
