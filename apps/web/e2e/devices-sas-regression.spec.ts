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
//
// UI-S5b（docs/ui-s5-plan.md 11.2 の S5b）: 「S5 で変わる」行（N2a・N2b・N3・N5・N6a〜c・N7・N8）は、操作の経路を
// 確かめの窓に替え、文の期待を S5b の値にした。S5a の値は `SAS_PAGE_BASELINE_S5A` にそのまま残し、各数（calls・sas）が
// S5a 以下であることを同じ試験の中で比べる（`expectNotAbove`）。画面の側の `starts` などの sas の数は作り物をどこまで
// 進めたかの数で、製品の要求の数ではない（L125 の 1）。要求の数は流れの側（`sas-stop.integration.spec.ts`）で比べる。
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
  SAS_PAGE_BASELINE_S5A,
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
const REASON_BEFORE = "照合中は、下に引いても外を押しても閉じません。";
const REASON_VERIFIED =
  "追加を進めている間は、閉じられません。止めるときは「中止する」を押してください。";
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
  await sheet.getByLabel("照合コード（8 桁の数字）").fill(SID.toUpperCase());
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

/**
 * シートの中の文（alert・status）とボタン、ページの呼び出しの数、作り物の今の点。シートが閉じていれば（S5b の
 * 確かめて閉じた行）、一覧の上の文（`list`。main の alert・status）も読む。
 */
async function observe(page: Page): Promise<PageObserved> {
  const sheet = addSheet(page);
  const open = (await sheet.count()) > 0;
  const texts = async (role: "alert" | "status") =>
    open ? (await sheet.getByRole(role).allInnerTexts()).map((text) => text.trim()) : [];
  const list = open
    ? undefined
    : (await page.getByRole("main").locator("[role=alert], [role=status]").allInnerTexts()).map(
        (text) => text.trim(),
      );
  return {
    ...(list !== undefined && { list }),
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
  expectNotAbove(point, actual);
}

/** 各数（calls・sas）が S5a の値以下（docs/ui-s5-plan.md 4.1・11.2 の S5b）。 */
function expectNotAbove(
  point: PagePoint,
  actual: PageObserved | NumbersObserved | SuccessObserved | LandingObserved,
): void {
  const before = SAS_PAGE_BASELINE_S5A[point];
  if (!("calls" in actual) || !("calls" in before)) return;
  for (const group of ["calls", "sas"] as const)
    for (const [key, value] of Object.entries(actual[group]))
      expect(value, `${point} ${group}.${key}`).toBeLessThanOrEqual(
        (before[group] as Record<string, number>)[key] ?? Number.NaN,
      );
}

/** 確かめの窓（題と本文）を確かめてから、`choice` を押す。 */
async function answer(page: Page, title: string, body: string, choice: string): Promise<void> {
  const window = page.getByRole("alertdialog");
  await expect(window).toBeVisible();
  await expect(window).toHaveAccessibleName(title);
  await expect(window).toHaveAccessibleDescription(body);
  await window.getByRole("button", { name: choice, exact: true }).click();
  await expect(window).toHaveCount(0);
}

const BODY_PREPARING =
  "中止すると、この照合は続けられません。この端末からは追加を進めません。入力した照合コードは、もう使えないことがあります。追加し直すときは、新しい照合コードから始めます。";
const BODY_COMPARING =
  "中止すると、この照合は続けられません。この端末からは追加を進めません。追加し直すときは、新しい照合コードから始めます。";
const BODY_VERIFIED =
  "照合は済み、この端末で追加を進めています。中止すると、この端末は追加の手順と完了の待機をやめます。ここまでに送った分で追加が済むことがあります。追加が済んだかは、止めたあと一覧を読み直して確かめます。";

/** S5b: シートが閉じ、一覧の上に文が出るのを待つ。 */
async function closedWith(page: Page, text: string): Promise<void> {
  await expect(addSheet(page)).toHaveCount(0);
  await expect(page.getByRole("main").getByText(text, { exact: true })).toBeVisible();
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
      // S5b: 照合の画面の「中止する」は確かめの窓を通る。文は閉じた後の一覧の上（2.4）。
      await addSheet(page).getByRole("button", { name: "中止する" }).click();
      await answer(page, "照合を中止しますか？", BODY_PREPARING, "中止して閉じる");
      await closedWith(page, "照合を中止しました。この端末からは追加を進めていません。");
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
      // 照合の欄の中のボタン（照合済みは進行中なので「閉じる…」は無く、「中止する」だけ）。
      await addSheet(page)
        .getByRole("region", { name: "絵文字で照合する" })
        .getByRole("button", { name: button })
        .click();
      if (row === "N4") {
        // 「違う・中止」は確かめずに止まる（変わらない）。
        await ended(page);
        expectBaseline(row, await observe(page));
        return;
      }
      // S5b: 確かめの窓を通る。照合済みは進行中のロック: 止めてもシートは閉じず、止めたことが確かめられてから閉じる。
      const verified = at.startsWith("V");
      await answer(
        page,
        verified ? "追加を中止しますか？" : "照合を中止しますか？",
        verified ? BODY_VERIFIED : BODY_COMPARING,
        verified ? "中止する" : "中止して閉じる",
      );
      if (verified) {
        await expect.poll(() => sasPoint(page)).toBe("ended");
        await addSheet(page).locator(".sheet-close").click();
      }
      if (row === "N5") {
        // N5 は数だけを比べる（4.1。文と操作の経路は S5b の新しい経路の試験で見る）。
        await expect.poll(() => sasPoint(page)).toBe("ended");
        expectBaseline(row, await numbers(page));
        return;
      }
      await closedWith(
        page,
        at === "V2"
          ? "一覧ではこの端末が有効です。この操作で追加が済んだかは確かめられていません。"
          : verified
            ? "追加が済んだかは、まだ確かめられていません。"
            : "照合を中止しました。この端末からは追加を進めていません。",
      );
      expectBaseline(row, await observe(page));
    });
  }

  for (const [row, at] of [
    ["N7-P0", "P0"],
    ["N7-waiting", "waiting"],
    ["N7-V0", "V0"],
    ["N7-V2", "V2"],
  ] as const) {
    test(`${row} 照合の途中に背景・「×」・Esc・下に引く`, async ({ page }) => {
      await start(page);
      await openAdd(page);
      const sheet = await begin(page);
      await advanceTo(page, at);
      if (at === "V2") await checking(page);
      // S5b: 背景・引くは理由の一行（止めない）。「×」・Esc は確かめの窓で、「続ける」なら signal は止まらない。
      const verified = at.startsWith("V");
      const reason = verified ? REASON_VERIFIED : REASON_BEFORE;
      const [title, body, stay] = verified
        ? (["追加を中止しますか？", BODY_VERIFIED, "追加を続ける"] as const)
        : ([
            "照合を中止しますか？",
            at === "P0" ? BODY_PREPARING : BODY_COMPARING,
            "照合を続ける",
          ] as const);
      await page.mouse.click(5, 5);
      await expect(sheet.getByRole("status").filter({ hasText: reason })).toBeVisible();
      if (verified) {
        // ロック: 「×」は描かない。Esc は確かめの窓なしの理由の一行。出口は「中止する」の確かめの窓だけ。
        await expect(sheet.locator(".sheet-close")).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        await sheet
          .getByRole("region", { name: "絵文字で照合する" })
          .getByRole("button", { name: "中止する", exact: true })
          .click();
      } else {
        await sheet.getByRole("button", { name: "中止", exact: true }).first().click();
      }
      await answer(page, title, body, stay);
      if (!verified) {
        await page.keyboard.press("Escape");
        await answer(page, title, body, stay);
      }
      await dragDown(page, 140);
      await expect(sheet.getByRole("status").filter({ hasText: reason })).toBeVisible();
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
    test(`${row} 照合の途中に別のルートへのリンク`, async ({ page }) => {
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
      // S5b: 取り消して確かめの窓。「続ける」なら移らず、signal は止まらない。照合済みは進行中のロックなので、
      // 窓は出さず取り消して理由の一行だけを出す。
      if (at === "V0")
        await expect(sheet.getByRole("status").filter({ hasText: REASON_VERIFIED })).toBeVisible();
      else
        await answer(
          page,
          "照合を中止しますか？",
          at === "P0" ? BODY_PREPARING : BODY_COMPARING,
          "照合を続ける",
        );
      await expect(sheet).toBeVisible();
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
      await expect(sheet.getByLabel("照合コード（8 桁の数字）")).toHaveValue("");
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

  test("N10 二つのタブで同時に照合を始める（本物の Web Lock）: 後のタブは「この端末で、別の追加や登録の準備がまだ終わっていません。…」", async ({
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
    await sheet.getByLabel("照合コード（8 桁の数字）").fill(SID);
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
