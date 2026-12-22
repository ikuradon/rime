// BFCache から戻ったときの D1 の照合（docs/ui-s5-plan.md 2.7・4 章の表・13 章の 2: 再読み込みと同じ）。BFCache に入れる
// 配信と、BFCache を止めない Chromium（playwright.config.ts の bfcache）で、文書を実際に離れて戻る:
// - 入力の部品（照合コードの欄）は作り直され、打った値は消える。
// - 照合の試行の表示の記録とガードの元を捨て、最初の段階から。`pagehide` で止めた旧 `run` が返っていなければ、
//   開始の抑止だけを残す（前の試行のことは言わない）。旧 `run` が返ると抑止は解ける。
// この試験は BFCache からの復元の経路を必ず通す（`pageshow.persisted` が true であることを断言する）ので、`bfcache-api1`
// の projects（playwright.config.ts）で、版 1（`VITE_RIME_JOB_PROTOCOL=1`）のビルドを使う。既定の版 2 のページは、文書を
// 離れるときに BFCache へ入ったり入らなかったりする（`notRestoredReasons` は masked／navigation-canceled）ので、同じ断言は
// 揺れる。版 2 の既定のビルドでは、復元の有無によらない不変条件を devices-sas-default-bfcache-build.spec.ts が確かめる。
import { expect, test, type Page } from "@playwright/test";
import { devicesHook, devicesLog, iPhone, sasPoint } from "./real-entry.ts";
import { addSheet, advanceTo, begin, openAdd, start, TEXT } from "./devices-sas-support.ts";

test.use(iPhone);

async function leaveAndReturn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      Reflect.set(globalThis, "rimeRestored", event.persisted);
    });
  });
  await page.goto("/settings?leave=document");
  await page.goBack({ waitUntil: "commit" });
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
}

test("入力の欄に打ったまま BFCache に入り、戻ると欄が空（部品を作り直す）", async ({ page }) => {
  await start(page);
  await page.addInitScript(() => {
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      Reflect.set(globalThis, "rimeRestored", event.persisted);
    });
  });
  await page.reload();
  const sheet = await openAdd(page);
  await sheet.getByLabel("照合コード（32 桁の英数字）").fill("ab".repeat(16));
  await leaveAndReturn(page);
  expect(await page.evaluate(() => Reflect.get(globalThis, "rimeRestored") === true)).toBe(true);
  await expect(addSheet(page)).toBeVisible();
  await expect(addSheet(page).getByLabel("照合コード（32 桁の英数字）")).toHaveValue("");
});

test("照合中に BFCache に入り、旧 run が返らないまま戻ると、最初の段階で開始だけを抑止する。返ると始められる", async ({
  page,
}) => {
  await start(page);
  await page.addInitScript(() => {
    addEventListener("pageshow", (event: PageTransitionEvent) => {
      Reflect.set(globalThis, "rimeRestored", event.persisted);
    });
  });
  await page.reload();
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await devicesHook(page, "sasHoldEnd");
  await leaveAndReturn(page);
  expect(await page.evaluate(() => Reflect.get(globalThis, "rimeRestored") === true)).toBe(true);
  // 文書を離れたときに試行は止まった（ページの寿命）。
  expect(await sasPoint(page)).toBe("ended");
  const sheet = addSheet(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toHaveCount(0);
  await expect(sheet.getByText(TEXT.waitStopping)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
  await sheet.getByLabel("照合コード（32 桁の英数字）").fill("cd".repeat(16));
  await expect(sheet.getByRole("button", { name: "絵文字で照合する" })).toBeDisabled();
  // 前の試行のことは一覧の上にも言わない。
  await expect(page.getByRole("main").getByText(TEXT.stopped)).toHaveCount(0);
  await devicesHook(page, "sasReleaseEnd");
  await expect(sheet.getByText(TEXT.waitStopping)).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "絵文字で照合する" })).toBeEnabled();
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, abortedAtStart: 0 });
});
