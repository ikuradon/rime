/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 基準の行ごとに一つの流れを順に書き、ブラウザの中の作り物の記録を読む */
// UI-S5a: SAS のシートの退行なしの基準（画面の側。docs/ui-s5-plan.md 4.1・8.4・11.2 の S5a）。
//
// main の `/devices` の D1 の照合を、試験用のビルドの作り物（`harness-devices.ts` の照合の段階の作り物。起動の
// 設定の `sas: "staged"`）で観測の点（P0〜P2・照合の段階・V0〜V2）ごとに止め、今の操作（照合の画面の
// ボタン・背景・「×」・Esc・下に引く・リンク・再読み込み・二つのタブ・R1c の着地）の後の、画面の文（シートの中の
// alert・status・ボタン）と、ページの呼び出しの数（作り物の記録）を、main の値（`devices-sas-regression-baseline.ts`）と
// 比べる。S5a は製品を変えないので、ここで通る値が main の値。S5b はこの試験を、4.1 の「S5 で変わる」行（N2a・N2b・
// N3・N6a〜c・N7・N8）の操作の経路と文のほかは変えずに通す（数は基準以下）。
//
// 流れの側（実 WASM・実サーバの数）は `src/lib/ui/sas-baseline.integration.spec.ts`。
import { expect, test, type Locator, type Page, type Worker } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  dragDown,
  iPhone,
  markDocument,
  sameDocument,
  sasLog,
  sasPoint,
  settled,
  useHarnessApp,
} from "./real-entry.ts";
import {
  SAS_PAGE_BASELINE,
  type LandingObserved,
  type NumbersObserved,
  type PageObserved,
  type PagePoint,
  type SuccessObserved,
} from "./devices-sas-regression-baseline.ts";
import { confirmQuery, controlled } from "./support.ts";

const TITLE = "端末を追加";
const ADDED = "端末が追加されました。";
const SID = "cd".repeat(16);
const HOLD =
  "照合の途中は、このシートを閉じません。止めるときは、照合の画面の中止のボタンを押してください。";
const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

type Point = "P0" | "P1" | "P2" | "waiting" | "comparing" | "waiting-mac" | "V0" | "V1" | "V2";

function addSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

/** 照合の段階の作り物を使う文書（再読み込みの後も）で、端末のページを開く。 */
async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true, sas: "staged" });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/devices");
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await markDocument(page);
}

async function openAdd(page: Page): Promise<void> {
  await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
  await expect(addSheet(page)).toBeVisible();
  await settled(page);
}

/** 照合コードを入れて「絵文字で照合する」（照合の部品が付き、作り物は P0 で止まる）。 */
async function begin(page: Page): Promise<Locator> {
  const sheet = addSheet(page);
  await sheet.getByLabel("照合コード（カメラなし）").fill(SID.toUpperCase());
  await sheet.getByRole("button", { name: "絵文字で照合する" }).click();
  await expect.poll(() => sasPoint(page)).toBe("P0");
  return sheet;
}

const ORDER: Point[] = ["P0", "P1", "P2", "waiting", "comparing", "waiting-mac", "V0", "V1", "V2"];

/** 作り物を観測の点 `target` まで進める（照合の段階は、作り物の応答と照合の画面のボタンで進める）。 */
async function advanceTo(page: Page, target: Point): Promise<void> {
  const sheet = addSheet(page);
  for (;;) {
    const now = (await sasPoint(page)) as Point;
    if (now === target) return;
    if (ORDER.indexOf(now) > ORDER.indexOf(target)) throw new Error(`passed ${target} at ${now}`);
    if (now === "waiting") await devicesHook(page, "sasCompare");
    else if (now === "comparing")
      await sheet.getByRole("button", { name: "7 個とも同じ順で同じ" }).click();
    else if (now === "waiting-mac") await devicesHook(page, "sasVerify");
    else await devicesHook(page, "sasAdvance");
    await expect.poll(() => sasPoint(page)).not.toBe(now);
  }
}

/** V2: ページの最初の `completed()`（作り物が応答を保つ）が始まった通知を待つ。時刻によらず 1 回で止める。 */
async function checking(page: Page): Promise<void> {
  await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
}

/** 数だけ（ページの呼び出しと作り物の記録と今の点）。 */
async function numbers(page: Page): Promise<NumbersObserved> {
  const log = await devicesLog(page);
  const sas = await sasLog(page);
  return {
    calls: {
      sasCalls: log.sasCalls,
      finishCalls: log.finishCalls,
      aborted: log.aborted,
      abortedAtStart: log.abortedAtStart,
      completedCalls: sas.completedCalls,
    },
    sas: {
      records: sas.records,
      relay: sas.relay,
      relayCancel: sas.relayCancel,
      starts: sas.starts,
      stopped: sas.stopped,
    },
    point: (await sasPoint(page)) ?? "none",
  };
}

/** シートの中の文（alert・status）とボタン、ページの呼び出しの数、作り物の今の点。 */
async function observe(page: Page): Promise<PageObserved> {
  const sheet = addSheet(page);
  const open = (await sheet.count()) > 0;
  const texts = async (role: "alert" | "status") =>
    open ? (await sheet.getByRole(role).allInnerTexts()).map((text) => text.trim()) : [];
  return {
    sheet: open,
    alert: await texts("alert"),
    status: await texts("status"),
    buttons: open
      ? await sheet
          .getByRole("button")
          .evaluateAll((buttons) =>
            buttons.map((button) =>
              (button.getAttribute("aria-label") ?? button.textContent ?? "").trim(),
            ),
          )
      : [],
    ...(await numbers(page)),
  };
}

function expectBaseline(
  point: PagePoint,
  actual: PageObserved | NumbersObserved | SuccessObserved | LandingObserved,
): void {
  if (process.env["RIME_SAS_BASELINE_PRINT"] === "1")
    // oxlint-disable-next-line eslint/no-console -- measuring the baseline
    console.log(`BASELINE ${point} ${JSON.stringify(actual)}`);
  expect({ row: point, ...actual }).toEqual({ row: point, ...SAS_PAGE_BASELINE[point] });
}

/** 照合の試行が終わった（照合の部品の `pending` が偽になり「照合画面を閉じる」が出た）。 */
async function ended(page: Page): Promise<void> {
  await expect(addSheet(page).getByRole("button", { name: "照合画面を閉じる" })).toBeVisible();
}

test.use(iPhone);

test.describe("SAS の基準（画面の側）", () => {
  // N1・N12 の例外（docs/ui-s5-plan.md 7 章）: 成功の後の入口（「照合画面を閉じる」）と成功の文の置き場所は S5b で
  // 変わるので、固定しない。固定するのは、成功の文が一か所に一つ出ること（シートの中、閉じたら一覧の上）と、成功・
  // 再試行の数。再試行の入口は、どちらの版にもある「シートを閉じて開き直す」。
  test("N1 照合を一回、一致して成功（作り物の P0〜V2 を進める）。N12 終わった後に同じ照合コード", async ({
    page,
  }) => {
    await start(page);
    await openAdd(page);
    await begin(page);
    await advanceTo(page, "V2");
    await checking(page);
    await devicesHook(page, "complete");
    const sheet = addSheet(page);
    await expect(sheet.getByText(ADDED)).toBeVisible();
    const success = await numbers(page);
    const inSheet = await sheet.getByText(ADDED).count();
    // 照合が終わってガードが外れたので、「×」で閉じる。成功の文は一覧の上に一つだけ移る。
    await sheet.getByRole("button", { name: "閉じる", exact: true }).first().click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole("main").getByText(ADDED)).toBeVisible();
    expectBaseline("N1", {
      ...success,
      success: { inSheet, afterClose: await page.getByRole("main").getByText(ADDED).count() },
    });

    await openAdd(page);
    await begin(page);
    await devicesHook(page, "sasAdvance");
    await expect.poll(() => sasPoint(page)).toBe("P1");
    await devicesHook(page, "sasAdvance");
    await ended(page);
    expectBaseline("N12", await observe(page));
  });

  for (const [row, at] of [
    ["N2a-P0", "P0"],
    ["N2a-P1", "P1"],
    ["N2b-P2", "P2"],
  ] as const) {
    test(`${row} 準備中に照合の画面の「中止する」`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      await begin(page);
      await advanceTo(page, at);
      await expect(addSheet(page).getByText("照合の準備中です。")).toBeVisible();
      await addSheet(page).getByRole("button", { name: "中止する" }).click();
      await ended(page);
      expectBaseline(row, await observe(page));
    });
  }

  for (const [row, at, button] of [
    ["N3", "waiting", "中止する"],
    ["N4", "comparing", "違う・中止"],
    ["N5", "waiting-mac", "中止する"],
    ["N6a-V0", "V0", "中止する"],
    ["N6b-V1", "V1", "中止する"],
    ["N6c-V2", "V2", "中止する"],
  ] as const) {
    test(`${row} ${at} で照合の画面の「${button}」`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      await begin(page);
      await advanceTo(page, at);
      if (at === "V2") await checking(page);
      await addSheet(page).getByRole("button", { name: button }).click();
      if (row === "N5") {
        // N5 は数だけを比べる（4.1。文と操作の経路は S5b の新しい経路の試験で見る）。
        await expect.poll(() => sasPoint(page)).toBe("ended");
        expectBaseline(row, await numbers(page));
        return;
      }
      await ended(page);
      expectBaseline(row, await observe(page));
    });
  }

  for (const [row, at] of [
    ["N7-P0", "P0"],
    ["N7-waiting", "waiting"],
    ["N7-V0", "V0"],
    ["N7-V2", "V2"],
  ] as const) {
    test(`${row} 照合の途中に背景・「×」・Esc・下に引く（S4 の hold）`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      const sheet = await begin(page);
      await advanceTo(page, at);
      if (at === "V2") await checking(page);
      await page.mouse.click(5, 5);
      await expect(sheet.getByRole("status").filter({ hasText: HOLD })).toBeVisible();
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await page.keyboard.press("Escape");
      await dragDown(page, 140);
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(sheet).toBeVisible();
      expectBaseline(row, await observe(page));
    });
  }

  for (const [row, at] of [
    ["N8-P0", "P0"],
    ["N8-waiting", "waiting"],
    ["N8-V0", "V0"],
  ] as const) {
    test(`${row} 照合の途中に別のルートへのリンク（S4 の hold で取り消し）`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      const sheet = await begin(page);
      await advanceTo(page, at);
      await page
        .locator('nav a[href="/history"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      await expect(sheet.getByRole("status").filter({ hasText: HOLD })).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      expect(await sameDocument(page)).toBe(true);
      expectBaseline(row, await observe(page));
    });
  }

  for (const [row, at] of [
    ["N9a-P0", "P0"],
    ["N9a-P1", "P1"],
    ["N9b-P2", "P2"],
    ["N9b-waiting", "waiting"],
  ] as const) {
    test(`${row} 照合の途中で再読み込み → 開き直して同じ照合コード`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      await begin(page);
      await advanceTo(page, at);
      await page.reload();
      const sheet = addSheet(page);
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      // 最初の段階から開き直す（前の試行のことは言わない）。
      await expect(sheet.getByLabel("照合コード（カメラなし）")).toHaveValue("");
      await settled(page);
      await begin(page);
      await devicesHook(page, "sasAdvance");
      await expect.poll(() => sasPoint(page)).toBe("P1");
      await devicesHook(page, "sasAdvance");
      await expect.poll(() => sasPoint(page)).not.toBe("P1");
      if ((await sasPoint(page)) === "P2") await advanceTo(page, "waiting");
      else await ended(page);
      expectBaseline(row, await observe(page));
    });
  }

  test("N10 二つのタブで同時に照合を始める（本物の Web Lock）: 後のタブは「別のタブで…」", async ({
    page,
    context,
  }) => {
    await start(page);
    await openAdd(page);
    await begin(page);
    await advanceTo(page, "waiting");
    const later = await context.newPage();
    await start(later);
    await openAdd(later);
    await begin(later);
    await devicesHook(later, "sasAdvance");
    await ended(later);
    expectBaseline("N10-later", await observe(later));
    expectBaseline("N10-first", await observe(page));
    await later.close();
  });

  test("N11 「絵文字で照合する」を続けて二回押す: 照合は一回", async ({ page }) => {
    await start(page);
    await openAdd(page);
    const sheet = addSheet(page);
    await sheet.getByLabel("照合コード（カメラなし）").fill(SID);
    await sheet
      .getByRole("button", { name: "絵文字で照合する" })
      .evaluate((button: HTMLElement) => {
        button.click();
        button.click();
      });
    await expect.poll(() => sasPoint(page)).toBe("P0");
    await advanceTo(page, "waiting");
    expectBaseline("N11", await observe(page));
  });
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

test.describe("N13 照合の途中に R1c の着地（三つの経路）", () => {
  // 直し 2: 着いた文書の起動（作り物の `bootMs`。この窓のすべての文書に効く）を遅らせても、同じ値で通ることを
  // 確かめる（待機の文が出るのを待ってから採る。時間に頼らない）。
  for (const [route, bootMs] of (["location", "sw-navigate", "sw-message"] as const).flatMap(
    (path) => [0, 500, 2500].map((ms) => [path, ms] as const),
  )) {
    const delayed = bootMs === 0 ? "" : `（起動を ${bootMs} ms 遅らせる）`;
    test(`N13-${route} 照合中（waiting）でも止まらず確認ページへ着地する${delayed}`, async ({
      page,
    }) => {
      await useHarnessApp(page, { phase: "ready", devices: true, sas: "staged", bootMs });
      const worker = await controlled(page);
      await page.goto("/devices");
      await expect
        .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
        .toBe(true);
      await markDocument(page);
      await openAdd(page);
      await begin(page);
      await advanceTo(page, "waiting");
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
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      // 照合の試行の signal が止まった（文書が替わっても、同じタブの `sessionStorage` の記録で数える。着いた文書の
      // 作り物の起動を待たずに読む）。
      const ledger = () =>
        page.evaluate(
          () =>
            JSON.parse(sessionStorage.getItem("rimeUiHarnessSasLedger") ?? "{}") as {
              records?: number;
              stopped?: number;
            },
        );
      await expect.poll(async () => (await ledger()).stopped).toBe(1);
      // 確認ページの DOM を確かめる（前の追加のシートが残っていない）。前の文書の呼び出しの数は、着いた文書からは
      // 取れないので、N13 の基準に入れない。
      await expect(page.getByRole("heading", { level: 1, name: "つなぐ許可の確認" })).toBeVisible();
      // 着いた文書の起動が済み、確認の待機の文が実際に出てから採る（直し 2。起動中は「読み込んでいます…」）。
      await expect(page.getByText("この端末で確認が始まるのを待っています。")).toBeVisible();
      expectBaseline(`N13-${route}`, {
        confirmHeading: await page
          .getByRole("heading", { level: 1, name: "つなぐ許可の確認" })
          .count(),
        confirmWaiting: await page.getByText("この端末で確認が始まるのを待っています。").count(),
        addSheet: await addSheet(page).count(),
        sheets: await page.locator("dialog.sheet").count(),
        alertdialogs: await page.getByRole("alertdialog").count(),
        dialogs,
        sameDocument: await sameDocument(page),
        records: (await ledger()).records ?? 0,
        stopped: (await ledger()).stopped ?? 0,
      });
    });
  }
});
