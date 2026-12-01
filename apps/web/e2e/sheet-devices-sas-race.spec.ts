/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- Playwright の試験: 競合の順ごとに一つの流れを順に書く */
// 追加のシートの D1 の照合の競合（docs/ui-s5-plan.md 8.4 の `sheet-devices-sas-race.spec.ts`、6.3 の S5 のゲート、直し 1
// の F1〜F4、直し 2 の R1・R3）。照合の段階の作り物（`sas: "staged"`）で、確かめの窓・積み直し・終端・`run` の返りの
// 順を試験が決める。
import { expect, test, type Page } from "@playwright/test";
import { devicesHook, devicesLog, iPhone, sameDocument, sasLog, sasPoint } from "./real-entry.ts";
import {
  addSheet,
  advanceTo,
  begin,
  BODY_COMPARING,
  BODY_VERIFIED,
  confirmWindow,
  expectWindow,
  listLine,
  openAdd,
  restackHook,
  start,
  TEXT,
} from "./devices-sas-support.ts";

test.use(iPhone);

async function stopButton(page: Page): Promise<void> {
  await addSheet(page)
    .getByRole("region", { name: "絵文字で照合する" })
    .getByRole("button", { name: "中止する" })
    .click();
}

test("waiting-mac の確かめの窓を出した直後に照合済みへ進む: 窓は閉じて選び直し、中止の文を出さず、照合済みの窓を出し直せる", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting-mac");
  await stopButton(page);
  await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
    "照合を続ける",
    "中止して閉じる",
  ]);
  await devicesHook(page, "sasVerify");
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(sheet.getByRole("status").filter({ hasText: TEXT.changed })).toBeVisible();
  await expect(
    sheet.getByText("この端末で絵文字の照合を確認しました。端末の追加を続けています…"),
  ).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
  expect((await sasLog(page)).relayCancel).toBe(0);
  // 照合済みの窓（題と文は L99 の「閉じますか？」）を出し直せる。
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await expectWindow(page, "追加の途中で閉じますか？", BODY_VERIFIED, ["シートに戻る", "閉じる"]);
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(listLine(page, TEXT.absent)).toBeVisible();
  await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
});

for (const reason of ["expired", "relay-rejected"] as const) {
  test(`止めた要求と同時に ${reason} で終わる: 中止の文ではなく、その理由の文`, async ({
    page,
  }) => {
    await start(page);
    const sheet = await openAdd(page);
    await begin(page);
    await advanceTo(page, "comparing");
    // 結果が先に決まっていた形: `reject()` は呼び出しの中で終わらず、次の機会にその理由で終わる。
    await devicesHook(page, "sasRaceReject", reason);
    await sheet.getByRole("button", { name: "中止", exact: true }).click();
    await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(
      listLine(
        page,
        reason === "expired"
          ? "10 分が過ぎました。最初からやり直してください。"
          : "中継に受け付けられませんでした。最初からやり直してください。",
      ),
    ).toBeVisible();
    await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
  });
}

test("止めた後に照合済みへ進む: 中止の文を出さず、照合済みの扱い（この端末の追加の手順を止め、一覧で確かめる）", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting-mac");
  await devicesHook(page, "sasRaceReject", "verified");
  await stopButton(page);
  await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => sasPoint(page)).toBe("ended");
  await expect(listLine(page, TEXT.absent)).toBeVisible();
  await expect(listLine(page, TEXT.stopped)).toHaveCount(0);
  // 照合済みに進んだ後は、照合済みの行の実行（試行の signal を止める）。
  expect(await devicesLog(page)).toMatchObject({ aborted: 1 });
});

test("前の試行の遅れた読み直しは、新しい試行の表示に出ない", async ({ page }) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V0");
  await devicesHook(page, "sasRecheck", "hold");
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(listLine(page, TEXT.checking)).toBeVisible();
  // 前の試行の `run` は返った（読み直しだけが保留）。新しい試行を始めると、前の文は一覧から消える。
  await expect.poll(async () => (await devicesLog(page)).readCalls).toBe(1);
  await openAdd(page);
  await begin(page, "12".repeat(16));
  await devicesHook(page, "sasRecheck", "added");
  await devicesHook(page, "sasReleaseRecheck");
  await addSheet(page).getByRole("button", { name: "中止する" }).click();
  await confirmWindow(page).getByRole("button", { name: "中止して閉じる" }).click();
  await expect(addSheet(page)).toHaveCount(0);
  await expect(listLine(page, TEXT.stopped)).toBeVisible();
  await expect(listLine(page, TEXT.addedConfirmed)).toHaveCount(0);
  await expect(listLine(page, TEXT.checking)).toHaveCount(0);
});

test("Esc を間を置かず 2 回: 窓は一つだけで、2 回目で閉じる（止めない）", async ({ page }) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(sheet).toBeVisible();
  expect(await sasPoint(page)).toBe("waiting");
  expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
  expect((await sasLog(page)).relayCancel).toBe(0);
});

for (const change of ["verified", "ended"] as const) {
  test(`F1: 拒否した戻るの積み直しの保留中に${change === "verified" ? "照合済みへ進む" : "試行が終わる"}: 窓を出さず、選び直しの一行と見出しの焦点`, async ({
    page,
  }) => {
    await start(page);
    const sheet = await openAdd(page);
    await begin(page);
    await advanceTo(page, "waiting-mac");
    await restackHook(page, "pauseSheetRestack");
    await page.goBack();
    await expect.poll(() => restackHook(page, "sheetRestacks")).toBe(1);
    await expect(confirmWindow(page)).toHaveCount(0);
    if (change === "verified") await devicesHook(page, "sasVerify");
    else await devicesHook(page, "sasFail", "relay-closed");
    await restackHook(page, "resumeSheetRestack");
    await expect(sheet.getByRole("status").filter({ hasText: TEXT.changed })).toBeVisible();
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(sheet.getByRole("heading", { name: "端末を追加" })).toBeFocused();
    await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
    expect(await devicesLog(page)).toMatchObject({ aborted: 0 });
    expect(await sameDocument(page)).toBe(true);
  });
}

test("F1: 積み直しの間に段階が変わらなければ、今のとおり確かめの窓", async ({ page }) => {
  await start(page);
  await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await restackHook(page, "pauseSheetRestack");
  await page.goBack();
  await expect.poll(() => restackHook(page, "sheetRestacks")).toBe(1);
  await restackHook(page, "resumeSheetRestack");
  await expectWindow(page, "照合を中止しますか？", BODY_COMPARING, [
    "照合を続ける",
    "中止して閉じる",
  ]);
});

test("R3: 失敗の終端の後、後片付けの保留中は「照合画面を閉じる」を出さず、閉じて開き直しても始められない。返ると戻る", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "waiting");
  await devicesHook(page, "sasHoldEnd");
  await devicesHook(page, "sasFail", "expired");
  await expect(sheet.getByText("10 分が過ぎました。最初からやり直してください。")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "照合画面を閉じる" })).toHaveCount(0);
  // F2: 終端の後・`run` が返る前の「×」は、確かめずに閉じる（ガードは外れた）。
  await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(sheet).toHaveCount(0);
  // 照合の前の失敗の理由は、シートの中だけ（閉じたら出さない）。
  await expect(
    page.getByRole("main").getByText("10 分が過ぎました。最初からやり直してください。"),
  ).toHaveCount(0);
  const again = await openAdd(page);
  await expect(again.getByText(TEXT.waitStopping)).toBeVisible();
  await again.getByLabel("照合コード（8 桁の数字）").fill("34".repeat(16));
  await expect(again.getByRole("button", { name: "絵文字で照合する" })).toBeDisabled();
  await expect(again.getByRole("button", { name: "追加する", exact: true })).toBeDisabled();
  // 開始の関数の入口でも抑止する（ボタンの無効だけに頼らない）。
  await again.getByLabel("照合コード（32 桁の英数字）").evaluate((input: HTMLInputElement) => {
    input.form?.requestSubmit();
  });
  expect(await devicesLog(page)).toMatchObject({ sasCalls: 1 });
  await devicesHook(page, "sasReleaseEnd");
  await expect(again.getByText(TEXT.waitStopping)).toHaveCount(0);
  await expect(again.getByRole("button", { name: "絵文字で照合する" })).toBeEnabled();
});

test("照合済みで閉じた試行の精算中は「前の追加の手順を止めています。」で抑止し、返ると読み直しの文", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V0");
  await devicesHook(page, "sasHoldEnd");
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(listLine(page, TEXT.checking)).toBeVisible();
  const again = await openAdd(page);
  // 開き直しは入力の段階から。前の試行のガードは載らない（「×」で閉じられる）。
  await expect(again.getByText(TEXT.waitAdding)).toBeVisible();
  await expect(again.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
  await again.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(again).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ readCalls: 0 });
  await devicesHook(page, "sasReleaseEnd");
  await expect(listLine(page, TEXT.absent)).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ readCalls: 1 });
});

test("11.2: 表示のための取り直しだけが別のアカウントを返すと、一覧を置き換えず「追加された」とも言わない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V2");
  await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
  await devicesHook(page, "sasRecheck", "added");
  await devicesHook(page, "sasDisplayMismatch", "1");
  const rows = await page.getByRole("main").getByRole("listitem").count();
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(listLine(page, TEXT.unreadable)).toBeVisible();
  await expect(listLine(page, TEXT.addedConfirmed)).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ readCalls: 1, displayRefused: 1 });
  expect(await page.getByRole("main").getByRole("listitem").count()).toBe(rows);
  // 「もう一度確かめる」: 照合からやり直し、取り直しが同じアカウントなら確かめた文。
  await devicesHook(page, "sasDisplayMismatch", "0");
  await page.getByRole("main").getByRole("button", { name: "もう一度確かめる" }).click();
  await expect(listLine(page, TEXT.addedConfirmed)).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ readCalls: 2, displayRefused: 1 });
});

test("鍵の無い照合済み（照合済みの view の後、相手の鍵を受ける前に閉じた）: 確かめられない文で、読み直さない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await devicesHook(page, "sasHoldPeer");
  await advanceTo(page, "V0");
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(listLine(page, TEXT.noPeer)).toBeVisible();
  await expect(
    page.getByRole("main").getByRole("button", { name: "もう一度確かめる" }),
  ).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ readCalls: 0 });
});

for (const [kind, text, retry] of [
  ["added", TEXT.addedConfirmed, false],
  ["peer-active", TEXT.peerActive, false],
  ["absent", TEXT.absent, true],
  ["fail", TEXT.unreadable, true],
  ["mismatch", TEXT.unreadable, true],
] as const) {
  test(`照合済みで閉じた後の読み直し（${kind}）: ${text}`, async ({ page }) => {
    await start(page);
    const sheet = await openAdd(page);
    await begin(page);
    await advanceTo(page, "V2");
    await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
    await devicesHook(page, "sasRecheck", kind);
    await sheet.getByRole("button", { name: "閉じる…" }).first().click();
    await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
    await expect(listLine(page, text)).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("button", { name: "もう一度確かめる" }),
    ).toHaveCount(retry ? 1 : 0);
  });
}

test("7 章: 完了待ちの確かめの窓を出している間に成功すると、窓は閉じ、焦点は制御の戻し先ではなく成功の文", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V2");
  await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await expectWindow(page, "追加の途中で閉じますか？", BODY_VERIFIED, ["シートに戻る", "閉じる"]);
  await devicesHook(page, "complete");
  await expect(confirmWindow(page)).toHaveCount(0);
  const success = sheet.getByRole("region", { name: "絵文字で照合する" }).getByText(TEXT.added);
  await expect(success).toBeVisible();
  await expect(success).toBeInViewport();
  await expect(success).toBeFocused();
  await page.waitForTimeout(300);
  await expect(success).toBeFocused();
  await expect(sheet.getByRole("button", { name: "照合画面を閉じる" })).toHaveCount(0);
});

// ---- 直し 1（独立レビュー t331 の F1〜F3。どれも L73: 確かめていないことを言わない）----

test("直し 1 F1: 完了の確かめが真になった後、リースの解放の待ちの間に「閉じる」と、解放の後に読み直して確かめた文", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V2");
  await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
  // 解放（`finish()`）を保留してから、確かめを真で返す。試行はまだ完了待ち（ガードあり）。
  await devicesHook(page, "sasHoldEnd");
  await devicesHook(page, "complete");
  await expect.poll(async () => (await devicesLog(page)).finishCalls).toBe(1);
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await expectWindow(page, "追加の途中で閉じますか？", BODY_VERIFIED, ["シートに戻る", "閉じる"]);
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  await devicesHook(page, "sasRecheck", "absent");
  await devicesHook(page, "sasReleaseEnd");
  // 閉じた試行は、解放の前の観測ではなく、解放の後の読み直しで決める（4.3 の契約 4）。
  await expect(listLine(page, TEXT.absent)).toBeVisible();
  await expect(listLine(page, TEXT.added)).toHaveCount(0);
  expect(await devicesLog(page)).toMatchObject({ readCalls: 1 });
});

test("直し 1 F2: 前の試行の読み直し（副作用の無い取得）の保留中に新しい試行を始めると、前の試行は一覧を更新しない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V0");
  await devicesHook(page, "sasRecheck", "hold");
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect.poll(async () => (await devicesLog(page)).readCalls).toBe(1);
  const before = (await devicesLog(page)).refreshCalls;
  await openAdd(page);
  await begin(page, "13".repeat(16));
  await devicesHook(page, "sasReleaseRecheck");
  await page.waitForTimeout(500);
  expect(await devicesLog(page)).toMatchObject({ displayApplied: 0, displayStale: 0 });
  expect((await devicesLog(page)).refreshCalls).toBe(before);
});

test("直し 1 F2: 前の試行の表示のための取り直しが始まった後に新しい試行を始めると、その応答は一覧に代入しない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V0");
  await devicesHook(page, "sasRecheck", "added");
  await sheet.getByRole("button", { name: "閉じる…" }).first().click();
  await page.evaluate(() => {
    sessionStorage.setItem("rimeUiHarnessHoldRefresh", "1");
  });
  const before = (await devicesLog(page)).refreshCalls;
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect.poll(async () => (await devicesLog(page)).refreshCalls).toBe(before + 1);
  await openAdd(page);
  await begin(page, "24".repeat(16));
  await devicesHook(page, "releaseRefresh");
  await expect.poll(async () => (await devicesLog(page)).displayStale).toBe(1);
  expect(await devicesLog(page)).toMatchObject({ displayApplied: 0 });
});

test("直し 1 F3: SAS の成功の後に QR の追加を始めると、前の SAS の「端末が追加されました。」は消える", async ({
  page,
}) => {
  await start(page);
  const sheet = await openAdd(page);
  await begin(page);
  await advanceTo(page, "V2");
  await expect.poll(async () => (await sasLog(page)).completedCalls).toBe(1);
  await devicesHook(page, "complete");
  await sheet
    .getByRole("region", { name: "絵文字で照合する" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await expect(listLine(page, TEXT.added)).toHaveCount(1);
  const add = await openAdd(page);
  await add.getByLabel("招待コード").fill("rime-pair:harness-invite-value");
  await add.getByRole("button", { name: "追加する", exact: true }).click();
  await devicesHook(page, "ready");
  await add.getByRole("button", { name: "閉じる…" }).click();
  await confirmWindow(page).getByRole("button", { name: "閉じる" }).click();
  await expect(add).toHaveCount(0);
  await expect(
    page
      .getByRole("main")
      .getByText("追加の準備ができました。新しい端末の画面で完了を待っています。"),
  ).toBeVisible();
  // 追加はまだ済んでいない。前の SAS の成功の文を、次の追加の待機の間に残さない。
  await expect(listLine(page, TEXT.added)).toHaveCount(0);
});
