/* oxlint-disable eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 接続のシートの差し戻し 1（reports/t269-review-ui-s3.md の F1〜F4）。
// - F1: 版 1 で送信中にホームから一覧へ移っても、同じ文書の中で二度目の送信が始まらない。終わった結果は一覧でも見える。
// - F2: 送信中に失効したら、確かめの窓は結果をこの端末で確かめられないと言い、送信が終わったらシートを閉じる。
// - F3: 一覧の上のシートの中の「接続一覧」は、シートを閉じる操作（履歴にシートの項目を残さない）。
// - F4: 版 2 で、接続のシートを開いていないホーム・一覧は、保存した結果を照会しない（未確定の予約を送り直しうるため。
//   照会は main の `/connect` と同じく、接続の画面を開いている間だけ）。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  connectCalls,
  dialog,
  expectNoBodyLock,
  finishConnect,
  harnessCall,
  iPhone,
  outboundChecks,
  useHarnessApp,
} from "./real-entry.ts";

test.use(iPhone);

const TITLE = "アプリをつなぐ";
const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;

function connectSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

async function openFromPage(page: Page): Promise<void> {
  await page.getByRole("main").getByRole("button", { name: TITLE, exact: true }).click();
  await expect(connectSheet(page)).toBeVisible();
}

async function confirmCode(page: Page): Promise<Locator> {
  const sheet = connectSheet(page);
  await sheet.getByLabel("nostrconnect://").fill(code);
  await sheet.getByRole("button", { name: "内容を確かめる" }).click();
  const approve = sheet.getByRole("button", { name: /^つなぐ（最小）/u });
  await expect(approve).toBeVisible();
  return approve;
}

async function send(page: Page): Promise<void> {
  await (await confirmCode(page)).click();
  await expect(connectSheet(page).getByRole("button", { name: "閉じる…" })).toBeVisible();
}

async function closeWhileSending(page: Page): Promise<void> {
  await connectSheet(page).getByRole("button", { name: "閉じる…" }).click();
  await page
    .getByRole("alertdialog", { name: "閉じますか？" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await expect(connectSheet(page)).toHaveCount(0);
}

test("F1: 版 1 で送信中にホームから一覧へ移っても、同じ試行をもう一度送れない。結果は一覧で見える", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", connect: {} });
  await page.goto("/");
  await openFromPage(page);
  await send(page);
  await closeWhileSending(page);
  await page.getByRole("link", { name: "つないだアプリを見る" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
  await openFromPage(page);
  const sheet = connectSheet(page);
  // 送っている間は、どのページのシートからも次の送信へ進めない（今の /connect の一つのページと同じ排他: 確かめる・
  // 読み取る・bunker URI を作るも押せない）。送っている間の様子が見える。
  await sheet.getByLabel("nostrconnect://").fill(code);
  await expect(sheet.getByRole("button", { name: "内容を確かめる" })).toBeDisabled();
  await expect(sheet.getByRole("button", { name: "QR を読み取る" })).toBeDisabled();
  await expect(sheet.getByRole("button", { name: "bunker URI を作る" })).toBeDisabled();
  await expect(sheet.getByRole("button", { name: /^つなぐ/u })).toHaveCount(0);
  await expect(sheet.getByText("接続を送っています…")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
  expect(await connectCalls(page)).toBe(1);
  await finishConnect(page, "completed");
  await expect(
    sheet.getByText("つながりました。クライアントの画面で確かめてください。"),
  ).toBeVisible();
  expect(await connectCalls(page)).toBe(1);
  // 終わったら、ふだんどおり確かめられる（次の送信は利用者がもう一度承認したときだけ）。
  await expect(sheet.getByRole("button", { name: "内容を確かめる" })).toBeEnabled();
});

test("F2: 送信中に失効すると、確かめの窓はこの端末で結果を確かめられないと言い、送信が終わるとシートを閉じる", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", connect: {} });
  await page.goto("/settings");
  await page.goto("/");
  await openFromPage(page);
  await send(page);
  const length = await page.evaluate(() => history.length);
  await harnessCall(page, "revoke");
  const sheet = connectSheet(page);
  await expect(sheet.getByText("登録済みの端末でだけ使えます。")).toBeVisible();
  await sheet.getByRole("button", { name: "閉じる…" }).click();
  const window = page.getByRole("alertdialog", { name: "閉じますか？" });
  await expect(window).toBeVisible();
  await expect(window).not.toContainText("この画面と「接続アプリ」で確かめられます");
  await expect(window).toContainText("この端末では確かめられません");
  await window.getByRole("button", { name: "シートに戻る" }).click();
  await finishConnect(page, "completed");
  // ガードが外れたら、開けない（失効した）シートは 3.3 のとおり閉じ、sheet= を外す。履歴は余らない。
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/u);
  await expectNoBodyLock(page);
  expect(await page.evaluate(() => history.length)).toBe(length);
  await page.goBack();
  await expect(page).toHaveURL(/\/settings$/u);
});

for (const via of ["ページから開いた", "/connect の直リンクから開いた"] as const) {
  test(`F3: 一覧の上のシート（${via}）の「接続一覧」は、シートを閉じ、戻るでシートが開かない`, async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: { shared: true } });
    await page.goto("/settings");
    if (via === "ページから開いた") {
      await page.goto("/clients");
      await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
    }
    const length = await page.evaluate(() => history.length);
    if (via === "ページから開いた") await openFromPage(page);
    else await page.goto("/connect");
    const sheet = connectSheet(page);
    await expect(sheet).toBeVisible();
    await send(page);
    await finishConnect(page, "unknown");
    const link = sheet.getByRole("link", { name: "接続一覧" });
    await expect(link).toBeVisible();
    await link.click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/clients$/u);
    // ページから開いたときは確定の後の戻るで、直リンクからは置き換えで閉じる。どちらも項目は余らない。
    expect(await page.evaluate(() => history.length)).toBe(length + 1);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings$/u);
    await expect(connectSheet(page)).toHaveCount(0);
  });
}

test("F4: 版 2 で接続のシートを開いていないページは、保存した結果を照会しない。シートを開くと照会して出す", async ({
  page,
}) => {
  await useHarnessApp(page, { phase: "ready", connect: { shared: true } });
  await page.goto("/clients");
  await openFromPage(page);
  await send(page);
  await finishConnect(page, "needs_input");
  await connectSheet(page).getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(connectSheet(page)).toHaveCount(0);
  // 再読み込みの後、シートを開かないページは照会しない（定期の照会の間隔 3 秒より長く待つ）。
  for (const path of ["/clients", "/"]) {
    await page.goto(path);
    await expect(
      page.getByRole("main").getByRole("button", { name: TITLE, exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(3500);
    expect(await outboundChecks(page)).toBe(0);
  }
  // 明示の操作（シートを開く）で照会し、保存した結果をシートの中に出す。
  await openFromPage(page);
  await expect(
    connectSheet(page).getByText(
      "元のコードをもう一度入力すると、保存した予約を使って接続を続けられます。",
    ),
  ).toBeVisible();
  expect(await outboundChecks(page)).toBeGreaterThan(0);
});
