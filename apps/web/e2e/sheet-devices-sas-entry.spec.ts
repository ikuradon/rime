/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 入口ごとに一つの流れを順に書き、SW の中の値を読む */
// 追加のシートの D1 の照合の入口（docs/ui-s5-plan.md 4 章の表・8.4 の `sheet-devices-sas-entry.spec.ts`、6.2 の 3・7・8）。
// 同じ文書の中の戻る・進む、同じルートと別のルートへのリンク、再読み込み、直リンク、R1c、閉じた後の精算中の開き直し。
// BFCache は `devices-sas-bfcache-build.spec.ts`、文書の離脱の確かめは `devices-sas-leave-build.spec.ts`。
import { expect, test, type Worker } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  iPhone,
  sameDocument,
  sasLog,
  sasPoint,
  settled,
} from "./real-entry.ts";
import {
  addSheet,
  advanceTo,
  begin,
  BODY_COMPARING,
  BODY_PREPARING,
  clickTab,
  CODE,
  confirmWindow,
  expectWindow,
  listLine,
  openAdd,
  SID,
  start,
  TEXT,
} from "./devices-sas-support.ts";
import { confirmQuery, controlled } from "./support.ts";

test.use(iPhone);

const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

test("同じ文書の中の戻る: 照合中は確かめの窓で試行は続く。終わった後は戻るで閉じ、進むは入力の段階から", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await page.goBack();
  await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
    "照合を続ける",
    "中止して閉じる",
  ]);
  await confirmWindow(page).getByRole("button", { name: "照合を続ける" }).click();
  await expect(sheet).toBeVisible();
  expect(await sasPoint(page)).toBe("waiting");
  expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
  // 照合コード・sid は URL・履歴に入れない（6.2 の 3）。
  const state = await page.evaluate(() => JSON.stringify(history.state));
  for (const kept of [CODE, SID]) {
    expect(page.url()).not.toContain(kept);
    expect(state).not.toContain(kept);
  }
  await devicesHook(page, "sasFail", "expired");
  await expect(sheet.getByRole("button", { name: "照合画面を閉じる" })).toBeVisible();
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/\/devices$/u);
  await page.goForward();
  await expect(addSheet(page)).toBeVisible();
  await expect(addSheet(page).getByLabel("照合コード（8 桁の数字）")).toHaveValue("");
  await expect(addSheet(page).getByRole("region", { name: "絵文字で照合する" })).toHaveCount(0);
  expect(await sameDocument(page)).toBe(true);
});

test("同じルートへのリンク（下のタブの「端末」）: 確かめの窓で中止して閉じる。ルートの部品は残り、文は一覧の上", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await clickTab(page, "/devices");
  await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
    "照合を続ける",
    "中止して閉じる",
  ]);
  await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/\/devices$/u);
  await expect(listLine(page, TEXT.stopped)).toBeVisible();
  expect(await sameDocument(page)).toBe(true);
});

test("別のルートへのリンク（照合の前）: 窓で「中止して閉じる」と止めて移る。ルートの部品は外れ、戻っても前の試行のことは言わない", async ({
  page,
}) => {
  await start(page);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "P2");
  await clickTab(page, "/history");
  await expectWindow(page, "照合を中止しますか？", BODY_PREPARING, [
    "照合を続ける",
    "中止して閉じる",
  ]);
  await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
  await expect(page).toHaveURL(/\/history$/u);
  await expect.poll(async () => (await sasLog(page)).stopped).toBe(1);
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
  await expect(listLine(page, TEXT.stopping)).toHaveCount(0);
  expect(await sameDocument(page)).toBe(true);
});

test("再読み込み: 最初の段階から開き直し、記録の確定の後の同じ照合コードは使用済み", async ({
  page,
}) => {
  await start(page);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await page.reload();
  const sheet = addSheet(page);
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
  await expect(sheet.getByLabel("照合コード（8 桁の数字）")).toHaveValue("");
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toHaveCount(0);
  await settled(page);
  await begin(page);
  await devicesHook(page, "sasAdvance");
  await expect.poll(() => sasPoint(page)).toBe("P1");
  await devicesHook(page, "sasAdvance");
  await expect(
    sheet.getByText("使用済みの照合コードです。新しい端末でコードを作り直してください。"),
  ).toBeVisible();
});

test("直リンク（/devices?sheet=add）: 入力の段階から。照合を自動で始めない", async ({ page }) => {
  await start(page);
  await page.goto("/devices?sheet=add");
  const sheet = addSheet(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel("照合コード（8 桁の数字）")).toHaveValue("");
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 0 });
});

test("F4: 閉じた後の精算中に、進む・開き直す・同じルートへのリンクは入力の段階から。旧ガードは載らず、抑止の一行", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "P1");
  await devicesHook(page, "sasHoldEnd");
  await sheet.getByRole("button", { name: "中止する" }).click();
  await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(listLine(page, TEXT.stopping)).toBeVisible();
  // 進む: 閉じたシートの項目へ（入力の段階、旧ガードなし）。
  await page.goForward();
  const forward = addSheet(page);
  if ((await forward.count()) > 0) {
    await expect(forward.getByText(TEXT.waitStopping)).toBeVisible();
    await expect(forward.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    await forward.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(forward).toHaveCount(0);
  }
  // 開き直す。
  const again = await openAdd(page);
  await expect(again.getByText(TEXT.waitStopping)).toBeVisible();
  await expect(again.getByRole("button", { name: "絵文字で照合する" })).toBeDisabled();
  // 同じルートへのリンク: ガードが無いので確かめずに閉じる。
  await clickTab(page, "/devices");
  await expect(again).toHaveCount(0);
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(listLine(page, TEXT.stopping)).toBeVisible();
  await devicesHook(page, "sasReleaseEnd");
  await expect(listLine(page, TEXT.stopped)).toBeVisible();
  const last = await openAdd(page);
  await expect(last.getByText(TEXT.waitStopping)).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 1 });
});

async function workerNavigate(worker: Worker, url: string): Promise<void> {
  await worker.evaluate(async (target) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ navigate: (url: string) => Promise<unknown> }[]>;
      };
    };
    const [client] = await scope.clients.matchAll({ type: "window" });
    void client?.navigate(target);
  }, url);
}

async function workerMessage(worker: Worker, url: string): Promise<void> {
  await worker.evaluate(async (target) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ postMessage: (data: unknown) => void }[]>;
      };
    };
    for (const client of await scope.clients.matchAll({ type: "window" }))
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage（SW から窓へ）
      client.postMessage({ type: "rime.navigate", url: target });
  }, url);
}

for (const route of ["location", "sw-navigate", "sw-message"] as const) {
  test(`R1c（${route}）: 照合済み（V0）の確かめのガード中でも、確かめずに確認ページへ着地し、試行は止まる`, async ({
    page,
  }) => {
    const worker = await controlled(page);
    await start(page);
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
    await openAdd(page);
    await begin(page);
    await advanceTo(page, "V0");
    let dialogs = 0;
    page.on("dialog", (prompt) => {
      dialogs += 1;
      void prompt.dismiss();
    });
    if (route === "location")
      await page.evaluate((query) => {
        location.href = `/#approve&${query}`;
      }, confirmQuery);
    else if (route === "sw-navigate") await workerNavigate(worker, `/#approve&${confirmQuery}`);
    else await workerMessage(worker, `/confirm?${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              JSON.parse(sessionStorage.getItem("rimeUiHarnessSasLedger") ?? "{}") as {
                stopped?: number;
              }
            ).stopped,
        ),
      )
      .toBe(1);
    expect(dialogs).toBe(0);
  });
}
