/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 接続アプリの詳細のシートの入口（docs/ui-s6-plan.md 1.5・4.3 の `sheet-clients-entry.spec.ts`、docs/ui-sheets.md
// 3.3）。直リンク（起動中・一覧の読み込み中は `sheet=` を残す、見つからない・形の違う `c=` は外して「この画面は
// 開けませんでした」）、完全な鍵の束縛（4.4 の 20）、再読み込みで最初の段階（4.4 の 6）、別のルートへ移って戻る
// （4.4 の 5）、ガード中のシートへの R1c の三つの経路（4.4 の 11）、出荷の構成の `beforeunload` の陰性。
import { expect, test, type Page } from "@playwright/test";
import {
  BLOCKED,
  button,
  foreground,
  clientSheet,
  clientsLog,
  closeClientSheet,
  CONNECTED,
  held,
  hook,
  idle,
  loaded,
  openClient,
  start,
} from "./clients-support.ts";
import { finishBoot, iPhone, useHarnessApp } from "./real-entry.ts";
import { confirmQuery, controlled, reloadFromPage } from "./support.ts";

test.use(iPhone);

const PREFIX = CONNECTED.slice(0, 16);
const CANNOT_OPEN = "この画面は開けませんでした。";
const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

function countDialogs(page: Page): () => number {
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  return () => dialogs;
}

test("起動中と一覧の読み込み中は `sheet=` を残し、読み終えたら開く", async ({ page }) => {
  await useHarnessApp(page, {
    phase: "ready",
    hold: true,
    clients: { shared: true, holdResume: true },
  });
  await page.goto(`/clients?sheet=client&c=${PREFIX}`);
  await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`sheet=client&c=${PREFIX}$`, "u"));
  await finishBoot(page);
  // 起動は済んだが、一覧はまだ読んでいない（起動の再開を止めている）。
  await expect.poll(() => held(page)).toBe(1);
  await expect(clientSheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`sheet=client&c=${PREFIX}$`, "u"));
  await hook(page, "release");
  await expect(clientSheet(page)).toBeVisible();
  await expect(clientSheet(page).locator(".ck")).toHaveText(
    `C ${CONNECTED.slice(0, 8)}…${CONNECTED.slice(-6)}`,
  );
});

for (const [label, query] of [
  ["見つからない c=", "sheet=client&c=ffffffffffffffff"],
  ["形の違う c=", "sheet=client&c=xyz"],
  ["引数の無い client", "sheet=client"],
] as const) {
  test(`${label} は外して「この画面は開けませんでした」`, async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
    await page.goto(`/clients?${query}`);
    await expect(page.getByRole("main").getByText(CANNOT_OPEN)).toBeVisible();
    await expect(page).toHaveURL(/\/clients$/u);
    await expect(clientSheet(page)).toHaveCount(0);
  });
}

test("4.4 の 20: 開いた後に先頭 16 桁が同じ別の行が現れても対象は変わらない。行が消えたら閉じる（ガード中は外れてから）", async ({
  page,
}) => {
  await start(page, true);
  const sheet = await openClient(page, CONNECTED);
  const key = `C ${CONNECTED.slice(0, 8)}…${CONNECTED.slice(-6)}`;
  // 一覧の更新（前面に戻る）で、同じ先頭 16 桁の別の行が現れる。開いたシートは、開いた完全な鍵のまま。
  await hook(page, "twinRow", CONNECTED);
  await foreground(page);
  await expect(page.locator("li.app-card")).toHaveCount(3);
  await idle(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(".ck")).toHaveText(key);
  // 送信中（ガード中）に行が消えても閉じない。ガードが外れてから閉じる。
  await hook(page, "hold", "restrictClient");
  await button(sheet, "すべての許可を取り消す").click();
  await expect.poll(() => held(page)).toBe(1);
  await hook(page, "dropRow", CONNECTED);
  await hook(page, "release");
  await expect(clientSheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/clients$/u);
  // 消えた行の、先頭が同じ別の行は残っている（開いたシートの対象を、その行に替えなかった）。
  await expect(page.locator("li.app-card")).toHaveCount(2);
});

test("4.4 の 6: 未確定（メモリだけの写し）のまま再読み込み → `sheet=client&c=` で最初の段階に開き直し、メモリの写しは出ない", async ({
  page,
}) => {
  await start(page, true);
  await hook(page, "next", "setSignKind", "single-unconfirmed-unsaved");
  const sheet = await openClient(page, CONNECTED);
  await sheet.getByRole("switch", { checked: false }).first().click();
  await idle(page);
  await expect(sheet.getByTestId("earlier-narrowing")).toHaveCount(1);
  await page.reload();
  await expect(clientSheet(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`sheet=client&c=${PREFIX}$`, "u"));
  await idle(page);
  await expect(page.getByTestId("earlier-narrowing")).toHaveCount(0);
  // 権限の関数は、起動の再開のほかに呼ばれない（新しい文書の記録）。
  const log = await clientsLog(page);
  expect(Object.keys(log.calls).toSorted()).toEqual(
    ["listClients", "resumeApprovals", "resumeLogouts", "savedNarrowings"].toSorted(),
  );
});

test("4.4 の 5: 単段の未確定（UNSAVED）→ 下のタブのホームへ（確かめの窓で閉じる）→ 戻ると通知は出ない。SAVED の操作は起動の再開で戻る", async ({
  page,
}) => {
  await start(page, true, { savedApprovals: ["single"], resume: "pending" });
  await hook(page, "next", "setSignKind", "single-unconfirmed-unsaved");
  const sheet = await openClient(page, CONNECTED);
  await sheet.getByRole("switch", { checked: false }).first().click();
  await idle(page);
  await closeClientSheet(page);
  await page.getByRole("link", { name: "ホーム", exact: true }).click();
  await expect(page).toHaveURL(/\/$/u);
  await page.getByRole("link", { name: "アプリ", exact: true }).click();
  await loaded(page);
  const notices = page.getByRole("main").getByTestId("earlier-narrowing");
  // 保存の写し（ブロック中の行の単段の解除）だけが起動の再開で戻る。メモリだけの写し（接続中の行）は出ない。
  await expect(notices).toHaveCount(1);
  await expect(notices).toHaveAttribute("data-client", BLOCKED);
});

test("出荷の構成: UNSAVED の通知があっても、再読み込み・離脱の確かめは出ない（シートを開いた・閉じた両方）", async ({
  page,
}) => {
  await start(page, true);
  await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "範囲をまとめて取り消す").click();
  await idle(page);
  await expect(sheet.getByTestId("unsaved")).toBeVisible();
  const dialogs = countDialogs(page);
  await reloadFromPage(page);
  await page.waitForEvent("load");
  expect(dialogs()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.dataset["rimeLeaveConfirm"])).toBe(
    undefined,
  );
});

/** 未確定（G-pending）のシートを作る（承認し直しの待ち）。 */
async function pending(page: Page): Promise<void> {
  await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "範囲をまとめて取り消す").click();
  await idle(page);
  await expect(button(sheet, "閉じる…")).toBeVisible();
}

test.describe("4.4 の 11: 未確定のシートを開いたまま R1c（三つの経路）", () => {
  test("通知の URL（/#approve&…）を直接開く", async ({ page }) => {
    await start(page, true);
    await pending(page);
    const dialogs = countDialogs(page);
    await page.evaluate((query) => {
      location.href = `/#approve&${query}`;
    }, confirmQuery);
    await expect(page).toHaveURL(confirmPage);
    expect(dialogs()).toBe(0);
  });

  test("SW の移動の頼み（rime.navigate）と WindowClient.navigate()", async ({ page }) => {
    const worker = await controlled(page);
    await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
    await page.goto("/clients");
    await loaded(page);
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
    await pending(page);
    const dialogs = countDialogs(page);
    await worker.evaluate(async (url) => {
      const scope = globalThis as unknown as {
        clients: {
          matchAll: (options: object) => Promise<{ postMessage: (data: unknown) => void }[]>;
        };
      };
      for (const client of await scope.clients.matchAll({ type: "window" }))
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage（SW から窓へ）
        client.postMessage({ type: "rime.navigate", url });
    }, `/confirm?${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    await page.goto("/clients");
    await loaded(page);
    await pending(page);
    await worker.evaluate(async (url) => {
      const scope = globalThis as unknown as {
        clients: {
          matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
        };
      };
      const [client] = await scope.clients.matchAll({ type: "window" });
      void client?.navigate(url);
    }, `/#approve&${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    expect(dialogs()).toBe(0);
  });
});
