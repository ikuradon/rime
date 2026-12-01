/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 試験用のビルド（`VITE_RIME_LEAVE_CONFIRM=1`）の、接続アプリのページの離脱の確かめ（docs/ui-s6-plan.md 3 章・
// 4.3 の `clients-leave-build.spec.ts`、docs/ui-sheets.md 4.4）。条件は、シートの開閉に依らないページの条件:
// 続けられる通知の保存の状況が `UNSAVED`・`SAVE_UNKNOWN` の間だけ。出荷では効かない（`sheet-clients-entry.spec.ts`）。
// 名前の末尾が `leave-build.spec.ts` なので、Playwright の `leave` のプロジェクトに集まり、`shipping` から外れる。
import { expect, test, type Page } from "@playwright/test";
import {
  button,
  clientSheet,
  closeClientSheet,
  CONNECTED,
  hook,
  idle,
  loaded,
  openClient,
} from "./clients-support.ts";
import { iPhone, useHarnessApp } from "./real-entry.ts";
import { confirmQuery, controlled, reloadFromPage } from "./support.ts";

test.use(iPhone);

async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/clients");
  await loaded(page);
}

/** 承認し直しの待ち（2 段の縮小）を、選んだ保存の状況で作る。シートは開いたまま。 */
async function paused(page: Page, outcome: string): Promise<void> {
  await hook(page, "next", "revokeRange", outcome);
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "範囲をまとめて取り消す").click();
  await idle(page);
  await expect(sheet.getByTestId("narrowing")).toHaveAttribute("data-phase", "paused");
}

/** 画面の操作を起点にした再読み込みで、確かめが出たか（出たら「留まる」）。 */
async function reloadAsked(page: Page): Promise<boolean> {
  let shown = false;
  const handler = (dialog: { type: () => string; dismiss: () => Promise<void> }): void => {
    shown = dialog.type() === "beforeunload";
    void dialog.dismiss();
  };
  page.on("dialog", handler);
  await reloadFromPage(page);
  await page.waitForTimeout(500);
  page.off("dialog", handler);
  return shown;
}

test("試験用のビルドには印がある", async ({ page }) => {
  await start(page);
  expect(await page.evaluate(() => document.documentElement.dataset["rimeLeaveConfirm"])).toBe(
    "armed",
  );
});

for (const outcome of ["narrowed-paused-unsaved", "narrowed-paused-unknown"] as const) {
  test(`${outcome}: シートを開いた・閉じた両方で、再読み込みに確かめが出る（「留まる」と部品はそのまま）`, async ({
    page,
  }) => {
    await start(page);
    await paused(page, outcome);
    expect(await reloadAsked(page)).toBe(true);
    await expect(clientSheet(page)).toBeVisible();
    await closeClientSheet(page);
    expect(await reloadAsked(page)).toBe(true);
    await expect(page.getByRole("main").getByTestId("narrowing")).toHaveCount(1);
  });
}

test("SAVED だけ・通知なしでは、確かめは出ない", async ({ page }) => {
  await start(page);
  expect(await reloadAsked(page)).toBe(false);
  await page.waitForLoadState("load");
  await loaded(page);
  await paused(page, "narrowed-paused-saved");
  expect(await reloadAsked(page)).toBe(false);
});

test("#leaving の回帰: 確かめで「留まる」→ 操作が確定して行が消える → ふつうの閉じ方で閉じ、次の戻る一回で前のページへ", async ({
  page,
}) => {
  await start(page);
  await paused(page, "narrowed-paused-unsaved");
  expect(await reloadAsked(page)).toBe(true);
  // 作り物で操作を確定させ（ガードが外れる）、対象の行を一覧から消す。
  await hook(page, "settle");
  await hook(page, "dropRow", CONNECTED);
  await button(clientSheet(page), "承認し直しを続ける").click();
  await expect(clientSheet(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/clients$/u);
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
});

test("ページからの R1c の移動（confirm-navigation の assign）は、移る前に確かめを外して着地する", async ({
  page,
}) => {
  const worker = await controlled(page);
  await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
  await page.goto("/clients");
  await loaded(page);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await paused(page, "narrowed-paused-unsaved");
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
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
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  expect(dialogs).toBe(0);
});

test("記録: UNSAVED の間に SW の WindowClient.navigate() で着地するとき、確かめが出るか", async ({
  page,
}) => {
  const worker = await controlled(page);
  await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
  await page.goto("/clients");
  await loaded(page);
  await paused(page, "narrowed-paused-unsaved");
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      navigateResult: string;
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    scope.navigateResult = "pending";
    const [client] = await scope.clients.matchAll({ type: "window" });
    void (async () => {
      try {
        const moved = await client?.navigate(url);
        scope.navigateResult = moved === null ? "null" : "client";
      } catch (error) {
        scope.navigateResult = `error ${String(error)}`;
      }
    })();
  }, `/#approve&${confirmQuery}`);
  await page.waitForTimeout(1500);
  const result = await worker
    .evaluate(() => (globalThis as unknown as { navigateResult: string }).navigateResult)
    .catch((error: unknown) => `worker gone ${String(error)}`);
  test.info().annotations.push({
    type: "chromium-sw-navigate-clients-leave-build",
    description: `dialogs=${dialogs} navigate=${result} url=${page.url().replace(/\?.*/u, "?…")}`,
  });
  expect(result).not.toBe("");
});
