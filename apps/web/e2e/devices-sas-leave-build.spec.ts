/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、SW の中の値を読む */
// 試験用のビルド（`VITE_RIME_LEAVE_CONFIRM=1`）の、D1 の照合中の文書の離脱の確かめ（docs/ui-s5-plan.md 8.4 の
// `devices-sas-leave-build.spec.ts`、docs/ui-sheets.md 4.4）。照合中（準備中〜完了待ち）のガードの `protectLeave` で、
// 再読み込みに確かめが出る。終わった後は出ない。ページの側の R1c の移動の前に外れる。SW の `navigate` の着地は記録
// する（4.4 の有効化の資料）。出荷では効かない（`sheet-devices-sas*.spec.ts` は確かめを数えない）。
// 名前の末尾が `leave-build.spec.ts` なので、Playwright の `leave` のプロジェクトに集まる。
import { expect, test, type Page } from "@playwright/test";
import { devicesHook, iPhone, sasLog } from "./real-entry.ts";
import { addSheet, advanceTo, begin, openAdd, start, type Point } from "./devices-sas-support.ts";
import { confirmQuery, controlled, reloadFromPage } from "./support.ts";

test.use(iPhone);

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

for (const point of ["P0", "waiting", "V0", "V2"] as const satisfies readonly Point[]) {
  test(`照合中（${point}）の再読み込みに確かめが出る（「留まる」と照合はそのまま）`, async ({
    page,
  }) => {
    await start(page);
    await openAdd(page);
    await begin(page);
    await advanceTo(page, point);
    expect(await reloadAsked(page)).toBe(true);
    await expect(addSheet(page)).toBeVisible();
    await expect(
      addSheet(page)
        .getByRole("region", { name: "絵文字で照合する" })
        .or(addSheet(page).getByText("照合の準備中です。"))
        .first(),
    ).toBeVisible();
    expect((await sasLog(page)).stopped).toBe(0);
  });
}

test("照合が終わった後（失敗の後）は、確かめは出ない", async ({ page }) => {
  await start(page);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await devicesHook(page, "sasFail", "expired");
  await expect(addSheet(page).getByRole("button", { name: "照合画面を閉じる" })).toBeVisible();
  expect(await reloadAsked(page)).toBe(false);
});

test("ページからの R1c の移動（confirm-navigation の assign）は、移る前に確かめを外して着地する", async ({
  page,
}) => {
  const worker = await controlled(page);
  await start(page);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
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

test("記録: 照合中に SW の WindowClient.navigate() で着地するとき、確かめが出るか", async ({
  page,
}) => {
  const worker = await controlled(page);
  await start(page);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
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
    type: "chromium-sw-navigate-devices-sas-leave-build",
    description: `dialogs=${dialogs} navigate=${result} url=${page.url().replace(/\?.*/u, "?…")}`,
  });
  expect(result).not.toBe("");
});
