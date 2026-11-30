/* oxlint-disable eslint/max-lines-per-function -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 接続のシートの差し戻し 2（reports/t269-review-ui-s3-2.md の F5・F6）。
// - F5: シートを閉じたページは照会しない（F4）ので、未確定の結果（確認中・`needs_input`）を今の事実として言わない。
//   最後に確かめた状態として出し、今の状態は「開く」で確かめられると言う。期限を過ぎても続けられるとは言わない。
// - F6: 一覧の読み取り（`list`）を待っている間にシートを閉じたら、閉じた後に結果の照会（`check`）を始めない。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  connectHook,
  dialog,
  finishConnect,
  iPhone,
  outboundChecks,
  useHarnessApp,
} from "./real-entry.ts";

test.use(iPhone);

const TITLE = "アプリをつなぐ";
const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;
const NEEDS_INPUT = "元のコードをもう一度入力すると、保存した予約を使って接続を続けられます。";
const CHECKING = "接続の結果を確認中です。";
const LAST_CHECKED = /最後に確かめたときは、接続はまだ終わっていませんでした。/u;

function connectSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

async function sendAndClose(page: Page, kind: "needs_input" | "checking"): Promise<void> {
  await page.getByRole("main").getByRole("button", { name: TITLE, exact: true }).click();
  const sheet = connectSheet(page);
  await expect(sheet).toBeVisible();
  await sheet.getByLabel("nostrconnect://").fill(code);
  await sheet.getByRole("button", { name: "内容を確かめる" }).click();
  await sheet.getByRole("button", { name: /^つなぐ（最小）/u }).click();
  await finishConnect(page, kind);
  // シートの中（照会している間）は、今の文のまま。
  await expect(sheet.getByText(kind === "needs_input" ? NEEDS_INPUT : CHECKING)).toBeVisible();
  await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(sheet).toHaveCount(0);
}

for (const kind of ["needs_input", "checking"] as const) {
  test(`F5: 閉じたページは、未確定の結果（${kind}）を最後に確かめた状態として出し、期限を過ぎても続けられるとは言わない`, async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: { shared: true } });
    await page.goto("/");
    await sendAndClose(page, kind);
    const results = page.getByTestId("connect-results");
    await expect(results).toBeVisible();
    await expect(results).not.toContainText(NEEDS_INPUT);
    await expect(results).not.toContainText(CHECKING);
    await expect(results).toContainText(LAST_CHECKED);
    await expect(results).toContainText("今の状態は「開く」で確かめられます。");
    // 予約の期限を過ぎる。閉じたページは照会しない（F4）ので、文は変わらず、続けられるとは言わない。
    const checks = await outboundChecks(page);
    await connectHook(page, "expireOutbound");
    await page.waitForTimeout(3500);
    expect(await outboundChecks(page)).toBe(checks);
    await expect(results).not.toContainText(NEEDS_INPUT);
    await expect(results).toContainText(LAST_CHECKED);
    // 「開く」で保存した状態から照会し、今の状態（期限の後は確認できない）を出す。
    await results.getByRole("button", { name: "開く" }).click();
    const sheet = connectSheet(page);
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/接続の結果を確認できません。/u)).toBeVisible();
    await expect(sheet).not.toContainText(NEEDS_INPUT);
    expect(await outboundChecks(page)).toBeGreaterThan(checks);
  });
}

test("F6: 一覧の読み取りを待つ間にシートを閉じたら、閉じた後に結果の照会を始めない", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", connect: { shared: true } });
  await page.goto("/");
  // 保存した結果を一件置く（list が client を返すように）。
  await sendAndClose(page, "needs_input");
  await connectHook(page, "holdList");
  const before = await outboundChecks(page);
  await page.getByRole("main").getByRole("button", { name: TITLE, exact: true }).click();
  await expect(connectSheet(page)).toBeVisible();
  // 開いた直後の照会は list で止まっている。
  await expect.poll(() => outboundChecks(page)).toBe(before + 1);
  await connectSheet(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(connectSheet(page)).toHaveCount(0);
  const closed = await outboundChecks(page);
  await connectHook(page, "releaseList");
  await page.waitForTimeout(500);
  expect(await outboundChecks(page)).toBe(closed);
});
