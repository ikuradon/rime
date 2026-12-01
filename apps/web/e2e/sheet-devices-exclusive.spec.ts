/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 失効・失効の取り消しの送信を、ブラウザの中で一回にする（PR #130 のレビュー t279 の F1）。同じアカウント・同じ端末の
// 送信は、ルートのインスタンスの外（Web Lock と保存した印）で排他にする:
// - 送っている間は、別のタブの同じ端末の詳細でも、送れない（「別の画面で…送っています」）。終わったら、一覧を読み直して
//   から送れるようにする（古い一覧のまま二度目を送らない）。
// - 送っている間に再読み込みした（送信の成否が分からないまま入り直した）ときは、一覧を照合するまで送れない。
// 作り物の「サーバ」はタブごとにあるので、ここではサーバの結果ではなく、送信の回数と送れる・送れないを見る。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  holdRefresh,
  iPhone,
  setDeviceState,
  useHarnessApp,
} from "./real-entry.ts";

const KIT = "キット 1";
const KIT_KEY = "2".repeat(64);
const ELSEWHERE = "別の画面でこの端末への操作を送っています。終わるまで待ってください。";
const CHECKING = "前に送った操作の結果を、一覧で確かめています…";

test.use(iPhone);

async function openKit(page: Page): Promise<Locator> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  await page.goto("/devices");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^キット 1/u })
    .click();
  const sheet = dialog(page, KIT);
  await expect(sheet).toBeVisible();
  return sheet;
}

async function confirmRevoke(page: Page, sheet: Locator): Promise<void> {
  await sheet.getByRole("button", { name: "失効する" }).click();
  await page
    .getByRole("alertdialog", { name: "失効しますか？" })
    .getByRole("button", { name: "失効する" })
    .click();
}

test("送っている間は、別のタブの同じ端末から送れない。終わったら一覧を読み直してから送れる", async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  const a = await openKit(first);
  const b = await openKit(second);
  await confirmRevoke(first, a);
  await expect.poll(async () => (await devicesLog(first)).revokeCalls).toBe(1);
  await expect(b.getByText(ELSEWHERE)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(second)).revokeCalls).toBe(0);
  const before = (await devicesLog(second)).refreshCalls;

  await devicesHook(first, "finishRevoke");
  await expect(a.getByText(/キットを失効する手続きを始めました/u)).toBeVisible();
  // 終わったら、別のタブは一覧を読み直してから送れるようにする。
  await expect(b.getByText(ELSEWHERE)).toHaveCount(0);
  await expect(b.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(second)).refreshCalls).toBeGreaterThan(before);
});

test("失効の取り消しも同じ排他（同じ端末の失効と取り消し）", async ({ context }) => {
  const first = await context.newPage();
  const second = await context.newPage();
  for (const page of [first, second]) {
    await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
    await page.goto("/devices");
    await expect(page.getByRole("main").getByRole("button", { name: /^キット 1/u })).toBeVisible();
    await setDeviceState(page, KIT_KEY, "revocation_pending");
    await page
      .getByRole("main")
      .getByRole("button", { name: /^キット 1/u })
      .click();
  }
  await dialog(first, KIT).getByRole("button", { name: "失効を取り消す" }).click();
  const b = dialog(second, KIT);
  await expect(b.getByText(ELSEWHERE)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効を取り消す" })).toBeDisabled();
  await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
  await expect.poll(async () => (await devicesLog(first)).cancelCalls).toBe(1);
  await devicesHook(first, "finishRevoke");
  await expect(b.getByRole("button", { name: "失効する" })).toBeEnabled();
});

test("送っている間に再読み込みしたら、一覧を照合するまで送れない", async ({ page }) => {
  const sheet = await openKit(page);
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  // 再読み込みの後の一覧の読み直しを待たせる（送信の成否が分からないまま入り直した）。
  await holdRefresh(page);
  await page.reload();
  const again = dialog(page, KIT);
  await expect(again).toBeVisible();
  await expect(again.getByText(CHECKING)).toBeVisible();
  await expect(again.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
  await devicesHook(page, "releaseRefresh");
  await expect(again.getByText(CHECKING)).toHaveCount(0);
  await expect(again.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
});
