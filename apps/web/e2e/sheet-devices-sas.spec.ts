/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 追加のシートの中の D1 の照合（docs/ui-sheets.md 6.3 の UI-S5 のゲート、docs/ui-s5-plan.md 8.4）。S4 の試験を S5b の
// 形に広げた: 照合の途中は、背景・引くは理由の一行、「×」・Esc・戻る・アプリの中のリンク・シートの中の明示のボタンは
// 確かめの窓（4.3 の契約 1・5）。「違う・中止」だけは確かめずに止まる。成功の最後の表示（7 章）。ほかの試験（失敗の文、
// 再読み込み、直リンク、R1c）は S4 のまま通す。
//
// S4 の「途中は閉じず、照合の部品を外さない」（hold）は、S5b で「背景・引くは理由の一行、『×』・Esc・戻る・リンクは
// 確かめの窓」に書き換えた（docs/ui-s5-plan.md 3 章の意味の変更）。リンクの処理は、確かめの窓が出たのを見てから
// 進める（L123: 前の形は取り消しを見ずに照合を終え、後から来たリンクの処理で /history へ移ることがあった）。
import { expect, test, type Locator, type Page, type Worker } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  dragDown,
  expectNoBodyLock,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  sasPhase,
  sasPoint,
  settled,
  useHarnessApp,
} from "./real-entry.ts";
import { confirmQuery, controlled } from "./support.ts";
import {
  advanceTo,
  begin,
  BODY_COMPARING,
  BODY_PREPARING,
  clickTab,
  closeStopped,
  confirmWindow,
  expectWindow,
  listLine,
  openAdd as openStaged,
  REASON_BEFORE,
  REASON_VERIFIED,
  start as startStaged,
  stopVerified,
  TEXT,
  type Point,
} from "./devices-sas-support.ts";

const TITLE = "端末を追加";
/** 照合コードの例（作った例）と、それが指す sid。 */
const CODE = "31415926";
const SID = "24fed5b38c0a0f0abb95a06382ef525c";
const ADDED = "端末が追加されました。";
const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

function addSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

async function start(page: Page, path = "/devices"): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await markDocument(page);
}

async function openAdd(page: Page): Promise<void> {
  await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
  await expect(addSheet(page)).toBeVisible();
  await settled(page);
}

async function startSas(page: Page): Promise<Locator> {
  const sheet = addSheet(page);
  await sheet.getByLabel("照合コード（8 桁の数字）").fill(CODE);
  await sheet.getByRole("button", { name: "絵文字で照合する" }).click();
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toBeVisible();
  return sheet;
}

/** 確かめの窓の「戻る」側を押し、窓が閉じるのを待つ。 */
async function stay(page: Page, name: string): Promise<void> {
  const window = page.getByRole("alertdialog");
  await window.getByRole("button", { name, exact: true }).click();
  await expect(window).toHaveCount(0);
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`追加のシートの中の照合（${label}）`, () => {
    test.use(device);

    test("照合の途中は、背景・引くは理由の一行、「×」・Esc・戻る・リンクは確かめの窓で、「続ける」なら試行は続く。一致して照合済みになると、成功の文が照合の欄に見え、焦点がある", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      await openAdd(page);
      const sheet = await startSas(page);
      // 照合コードは URL・履歴に入れない（3.1）。
      const state = await page.evaluate(() => JSON.stringify(history.state));
      for (const kept of [CODE, SID]) {
        expect(page.url()).not.toContain(kept);
        expect(state).not.toContain(kept);
      }
      await expect(sheet.getByText("相手の端末の応答を待っています…")).toBeVisible();
      // 背景: 理由の一行だけ（止めない）。
      await page.mouse.click(5, 5);
      await expect(sheet.getByRole("status").filter({ hasText: REASON_BEFORE })).toBeVisible();
      // 「×」（照合中は「中止」）・Esc・戻る: 確かめの窓。「照合を続ける」で戻り、試行は続く。
      await sheet.getByRole("button", { name: "中止", exact: true }).click();
      await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
        "照合を続ける",
        "中止して閉じる",
      ]);
      await stay(page, "照合を続ける");
      await page.keyboard.press("Escape");
      await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
        "照合を続ける",
        "中止して閉じる",
      ]);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
        "照合を続ける",
        "中止して閉じる",
      ]);
      await stay(page, "照合を続ける");
      if (label !== "PC") {
        await dragDown(page, 140);
        await expect(sheet.getByRole("status").filter({ hasText: REASON_BEFORE })).toBeVisible();
      }
      // アプリの中のリンク: 取り消して確かめの窓。窓が出たのを見てから選ぶ（L123）。
      await clickTab(page, "/history");
      await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
        "照合を続ける",
        "中止して閉じる",
      ]);
      await stay(page, "照合を続ける");
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expect(sheet).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
      // 相手の応答が来て、絵文字の比べ合いに進む（段階が変わっても試行は同じ）。
      await devicesHook(page, "sasCompare");
      await expect(sheet.getByRole("button", { name: "7 個とも同じ順で同じ" })).toBeVisible();
      await sheet.getByRole("button", { name: "7 個とも同じ順で同じ" }).click();
      await expect(
        sheet.getByText("この端末では「同じ」を選びました。相手の端末の確認を待っています…"),
      ).toBeVisible();
      await devicesHook(page, "sasVerify");
      // 成功の最後の表示（7 章）: 照合の欄の見出しのすぐ下に成功の文、画面の中に見え、焦点がある。「照合画面を閉じる」は
      // 出さない。シートの上の方の通知には出さない（一か所だけ）。
      const success = sheet.getByRole("region", { name: "絵文字で照合する" }).getByText(ADDED);
      await expect(success).toBeVisible();
      await expect(success).toBeInViewport();
      await expect(success).toBeFocused();
      await expect(sheet.getByText(ADDED)).toHaveCount(1);
      await expect(sheet.getByRole("button", { name: "照合画面を閉じる" })).toHaveCount(0);
      await expect(sheet.getByText(REASON_BEFORE)).toHaveCount(0);
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
      // 試行が終わったのでガードは外れた。成功の後の「閉じる」でシートを閉じ、成功の文は一覧の上に一つだけ移る。
      await sheet
        .getByRole("region", { name: "絵文字で照合する" })
        .getByRole("button", { name: "閉じる", exact: true })
        .click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByRole("main").getByText(ADDED)).toHaveCount(1);
      await expectNoBodyLock(page);
      expect(await sameDocument(page)).toBe(true);
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
    });

    test("失敗の理由は今の文のまま。「違う・中止」は確かめずに止まり、終わったら閉じられる", async ({
      page,
    }) => {
      await start(page);
      await openAdd(page);
      let sheet = await startSas(page);
      await devicesHook(page, "sasCompare");
      await expect.poll(() => sasPhase(page)).toBe("comparing");
      await devicesHook(page, "sasFail", "expired");
      await expect(
        sheet.getByText("10 分が過ぎました。最初からやり直してください。"),
      ).toBeVisible();
      await sheet.getByRole("button", { name: "照合画面を閉じる" }).click();
      await expect(sheet.getByLabel("照合コード（8 桁の数字）")).toBeVisible();

      sheet = await startSas(page);
      await devicesHook(page, "sasCompare");
      await sheet.getByRole("button", { name: "違う・中止" }).click();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(sheet.getByText("この端末で中止しました。")).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 2, abortedAtStart: 0 });
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      // 閉じたら最初の段階に戻す（照合の画面も照合コードも残さない）。
      await openAdd(page);
      await expect(addSheet(page).getByLabel("照合コード（8 桁の数字）")).toHaveValue("");
    });
  });
}

// 段階 × 入力元の表（docs/ui-s5-plan.md 2.3・8.4、6.3 の S5 のゲート）。照合の段階の作り物で観測の点ごとに止め、
// 背景（理由の一行）・「×」・Esc・戻る（確かめの窓で「続ける」）・明示のボタン（確かめの窓で実行）の順に押す。
// 閉じたあとの一覧の上の文は、2.4（照合の前）・2.5（照合済み）で確かめた文。
const STAGES: {
  point: Point;
  stage: string;
  verified: boolean;
  /** シートの中の明示のボタン（`comparing` は「違う・中止」だけなので、「×」で実行する）。 */
  explicit: string | undefined;
  after: string;
  /** 実行で試行の signal が止まるか（照合の前の `reject()` は止めない）。 */
  aborts: boolean;
}[] = [
  {
    point: "P0",
    stage: "準備中",
    verified: false,
    explicit: "中止する",
    after: TEXT.stopped,
    aborts: true,
  },
  {
    point: "waiting",
    stage: "相手の応答待ち",
    verified: false,
    explicit: "中止する",
    after: TEXT.stopped,
    aborts: false,
  },
  {
    point: "comparing",
    stage: "絵文字",
    verified: false,
    explicit: undefined,
    after: TEXT.stopped,
    aborts: false,
  },
  {
    point: "waiting-mac",
    stage: "「同じ」の後",
    verified: false,
    explicit: "中止する",
    after: TEXT.stopped,
    aborts: false,
  },
  {
    point: "V0",
    stage: "照合済み",
    verified: true,
    explicit: "中止する",
    after: TEXT.absent,
    aborts: true,
  },
  {
    point: "V2",
    stage: "完了待ち",
    verified: true,
    explicit: "中止する",
    after: TEXT.peerActive,
    aborts: true,
  },
];

test.describe("段階ごとの閉じ方と文（S5b）", () => {
  test.use(iPhone);

  for (const row of STAGES) {
    test(`${row.stage}（${row.point}）: ${row.verified ? "閉じる手段なし（背景・引く・Esc・戻るは理由の一行だけ）、" : "背景・引くは理由の一行、「×」・Esc・戻るは確かめの窓、"}${row.explicit ?? "「×」"}で実行して一覧の上に確かめた文`, async ({
      page,
    }) => {
      await startStaged(page);
      const sheet = await openStaged(page);
      await begin(page);
      await advanceTo(page, row.point);
      if (row.point === "V2")
        await expect
          .poll(
            async () =>
              (
                await page.evaluate(() => {
                  const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
                  return (
                    hooks["devices"] as { sasLog: () => { completedCalls: number } }
                  ).sasLog();
                })
              ).completedCalls,
          )
          .toBe(1);
      if (row.verified) {
        // 進行中（照合済み・完了待ち）は閉じない（docs/ui-sheets.md 4.1 の `lock`）: 閉じる手段を出さず、背景・引く・Esc・
        // 戻る・アプリの中の遷移は理由の一行だけ（確かめの窓なし）。出口は「中止する」だけで、止めてもシートは閉じない。
        await expect(sheet.locator(".sheet-close")).toHaveCount(0);
        await expect(sheet.getByRole("button", { name: "閉じる…" })).toHaveCount(0);
        await page.mouse.click(5, 5);
        const status = sheet.getByRole("status").filter({ hasText: REASON_VERIFIED });
        await expect(status).toBeVisible();
        await dragDown(page, 140);
        await expect(sheet).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(confirmWindow(page)).toHaveCount(0);
        await expect(sheet).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
        await expect(confirmWindow(page)).toHaveCount(0);
        await expect(sheet).toBeVisible();
        await expect(status).toBeVisible();
        expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
        expect(await sasPoint(page)).toBe(row.point);
        await stopVerified(page);
        await expect(sheet.getByText("追加の手順を止めました。")).toBeVisible();
        await closeStopped(page);
        await expect(listLine(page, row.after)).toBeVisible();
        await expect(page.getByRole("main").getByText(row.after)).toHaveCount(1);
        expect((await devicesLog(page)).aborted).toBe(1);
        // 照合済みで止めたときは、照合の前の「中止しました」を言わない（L73・L99）。
        await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
        expect(await sameDocument(page)).toBe(true);
        return;
      }
      const title = "照合を中止しますか？";
      const body = row.point === "P0" ? BODY_PREPARING : BODY_COMPARING;
      const buttons: [string, string] = ["照合を続ける", "中止して閉じる"];
      const close = sheet.getByRole("button", { name: "中止", exact: true }).first();
      // 背景・下に引く: 理由の一行だけ。
      await page.mouse.click(5, 5);
      const reason = REASON_BEFORE;
      await expect(sheet.getByRole("status").filter({ hasText: reason })).toBeVisible();
      await dragDown(page, 140);
      await expect(sheet).toBeVisible();
      // 「×」・Esc・戻る: 確かめの窓（「続ける」なら閉じず、試行は続く）。
      await close.click();
      await expectWindow(page, title, body, buttons);
      await stay(page, buttons[0]);
      await page.keyboard.press("Escape");
      await expectWindow(page, title, body, buttons);
      await stay(page, buttons[0]);
      await page.goBack();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expectWindow(page, title, body, buttons);
      await stay(page, buttons[0]);
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
      expect(await sasPoint(page)).toBe(row.point);
      // 明示のボタン（照合済みは「閉じる…」。L99）で確かめの窓 → 実行。
      if (row.explicit === undefined) await close.click();
      else
        await sheet
          .getByRole("region", { name: "絵文字で照合する" })
          .getByRole("button", { name: row.explicit, exact: true })
          .or(sheet.getByRole("button", { name: "中止する", exact: true }))
          .first()
          .click();
      await expectWindow(page, title, body, buttons);
      await page.getByRole("alertdialog").getByRole("button", { name: buttons[1] }).click();
      await expect(sheet).toHaveCount(0);
      await expect(listLine(page, row.after)).toBeVisible();
      // 一か所だけ: 中止・確かめの文は一覧の上に一つ。
      await expect(page.getByRole("main").getByText(row.after)).toHaveCount(1);
      expect(await sasPoint(page)).toBe("ended");
      expect((await devicesLog(page)).aborted).toBe(row.aborts ? 1 : 0);
      // 照合済みの「閉じる…」では、照合の前の「中止しました」を言わない（L73・L99）。
      if (row.verified) await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
      expect(await sameDocument(page)).toBe(true);
    });
  }

  test("照合済みで別のルートへ移ろうとしても、確かめの窓は出さず取り消して理由の一行だけを出す（閉じない）", async ({
    page,
  }) => {
    await startStaged(page);
    const sheet = await openStaged(page);
    await begin(page);
    await advanceTo(page, "V0");
    await clickTab(page, "/history");
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(sheet.getByRole("status").filter({ hasText: REASON_VERIFIED })).toBeVisible();
    await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
    await expect(sheet).toBeVisible();
    expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
    expect(await sameDocument(page)).toBe(true);
  });
});

test.describe("追加のシートの再読み込み・直リンク（3.3）", () => {
  test.use(iPhone);

  test("再読み込みで最初の段階から開き直す。前の試行のことは言わず、照合・準備を自動で始めない", async ({
    page,
  }) => {
    await start(page);
    await openAdd(page);
    await addSheet(page).getByLabel("招待コード").fill("rime-pair:harness-invite-value");
    await addSheet(page).getByRole("button", { name: "追加する", exact: true }).click();
    await expect(addSheet(page).getByText("追加の準備中です。")).toBeVisible();
    await page.reload();
    const sheet = addSheet(page);
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
    await expect(sheet.getByLabel("招待コード")).toHaveValue("");
    await expect(sheet.getByText("追加の準備中です。")).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    expect(await devicesLog(page)).toMatchObject({ addCalls: 0, sasCalls: 0 });
    // 再読み込みの後（印なし）は置き換えで閉じる。
    const before = await page.evaluate(() => history.length);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page).toHaveURL(/\/devices$/u);
    expect(await page.evaluate(() => history.length)).toBe(before);
  });

  test("未登録で起動を終えたら、置き換えで外して一行出す", async ({ page }) => {
    await useHarnessApp(page, { phase: "none" });
    await page.goto("/devices?sheet=add");
    await expect(page).toHaveURL(/\/devices$/u);
    await expect(page.getByText("この画面は開けませんでした。")).toBeVisible();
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

function countDialogs(page: Page): () => number {
  let dialogs = 0;
  page.on("dialog", (prompt) => {
    dialogs += 1;
    void prompt.dismiss();
  });
  return () => dialogs;
}

/** 端末のページで追加のシートを開き、完了待ち（ガード中）にする。 */
async function waiting(page: Page, controlledBySw = true): Promise<void> {
  await page.goto("/devices");
  if (controlledBySw)
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
  await openAdd(page);
  await addSheet(page).getByLabel("招待コード").fill("rime-pair:harness-invite-value");
  await addSheet(page).getByRole("button", { name: "追加する", exact: true }).click();
  await devicesHook(page, "ready");
  await expect(addSheet(page).getByRole("button", { name: "閉じる…" })).toBeVisible();
}

test.describe("完了待ちの追加のシートを開いた端末のページへの着地（R1c）", () => {
  test.use(iPhone);

  test("通知の URL（/#approve&…）を直接開いても、確かめの窓で止まらず確認ページへ着地する", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    await controlled(page);
    await waiting(page);
    const dialogs = countDialogs(page);
    await page.evaluate((query) => {
      location.href = `/#approve&${query}`;
    }, confirmQuery);
    await expect(page).toHaveURL(confirmPage);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(dialogs()).toBe(0);
  });

  test("SW の WindowClient.navigate() の着地は止まらない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    const worker = await controlled(page);
    await waiting(page);
    const dialogs = countDialogs(page);
    await workerNavigate(worker, `/#approve&${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    expect(dialogs()).toBe(0);
  });

  test("SW の移動の頼み（rime.navigate）の着地は止まらない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", devices: true });
    const worker = await controlled(page);
    await waiting(page);
    const dialogs = countDialogs(page);
    await workerMessage(worker, `/confirm?${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(dialogs()).toBe(0);
  });
});

// 後送りの「逆の順」（閉じる確定の `history.back()` を出したあとに、文書の遷移が始まる）を、端末の追加のシートでも
// 確かめる。完了待ちの「閉じますか？」で「閉じる」を押した直後に通知の URL へ移っても、着地は取り消されない。
for (const delay of [0, 30]) {
  test(`完了待ちを閉じる確定の戻るの ${delay} ms 後に始まった着地（/#approve&…）も、確認ページへ着く`, async ({
    page,
  }) => {
    await page.setViewportSize(iPhone.viewport);
    await useHarnessApp(page, { phase: "ready", devices: true });
    await page.goto("/settings");
    await waiting(page, false);
    await addSheet(page).getByRole("button", { name: "閉じる…" }).click();
    await expect(page.getByRole("alertdialog", { name: "閉じますか？" })).toBeVisible();
    await page.evaluate(
      ([query, wait]) => {
        const leave = [
          ...document.querySelectorAll<HTMLButtonElement>("dialog.confirm-window button"),
        ].find((button) => button.textContent?.trim() === "閉じる");
        leave?.click();
        setTimeout(() => {
          location.href = `/#approve&${query}`;
        }, wait);
      },
      [confirmQuery, delay] as const,
    );
    await expect(page).toHaveURL(confirmPage);
  });
}
