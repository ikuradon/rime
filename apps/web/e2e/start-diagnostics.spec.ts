// t580（docs/ui-sheets.md 3.5）: 起動に失敗した・終わらない画面から、押すだけで通知の診断（この端末の記録）へ
// 行ける。ホーム画面のアプリにはアドレスバーが無い。
import { expect, test, type Page } from "@playwright/test";
import { confirmQuery } from "./support.ts";
import {
  harnessCall,
  markDocument,
  records,
  sameDocument,
  useHarnessApp,
  type HarnessApp,
} from "./real-entry.ts";

test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });

const RECORD = /approval-landed job=d{64}/u;
const link = (page: Page) => page.getByRole("link", { name: "通知の診断" });

/** ホームを開き、記録を一つ残して、大きな文字でも収まるリンクを押す。 */
async function pressFromHome(page: Page): Promise<void> {
  await harnessCall(page, "recordDiagnostic");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await expect(link(page)).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await markDocument(page);
  await link(page).tap();
  await expect(page).toHaveURL(/\/diagnostics$/u);
  await expect.poll(() => records(page)).toMatch(RECORD);
}

test("起動に失敗したホームから、記録を開ける。つながらなくても、読んである画面なら開ける", async ({
  page,
  context,
}) => {
  await useHarnessApp(page, { phase: "failed" });
  await page.goto("/");
  await pressFromHome(page);
  await context.setOffline(true);
  await page.getByRole("link", { name: "Rime" }).tap();
  await expect(page).toHaveURL(/:\d+\/$/u);
  await link(page).tap();
  await expect.poll(() => records(page)).toMatch(RECORD);
  // つながらないまま文書を読み込み直すと、Rime の画面ごと失う。
  expect(await sameDocument(page)).toBe(true);
});

test("起動が終わらないホームから、記録を開ける。ふつうの長さの起動では、リンクは出ない", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", hold: true });
  await page.goto("/");
  await expect(page.getByText("読み込んでいます…")).toBeVisible();
  await page.waitForTimeout(2000);
  await expect(link(page)).toHaveCount(0);
  await pressFromHome(page);
});

const ROUTES = [
  "/",
  "/clients",
  `/confirm?${confirmQuery}`,
  "/devices",
  "/history",
  "/join",
  "/register",
  "/settings",
  "/settings/notifications",
  "/settings/transfer",
];
const STARTS: [string, HarnessApp][] = [
  ["失敗した", { phase: "failed" }],
  ["終わらない", { phase: "ready", hold: true }],
];
for (const [name, config] of STARTS)
  test(`起動が${name}ときは、どの画面にも記録へのリンクが一つある`, async ({ context }) => {
    await Promise.all(
      ROUTES.map(async (path) => {
        const page = await context.newPage();
        await useHarnessApp(page, config);
        await page.goto(path);
        await expect(link(page), path).toHaveCount(1, { timeout: 15_000 });
      }),
    );
  });
