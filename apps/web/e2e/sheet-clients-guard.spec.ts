/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 接続アプリの詳細のシートの、閉じるときのガードと操作の確かめと一回性（docs/ui-s6-plan.md 2.1・2.3・2.7・4.3 の
// `sheet-clients-guard.spec.ts`・4.4 の順の再現）。送信中（G-send）と未確定（G-pending）の文、背景・引くの理由の一行、
// Esc の連打、拒否した戻る、別のルートへの離れる文、G-pending の間の操作の確かめ、閉じた後の通知の置き場所、
// 2.3 の 1（同じ文書の表）と 2（結果不明の印と「確かめる」）。処理は作り物（`harness-clients.ts`）。
import { expect, test, type Page } from "@playwright/test";
import {
  BLOCKED,
  block,
  button,
  callsOf,
  card,
  clientSheet,
  clientsLog,
  closeClientSheet,
  confirmIn,
  confirmWindow,
  CONNECTED,
  held,
  hook,
  idle,
  loaded,
  markCount,
  openClient,
  start,
} from "./clients-support.ts";
import { iPhone, markDocument, sameDocument, useHarnessApp } from "./real-entry.ts";

test.use(iPhone);

const SHEET_CLOSE =
  "閉じても、この操作は止まるとは限りません。結果は、この画面（シートを閉じている間は一覧の上）に出ます。";
const AWAY =
  "離れても、この操作は止まるとは限りません。離れると、この操作の結果の通知は出ないことがあります。戻ったら「一覧を更新する」で、今の許可を確かめてください。";
const PENDING_BODY =
  "閉じても、この画面（接続アプリ）を開いている間は、一覧の上の通知から続けられます。別の画面へ移る・ページを閉じる・再読み込みすると、ページを閉じたのと同じ扱いです。";
const UNSAVED = "この端末に保存できなかったため、ページを閉じると続けられません。";
const SAVE_UNKNOWN =
  "この端末の保存を確かめられないため、ページを閉じると続けられないことがあります。";
const DIFFERS = "保存の状況は、操作ごとの通知のとおりです。";
const MARK_PENDING = "前の操作の結果をまだ確かめられていません。";
const MARK_CHECK_UNSAVED =
  "前の操作の照合結果をこの端末に保存できませんでした。「確かめる」で、もう一度保存を試せます。";
const RUNNING = "このアプリへの前の操作を、この画面でまだ送っています。終わるまで待ってください。";
const STALE = /表示している一覧が古いため、操作を始めませんでした/u;

async function rangeRevoke(page: Page): Promise<void> {
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "範囲をまとめて取り消す").click();
}

test.describe("送信中（G-send）", () => {
  test("4.4 の 1・3・17: 「閉じる…」と確かめの窓の文、背景の理由の一行、Esc の連打、拒否した戻る。閉じても送信は続き、通知は一覧の上にだけ", async ({
    page,
  }) => {
    await start(page, true);
    await markDocument(page);
    await hook(page, "hold", "restrictClient");
    const sheet = await openClient(page, CONNECTED);
    await block(page, sheet);
    await expect.poll(() => held(page)).toBe(1);
    // 「×」の替わりは「閉じる…」（止められない操作なので「中止」と呼ばない。L99）。
    await expect(button(sheet, "閉じる…")).toBeVisible();
    // 背景・引く: 確かめの窓は出さず、理由の一行だけ。
    await page.mouse.click(5, 5);
    await expect(
      sheet.getByText("操作を送っている間は、下に引いても外を押しても閉じません。"),
    ).toBeVisible();
    await expect(confirmWindow(page)).toHaveCount(0);
    // Esc の連打: 一回目で確かめの窓（一枚だけ）、二回目は窓だけを閉じる（シートは閉じない）。
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    const window = confirmWindow(page, "閉じますか？");
    await expect(window).toBeVisible();
    await expect(window).toHaveAccessibleDescription(SHEET_CLOSE);
    await expect(window.getByRole("button", { name: "シートに戻る" })).toBeFocused();
    await button(window, "シートに戻る").click();
    await expect(window).toHaveCount(0);
    // 同じ文書の中の戻る: 積み直して確かめの窓（シートの文）。部品と送信はそのまま、呼び出しは一回。
    await page.goBack();
    await expect(confirmWindow(page, "閉じますか？")).toBeVisible();
    await expect(page).toHaveURL(/sheet=client/u);
    await button(confirmWindow(page), "シートに戻る").click();
    expect(await callsOf(page, "restrictClient")).toBe(1);
    expect(await sameDocument(page)).toBe(true);
    // 「閉じる」: シートだけ閉じ、送信はページで続く。結果は一覧の上（短い鍵つき）。
    await closeClientSheet(page);
    await hook(page, "release");
    await idle(page);
    await expect(
      page
        .getByRole("main")
        .getByText(`${CONNECTED.slice(0, 8)}…${CONNECTED.slice(-6)} ブロックしました。`),
    ).toBeVisible();
    await expect(card(page, CONNECTED).getByRole("status")).toHaveCount(0);
    expect(await callsOf(page, "restrictClient")).toBe(1);
  });

  test("4.4 の 17: 別のルートへの popstate は「この画面を離れますか？」（離れる文）。「離れる」で遷移をやり直す", async ({
    page,
  }) => {
    // 同じ文書の中で、ホームから下のタブで `/clients` へ（ルートの部品は同じ文書の中で作られる）。
    await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
    await page.goto("/");
    await page.getByRole("link", { name: "アプリ", exact: true }).click();
    await loaded(page);
    await markDocument(page);
    await hook(page, "hold", "restrictClient");
    await block(page, await openClient(page, CONNECTED));
    await expect.poll(() => held(page)).toBe(1);
    // シートの項目とアプリの項目を越えて、ホームへ戻る（別のルートへの popstate）。
    await page.evaluate(() => {
      history.go(-2);
    });
    const window = confirmWindow(page, "この画面を離れますか？");
    await expect(window).toBeVisible();
    await expect(window).toHaveAccessibleDescription(AWAY);
    await expect(page).toHaveURL(/sheet=client/u);
    await button(window, "離れる").click();
    await expect(page).toHaveURL(/\/$/u);
    expect(await sameDocument(page)).toBe(true);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    await hook(page, "release");
  });

  test("4.4 の 8: 前面に戻る（一覧の更新）の間に閉じても、確かめの窓は出ない（G-send を立てない）", async ({
    page,
  }) => {
    await start(page, true);
    const sheet = await openClient(page, CONNECTED);
    await hook(page, "hold", "resumeApprovals");
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect.poll(() => held(page)).toBe(1);
    await expect(button(page, "一覧を更新する")).toBeDisabled();
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(clientSheet(page)).toHaveCount(0);
    await expect(confirmWindow(page)).toHaveCount(0);
    await hook(page, "release");
    await idle(page);
  });
});

test("4.4 の 2: 送信中の確かめの窓のまま送信が終わる → 窓が閉じ「状態が変わりました」。次の「閉じる…」は未確定の窓（保存の状況の文つき）", async ({
  page,
}) => {
  await start(page, true);
  await hook(page, "hold", "revokeRange");
  const sheet = await openClient(page, CONNECTED);
  await button(sheet, "範囲をまとめて取り消す").click();
  await expect.poll(() => held(page)).toBe(1);
  await button(sheet, "閉じる…").click();
  await expect(confirmWindow(page, "閉じますか？")).toHaveAccessibleDescription(SHEET_CLOSE);
  await hook(page, "release", "narrowed-paused-unsaved");
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(sheet.getByText("状態が変わりました。もう一度選んでください。")).toBeVisible();
  await idle(page);
  await button(sheet, "閉じる…").click();
  await expect(confirmWindow(page, "閉じますか？")).toHaveAccessibleDescription(
    `${PENDING_BODY}${UNSAVED}`,
  );
  expect(await callsOf(page, "revokeRange")).toBe(1);
});

test.describe("未確定（G-pending）", () => {
  for (const [outcome, saving] of [
    ["narrowed-paused-unsaved", UNSAVED],
    ["narrowed-paused-unknown", SAVE_UNKNOWN],
    ["narrowed-paused-saved", ""],
  ] as const) {
    test(`4.4 の 1・2: 承認し直しの待ち（${outcome}）の「閉じる…」は、保存の状況の文つき。閉じると通知とボタンは一覧の上へ`, async ({
      page,
    }) => {
      await start(page, true);
      await hook(page, "next", "revokeRange", outcome);
      await rangeRevoke(page);
      await idle(page);
      const sheet = clientSheet(page);
      await expect(sheet.getByTestId("narrowing")).toHaveAttribute("data-phase", "paused");
      await button(sheet, "閉じる…").click();
      const window = confirmWindow(page, "閉じますか？");
      await expect(window).toHaveAccessibleDescription(`${PENDING_BODY}${saving}`);
      await button(window, "閉じる").click();
      await expect(clientSheet(page)).toHaveCount(0);
      // 通知と「承認し直しを続ける」は一覧の上に一つだけ（カードには置かない）。文は開閉で変わらない。
      const notices = page.getByRole("main").getByTestId("narrowing");
      await expect(notices).toHaveCount(1);
      await expect(notices).toContainText(`${CONNECTED.slice(0, 8)}…`);
      if (saving !== "") await expect(notices.getByTestId("unsaved")).toHaveText(saving);
      await expect(button(notices, "承認し直しを続ける")).toBeVisible();
      await expect(card(page, CONNECTED).getByTestId("narrowing")).toHaveCount(0);
      // 開き直すと、通知はシートへ戻る（一か所だけ）。
      await openClient(page, CONNECTED);
      await expect(page.getByRole("main").getByTestId("narrowing")).toHaveCount(0);
      await expect(clientSheet(page).getByTestId("narrowing")).toHaveCount(1);
      if (saving !== "") await expect(clientSheet(page).getByTestId("unsaved")).toHaveText(saving);
    });
  }

  test("8 章の 4: 保存の状況の文が操作ごとに違うときは「保存の状況は、操作ごとの通知のとおりです。」", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    await rangeRevoke(page);
    await idle(page);
    await hook(page, "next", "setSignKind", "single-unconfirmed-saved");
    await clientSheet(page).getByRole("switch", { checked: false }).first().click();
    await idle(page);
    await expect(clientSheet(page).getByTestId("earlier-narrowing")).toHaveCount(1);
    await button(clientSheet(page), "閉じる…").click();
    await expect(confirmWindow(page, "閉じますか？")).toHaveAccessibleDescription(
      `${PENDING_BODY}${DIFFERS}`,
    );
    await button(confirmWindow(page), "シートに戻る").click();
  });

  test("2.7・4.4 の 16: 未確定の間も、ブロックの確かめの窓は開き、確定で一回だけ送る。Esc は窓だけを閉じる", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    await rangeRevoke(page);
    await idle(page);
    const sheet = clientSheet(page);
    await button(sheet, "ブロックする").click();
    const window = confirmWindow(page, "このアプリをブロックしますか？");
    await expect(window).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(window).toHaveCount(0);
    await expect(sheet).toBeVisible();
    expect(await callsOf(page, "restrictClient")).toBe(0);
    await button(sheet, "ブロックする").click();
    await button(confirmWindow(page), "ブロックする").click();
    await idle(page);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    await expect(sheet.getByText("ブロックしました。")).toBeVisible();
  });

  test("2.7・4.4 の 9: 切断の確かめの窓の間に、同期の通知で行が新しい接続に変わる → 窓が閉じ、切断の文が一か所", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    await rangeRevoke(page);
    await idle(page);
    await button(clientSheet(page), "切断").click();
    await expect(confirmWindow(page, "このアプリを切断しますか？")).toBeVisible();
    await hook(page, "reconnect", CONNECTED);
    await page.evaluate(() => {
      const channel = new BroadcastChannel("rime-account");
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
      channel.postMessage({ type: "sync" });
      channel.close();
    });
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(page.getByText(/切断の確認を閉じました/u)).toHaveCount(1);
    await expect(page.getByText("状態が変わりました。もう一度選んでください。")).toHaveCount(0);
    expect(await callsOf(page, "logoutClient")).toBe(0);
  });

  test("4.4 の 4: 承認し直しの待ちの間に、後から来た取り消し。開閉・窓・置き場所の移動で承認し直しは再開せず、続けると「止まりました」", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "revokeRange", "narrowed-paused-unsaved");
    await rangeRevoke(page);
    await idle(page);
    const resumes = await callsOf(page, "resumeApprovals");
    const continues = await callsOf(page, "continueApproval");
    await closeClientSheet(page);
    await openClient(page, CONNECTED);
    await button(clientSheet(page), "閉じる…").click();
    await button(confirmWindow(page), "シートに戻る").click();
    await closeClientSheet(page);
    await openClient(page, CONNECTED);
    expect(await callsOf(page, "resumeApprovals")).toBe(resumes);
    expect(await callsOf(page, "continueApproval")).toBe(continues);
    await expect(clientSheet(page).getByTestId("narrowing")).toHaveAttribute(
      "data-phase",
      "paused",
    );
    // 未確定の間も、狭める操作（すべての許可を取り消す）は押せる（2.4）。後から来た取り消しで、承認し直しは止まる側へ。
    await button(clientSheet(page), "すべての許可を取り消す").click();
    await idle(page);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    await hook(page, "settle", "stopped");
    await button(clientSheet(page), "承認し直しを続ける").click();
    await idle(page);
    await expect(clientSheet(page).getByTestId("narrowing")).toHaveAttribute(
      "data-phase",
      "stopped",
    );
    await expect(page.getByText(/承認し直しました/u)).toHaveCount(0);
  });

  test("4.4 の 19: 終了した接続の行も同じシートを開ける。閉じた後の通知は一覧の上に一つ（折りたたみの中に無い）", async ({
    page,
  }) => {
    await start(page, true, { savedLogout: "completed" });
    const ended = page.locator("details.ended-apps");
    await ended.getByText("終了した接続（1）").click();
    await ended.getByRole("button", { name: "詳細" }).click();
    await expect(clientSheet(page)).toBeVisible();
    await hook(page, "hold", "restrictClient");
    await block(page, clientSheet(page));
    await expect.poll(() => held(page)).toBe(1);
    await closeClientSheet(page);
    await hook(page, "release");
    await idle(page);
    await expect(
      page.getByRole("main").getByText(/c3c3c3c3…c3c3c3 ブロックしました。/u),
    ).toHaveCount(1);
    await expect(ended.getByRole("status")).toHaveCount(0);
  });
});

test.describe("2.3 の 1: 同じ文書の中の一回性", () => {
  test("4.4 の 13・15: 取り消しを保留 → 別のルートへ → 戻って同じ操作は一行。保留を解く → 古い一覧 → 「一覧を更新する」で押せる", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "hold", "restrictClient");
    await button(await openClient(page, CONNECTED), "すべての許可を取り消す").click();
    await expect.poll(() => held(page)).toBe(1);
    await closeClientSheet(page);
    await page.getByRole("link", { name: "ホーム", exact: true }).click();
    await expect(page).toHaveURL(/\/$/u);
    await page.getByRole("link", { name: "アプリ", exact: true }).click();
    await loaded(page);
    const sheet = await openClient(page, CONNECTED);
    await button(sheet, "すべての許可を取り消す").click();
    await expect(sheet.getByText(RUNNING)).toBeVisible();
    expect(await held(page)).toBe(1);
    await hook(page, "release");
    await expect.poll(() => held(page)).toBe(0);
    await idle(page);
    // 前の (C) が終わった。表示している一覧は、その前に始めた取得なので送らない（旧ルートの結果は新しい部品に出ない）。
    await button(sheet, "すべての許可を取り消す").click();
    await expect(sheet.getByText(STALE)).toBeVisible();
    await expect(sheet.getByText("権限を取り消しました。")).toHaveCount(0);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    await closeClientSheet(page);
    await button(page, "一覧を更新する").click();
    await idle(page);
    await button(await openClient(page, CONNECTED), "すべての許可を取り消す").click();
    await idle(page);
    expect(await callsOf(page, "restrictClient")).toBe(2);
    await expect(clientSheet(page).getByText("権限を取り消しました。")).toBeVisible();
  });
});

test.describe("2.3 の 2: 結果不明の印と「確かめる」", () => {
  test("4.4 の 25: A がブロックを送り、追記の応答の前に A を閉じる → B は新しい ID を送らず「確かめる」", async ({
    page,
    context,
  }) => {
    await start(page, true);
    await hook(page, "hold", "restrictClient");
    await block(page, await openClient(page, CONNECTED));
    await expect.poll(() => held(page)).toBe(1);
    expect(await markCount(page)).toBe(1);
    await page.close();
    const other = await context.newPage();
    await useHarnessApp(other, { phase: "ready", clients: { shared: true } });
    await other.goto("/clients");
    await loaded(other);
    const sheet = await openClient(other, CONNECTED);
    await expect(sheet.getByText(MARK_PENDING)).toBeVisible();
    await expect(button(sheet, "確かめる")).toBeVisible();
    await block(other, sheet);
    await idle(other);
    expect((await clientsLog(other)).calls["restrictClient"] ?? 0).toBe(0);
  });

  for (const [state, text, kept] of [
    ["same", MARK_PENDING, true],
    ["landed", "前の操作は、権限の記録に書かれました。今の状態は一覧で確かめてください。", false],
    [
      "other",
      "前の操作は、権限の記録に書かれていません（許可は変えていません）。一覧を確かめてから、もう一度操作してください。",
      false,
    ],
    [
      "beyond",
      "前の操作が記録されたかは確かめられません。今の許可は一覧で確かめてください。",
      false,
    ],
    ["fork", MARK_PENDING, true],
  ] as const) {
    test(`4.4 の 26: 「確かめる」で、検証済みのログが ${state} → ${kept ? "外さない" : "外して文を一回"}`, async ({
      page,
    }) => {
      await start(page, true);
      await hook(page, "next", "restrictClient", "append-unknown");
      const sheet = await openClient(page, CONNECTED);
      await block(page, sheet);
      await idle(page);
      expect(await markCount(page)).toBe(1);
      await expect(sheet.getByText(MARK_PENDING)).toBeVisible();
      if (state !== "same") await hook(page, "logState", state);
      await button(sheet, "確かめる").click();
      await expect(sheet.getByText(text)).toBeVisible();
      expect(await markCount(page)).toBe(kept ? 1 : 0);
      // head が H のままなら「前の操作を続ける」を出す（hash が違えば出さない）。
      await expect(button(sheet, "前の操作を続ける")).toHaveCount(state === "same" ? 1 : 0);
      // 外さなければ送らない。外したら、この照合の中で読んだ一覧は片付けた世代に結び付くので、一覧を更新せずに
      // 一回だけ送れる（docs/send-once.md §1.2 の 3・§3。L131 F6 の意図した差: 以前は一覧の更新を求めた）。
      const sends = await callsOf(page, "restrictClient");
      await button(sheet, "すべての許可を取り消す").click();
      await idle(page);
      if (kept) await expect(sheet.getByText(MARK_PENDING)).toBeVisible();
      else await expect(sheet.getByText(STALE)).toHaveCount(0);
      expect(await callsOf(page, "restrictClient")).toBe(kept ? sends : sends + 1);
    });
  }

  test("4.4 の 26・2.3 の 2: 「前の操作を続ける」は H に同じ記録を条件つきで送り、着いたら印を外して「記録済み」", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "restrictClient", "append-unknown");
    const sheet = await openClient(page, CONNECTED);
    await block(page, sheet);
    await idle(page);
    await button(sheet, "確かめる").click();
    await button(sheet, "前の操作を続ける").click();
    await expect(
      sheet.getByText("前の操作は、権限の記録に書かれました。今の状態は一覧で確かめてください。"),
    ).toBeVisible();
    expect(await markCount(page)).toBe(0);
    const appends = (await clientsLog(page)).appends;
    expect(appends).toHaveLength(2);
    // 同じ operationId を、同じ H（@10）に送り直した。
    expect(appends[1]?.split(" ").slice(0, 2)).toEqual(appends[0]?.split(" ").slice(0, 2));
  });

  test("4.4 の 28 (a): 最初の試みの H を書けない → 送らず「操作を始めませんでした」", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "failMarks", "write");
    const sheet = await openClient(page, CONNECTED);
    await block(page, sheet);
    await expect(
      sheet.getByText("この端末に記録できなかったため、操作を始めませんでした。"),
    ).toBeVisible();
    await idle(page);
    expect((await clientsLog(page)).appends).toEqual([]);
    await expect(sheet.getByText("ブロックしました。")).toHaveCount(0);
  });

  test("4.4 の 28 (a) の切断（5.2.1 の 3）: 写しは保存済みなので「始めませんでした」と言わず、送らなかった事実と続け方", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "failMarks", "write");
    const sheet = await openClient(page, CONNECTED);
    await button(sheet, "切断").click();
    await confirmIn(page, "このアプリを切断しますか？", "切断する");
    await expect(
      sheet.getByText(/切断の記録は送りませんでした。切断はこの端末に保存してあるので/u),
    ).toBeVisible();
    await expect(sheet.getByText(/操作を始めませんでした/u)).toHaveCount(0);
    expect((await clientsLog(page)).appends).toEqual([]);
  });

  test("4.4 の 28 (d): 印を読めない → アカウントのすべての対象の新しい操作を止める文", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "failMarks", "read");
    const sheet = await openClient(page, CONNECTED);
    await expect(
      sheet.getByText(
        "この端末の記録を読めないため、新しい操作を止めています。「確かめる」でもう一度読みます。",
      ),
    ).toBeVisible();
    await button(sheet, "すべての許可を取り消す").click();
    await idle(page);
    expect(await callsOf(page, "restrictClient")).toBe(0);
    await closeClientSheet(page);
    const blocked = await openClient(page, BLOCKED);
    await button(blocked, "解除して承認する").click();
    await idle(page);
    expect(await callsOf(page, "unblockClient")).toBe(0);
    // 読めるようになったら「確かめる」で読み直し、止めを外す。
    await hook(page, "failMarks", "none");
    await button(blocked, "確かめる").click();
    await expect(blocked.getByText(/この端末の記録を読めないため/u)).toHaveCount(0);
  });

  test("4.4 の 28 (e): 印を外す書き込みに失敗 → 門は閉じたまま", async ({ page }) => {
    await start(page, true);
    await hook(page, "next", "restrictClient", "append-unknown");
    const sheet = await openClient(page, CONNECTED);
    await block(page, sheet);
    await idle(page);
    await hook(page, "logState", "other");
    await hook(page, "failMarks", "remove");
    // 押す前の印の文を観測してから押す。押した後は、印を外す書き込みの失敗が文を置き換えるまで待つ（置き換わる前の
    // 文を拾うと、置き換わりと競合して揺れる。L141）。
    await expect(sheet.getByText(MARK_PENDING)).toBeVisible();
    await button(sheet, "確かめる").click();
    await expect(sheet.getByText(MARK_CHECK_UNSAVED)).toBeVisible();
    expect(await markCount(page)).toBe(1);
    await button(sheet, "すべての許可を取り消す").click();
    await idle(page);
    expect(await callsOf(page, "restrictClient")).toBe(1);
  });
});

test.describe("直し 1（t319 の F1・F2）", () => {
  const RECORDED = "前の操作は、権限の記録に書かれました。今の状態は一覧で確かめてください。";
  const NOT_RECORDED = /権限の記録に書かれていません/u;

  test("F1: 切断の追記が結果不明 → H が進む → 同じ ID の再試行の記録と元の接続の終了を確かめる", async ({
    page,
  }) => {
    await start(page, true);
    await hook(page, "next", "logoutClient", "append-unknown");
    const sheet = await openClient(page, CONNECTED);
    await button(sheet, "切断").click();
    await confirmIn(page, "このアプリを切断しますか？", "切断する");
    await idle(page);
    expect(await markCount(page)).toBe(1);
    // 別の記録が H + 1 を占める。切断の再開で記録した試みが、その後の位置に着く。
    await hook(page, "logState", "other");
    await button(sheet, "切断を再試行する").click();
    await idle(page);
    const log = await clientsLog(page);
    expect(log.logoutIds).toEqual(["logout-1", "logout-1"]);
    expect(log.appends).toEqual(["logout-1 @10 unavailable", "logout-1 @11 appended"]);
    await expect(sheet.getByText("ログアウトしました。")).toBeVisible();
    expect(await markCount(page)).toBe(0);
    await expect(sheet.getByText(NOT_RECORDED)).toHaveCount(0);
  });

  for (const mode of ["remove", "writeAfter"] as const) {
    test(`F2: 「前の操作を続ける」が確定を観測した後に、印の${mode === "remove" ? "削除" : "応答の保存"}が失敗 → 文と「確かめる」を出し、「確かめる」でやり直せる`, async ({
      page,
    }) => {
      await start(page, true);
      await hook(page, "next", "restrictClient", "append-unknown");
      const sheet = await openClient(page, CONNECTED);
      await block(page, sheet);
      await idle(page);
      await button(sheet, "確かめる").click();
      await expect(button(sheet, "前の操作を続ける")).toBeVisible();
      await hook(page, "failMarks", mode);
      await button(sheet, "前の操作を続ける").click();
      await expect(sheet.getByText(RECORDED)).toBeVisible();
      expect(await markCount(page)).toBe(1);
      await expect(button(sheet, "確かめる")).toBeVisible();
      await hook(page, "failMarks", "none");
      await button(sheet, "確かめる").click();
      await expect(sheet.getByText(RECORDED)).toBeVisible();
      await expect(button(sheet, "確かめる")).toHaveCount(0);
      expect(await markCount(page)).toBe(0);
    });
  }
});
