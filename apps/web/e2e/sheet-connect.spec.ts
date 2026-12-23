/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 接続のシート（docs/ui-sheets.md 1 章・4.2 の接続の行・6.3 の UI-S3 のゲート）。本物の入口（ホームと接続アプリの
// 一覧）で、開閉・閉じ方・履歴・焦点・形と、送信中の「閉じますか？」、閉じたあとページに出る結果を確かめる
// （6.2 の 1〜4・6・8）。送信は作り物（`routes/ui-harness/harness-connect.ts`）で、試験が終えるまで続く。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  connectCalls,
  dialog,
  dragDown,
  expectNoBodyLock,
  finishConnect,
  harnessBunker,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";
import { exposed, focused } from "./support.ts";

interface Entry {
  name: string;
  path: string;
  heading: string;
}

const home: Entry = { name: "ホーム", path: "/", heading: "ホーム" };
const clients: Entry = { name: "接続アプリ", path: "/clients", heading: "接続アプリ" };
const entries = [home, clients];

const TITLE = "アプリをつなぐ";
const GUARD_BODY =
  "この接続の試行は、閉じても止まるとは限りません。結果は、この画面と「接続アプリ」で確かめられます。";
const GUARD_REASON = "接続を送っている間は、下に引いても外を押しても閉じません。";
const SECRET = "nc-secret-value";
const code = (key: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${SECRET}-${key}&name=App${key}`;

const sheetUrl = (path: string) => new RegExp(`${path === "/" ? "/" : path}\\?sheet=connect$`, "u");
const pageUrl = (path: string) => new RegExp(`${path === "/" ? "/" : path}$`, "u");

function opener(page: Page): Locator {
  return page.getByRole("main").getByRole("button", { name: TITLE, exact: true });
}

function connectSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

async function start(page: Page, entry: Entry, shared = false): Promise<void> {
  await useHarnessApp(page, { phase: "ready", connect: { shared } });
  // 前のページ（同じ文書の外）を一つ置き、確定の後の戻るで履歴が余らないことを、次の戻り先で確かめる。
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto(entry.path);
  await expect(page.getByRole("heading", { level: 1, name: entry.heading })).toBeVisible();
  await markDocument(page);
}

async function openFromPage(page: Page, entry: Entry): Promise<void> {
  await opener(page).click();
  await expect(connectSheet(page)).toBeVisible();
  await expect(page).toHaveURL(sheetUrl(entry.path));
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await settled(page);
}

/** 貼り付けて確かめ、「つなぐ」を押す（送信中になる）。 */
async function send(page: Page, key: string): Promise<void> {
  const sheet = connectSheet(page);
  await sheet.getByLabel("nostrconnect://").fill(code(key));
  await sheet.getByRole("button", { name: "内容を確かめる" }).click();
  const approve = sheet.getByRole("button", { name: /^つなぐ（基本）/u });
  await expect(approve).toBeVisible();
  await approve.click();
  await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
}

function confirmWindow(page: Page): Locator {
  return page.getByRole("alertdialog", { name: "閉じますか？" });
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`接続のシート（${label}）`, () => {
    test.use(device);

    for (const entry of entries) {
      test(`${entry.name}: ページから開く・「×」で閉じる（URL・履歴・焦点・形・スクロール・読み上げ）`, async ({
        page,
      }) => {
        await start(page, entry);
        await opener(page).scrollIntoViewIfNeeded();
        const scrolled = await page.evaluate(() => scrollY);
        const before = await page.evaluate(() => history.length);
        await openFromPage(page, entry);
        expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
        expect(await page.evaluate(() => history.length)).toBe(before + 1);
        const sheet = connectSheet(page);
        await expect(sheet.getByRole("button", { name: "bunker URI を作る" })).toBeVisible();
        await expect(sheet.getByLabel("nostrconnect://")).toBeVisible();
        await expect(sheet.getByRole("button", { name: "QR を読み取る" })).toBeVisible();
        // 開いた直後は見出しに焦点（入力の欄ではない。キーボードを出さない。2.2・2.4）。
        await expect(sheet.getByLabel("nostrconnect://")).not.toBeFocused();
        expect(await page.evaluate(() => document.body.style.position)).toBe("fixed");
        const tree = await exposed(page);
        expect(tree).toContain(`dialog ${TITLE}`);
        expect(tree.filter((node) => node === `heading ${entry.heading}`)).toEqual([]);
        for (const key of ["Tab", "Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
          await page.keyboard.press(key);
          expect((await focused(page)).inPage).toBe(false);
        }
        expect(new URL(page.url()).search).toBe("?sheet=connect");

        await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(connectSheet(page)).toHaveCount(0);
        await expect(opener(page)).toBeFocused();
        await expectNoBodyLock(page);
        expect(await page.evaluate(() => scrollY)).toBe(scrolled);
        expect(await sameDocument(page)).toBe(true);
        expect(await page.evaluate(() => history.length)).toBe(before + 1);
        await page.goBack();
        await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
      });

      test(`${entry.name}: Esc・戻る・進む・背景${label === "PC" ? "" : "・下に引く"}で閉じ、ページは残る`, async ({
        page,
      }) => {
        await start(page, entry);
        await openFromPage(page, entry);
        await page.keyboard.press("Escape");
        await expect(connectSheet(page)).toHaveCount(0);
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(opener(page)).toBeFocused();

        await openFromPage(page, entry);
        await page.goBack();
        await expect(connectSheet(page)).toHaveCount(0);
        await expect(page).toHaveURL(pageUrl(entry.path));
        await page.goForward();
        await expect(connectSheet(page)).toBeVisible();
        await expect(page).toHaveURL(sheetUrl(entry.path));
        await page.mouse.click(5, 5);
        await expect(connectSheet(page)).toHaveCount(0);
        await expect(page).toHaveURL(pageUrl(entry.path));
        if (label !== "PC") {
          await openFromPage(page, entry);
          await dragDown(page, 140);
          await expect(connectSheet(page)).toHaveCount(0);
        }
        await expectNoBodyLock(page);
        expect(await sameDocument(page)).toBe(true);
      });

      test(`${entry.name}: 送信中は閉じない。「閉じる…」で「閉じますか？」、閉じると結果はページに出る`, async ({
        page,
      }) => {
        await start(page, entry);
        const before = await page.evaluate(() => history.length);
        await openFromPage(page, entry);
        await send(page, "a");
        const sheet = connectSheet(page);
        expect(await connectCalls(page)).toBe(1);
        // 背景・引くは理由の一行だけで閉じない（2.3）。
        await page.mouse.click(5, 5);
        await expect(sheet.getByRole("status").filter({ hasText: GUARD_REASON })).toBeVisible();
        await expect(page).toHaveURL(sheetUrl(entry.path));
        if (label !== "PC") {
          await dragDown(page, 140);
          await expect(sheet).toBeVisible();
        }
        // 「閉じる…」で確かめの窓。止まらない操作なので「中止」と言わない（L99）。焦点は「シートに戻る」。
        await sheet.getByRole("button", { name: "閉じる…" }).click();
        const window = confirmWindow(page);
        await expect(window).toBeVisible();
        await expect(window).toHaveAccessibleDescription(GUARD_BODY);
        await expect(window.getByRole("button", { name: "シートに戻る" })).toBeFocused();
        await expect(window.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
        await expect(sheet.getByText(/中止/u)).toHaveCount(0);
        await window.getByRole("button", { name: "シートに戻る" }).click();
        await expect(window).toHaveCount(0);
        await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeFocused();
        // Esc は確かめの窓。窓の上の Esc は窓だけを閉じ（シートに戻る）、もう一度の Esc でまた確かめの窓。確かめずに
        // 閉じない。一つずつ状態を待つ（間を置かない Esc の連打は sheet-close.spec.ts で見る。差し戻し 2 の CI で、
        // 連打の後の窓の有無を一度だけ読んでから押す形が、窓の閉じと競合して不安定だった）。
        await page.keyboard.press("Escape");
        await expect(window).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(window).toHaveCount(0);
        await expect(sheet).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(window).toBeVisible();
        await expect(sheet).toBeVisible();
        await expect(page).toHaveURL(sheetUrl(entry.path));
        await window.getByRole("button", { name: "シートに戻る" }).click();
        await expect(window).toHaveCount(0);
        // 同じ文書の中の戻る: 拒んで積み直し、確かめの窓。送信は止めない（2.3・6.2 の 8）。
        await page.goBack();
        await expect(window).toBeVisible();
        await expect(page).toHaveURL(sheetUrl(entry.path));
        expect(await connectCalls(page)).toBe(1);
        await window.getByRole("button", { name: "閉じる", exact: true }).click();
        await expect(sheet).toHaveCount(0);
        await expect(page).toHaveURL(pageUrl(entry.path));
        await expect(opener(page)).toBeFocused();
        await expectNoBodyLock(page);
        // 閉じたあとはページに、送信中の様子と「開く」（4.2）。シートの外の一か所だけ。
        const results = page.getByTestId("connect-results");
        await expect(results.getByText("接続を送っています…")).toBeVisible();
        await expect(results.getByRole("button", { name: "開く" })).toBeVisible();
        await finishConnect(page, "completed");
        await expect(
          results.getByText("つながりました。クライアントの画面で確かめてください。"),
        ).toBeVisible();
        await expect(results.getByText("接続を送っています…")).toHaveCount(0);
        expect(await connectCalls(page)).toBe(1);
        expect(await sameDocument(page)).toBe(true);
        // 積み直しは戻った先の上に一つ積む（前の項目を置き換える）。確定の後の戻るで閉じたので、履歴は余らない。
        expect(await page.evaluate(() => history.length)).toBe(before + 1);
        await page.goBack();
        await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
      });
    }
  });
}

test.describe("接続のシート（送信の結果）", () => {
  test.use(iPhone);

  test("開き直すと結果はシートの中に移り、ページには出さない（一か所だけ）", async ({ page }) => {
    await start(page, home);
    await openFromPage(page, home);
    await send(page, "b");
    await connectSheet(page).getByRole("button", { name: "閉じる…" }).click();
    await confirmWindow(page).getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(connectSheet(page)).toHaveCount(0);
    await finishConnect(page, "released");
    const results = page.getByTestId("connect-results");
    await expect(
      results.getByText(/つなげませんでした。クライアントの Relay に届かなかった/u),
    ).toBeVisible();
    await results.getByRole("button", { name: "開く" }).click();
    const sheet = connectSheet(page);
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(sheetUrl("/"));
    await expect(sheet.getByText(/つなげませんでした。/u)).toBeVisible();
    await expect(page.getByTestId("connect-results")).toHaveCount(0);
    // 開き直したシートは最初の段階（貼った文字列・確認は残さない）。
    await expect(sheet.getByLabel("nostrconnect://")).toHaveValue("");
    await expect(sheet.getByRole("button", { name: /^つなぐ/u })).toHaveCount(0);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(
      page.getByTestId("connect-results").getByText(/つなげませんでした。/u),
    ).toBeVisible();
  });

  test("確かめの窓を出している間に送信が終わると、窓を閉じて選び直してもらう", async ({ page }) => {
    await start(page, clients);
    await openFromPage(page, clients);
    await send(page, "c");
    const sheet = connectSheet(page);
    await sheet.getByRole("button", { name: "閉じる…" }).click();
    await expect(confirmWindow(page)).toBeVisible();
    await finishConnect(page, "completed");
    await expect(confirmWindow(page)).toHaveCount(0);
    await expect(sheet.getByText("状態が変わりました。もう一度選んでください。")).toBeVisible();
    await expect(
      sheet.getByText("つながりました。クライアントの画面で確かめてください。"),
    ).toBeVisible();
    // ガードが外れたので「×」に戻り、そのまま閉じる。
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(pageUrl("/clients"));
  });

  test("版 2: 閉じたあとの保存した結果がページに出て、再読み込みの後はシートの中に出る。シートは最初の段階で開き直す", async ({
    page,
  }) => {
    await start(page, clients, true);
    await openFromPage(page, clients);
    await send(page, "d");
    await connectSheet(page).getByRole("button", { name: "閉じる…" }).click();
    await confirmWindow(page).getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(connectSheet(page)).toHaveCount(0);
    await finishConnect(page, "needs_input");
    const needsInput = "元のコードをもう一度入力すると、保存した予約を使って接続を続けられます。";
    // シートを閉じたページは照会しないので、未確定の結果は、終わったかはまだ確かめられていないと出す（差し戻し 2 の F5・差し戻し 3）。
    const lastChecked =
      "接続が終わったかは、まだ確かめられていません。「開く」で今の状態を確かめられます。";
    await expect(page.getByTestId("connect-results").getByText(lastChecked)).toBeVisible();

    // 再読み込み（ページ）: シートを開かないページは照会しない（差し戻し 1 の F4。sheet-connect-rework.spec.ts）。
    // 保存した結果は、シートを開くと出る。
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
    await expect(page.getByTestId("connect-results")).toHaveCount(0);
    await expect(connectSheet(page)).toHaveCount(0);

    // 再読み込み（シート）: 最初の段階で開き直し、保存した結果はシートの中に出る。送信は自動で始めない。
    await openFromPage(page, clients);
    await page.reload();
    const sheet = connectSheet(page);
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(sheetUrl("/clients"));
    await expect(sheet.getByText(needsInput)).toBeVisible();
    await expect(sheet.getByLabel("nostrconnect://")).toHaveValue("");
    await expect(sheet.getByRole("button", { name: /^つなぐ/u })).toHaveCount(0);
    await expect(page.getByTestId("connect-results")).toHaveCount(0);
    expect(await connectCalls(page)).toBe(0);
    // URL から開いたシートは、置き換えで閉じる（印なし）。焦点はページの見出し。
    const length = await page.evaluate(() => history.length);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(page).toHaveURL(pageUrl("/clients"));
    expect(await page.evaluate(() => history.length)).toBe(length);
    await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeFocused();
    await expect(page.getByTestId("connect-results").getByText(lastChecked)).toBeVisible();
  });

  test("bunker URI はシートの中だけ。閉じると消え、URL と履歴に secret を入れない", async ({
    page,
  }) => {
    await start(page, home);
    await openFromPage(page, home);
    const sheet = connectSheet(page);
    await sheet.getByRole("button", { name: "bunker URI を作る" }).click();
    const uri = sheet.getByLabel("bunker URI");
    await expect(uri).toHaveValue(/secret=harness-bunker-secret/u);
    await expect(
      sheet.getByText(
        "閉じると、この URI はもう表示しません。使う前に閉じたときは、作り直してください。",
      ),
    ).toBeVisible();
    await sheet.getByLabel("nostrconnect://").fill(code("e"));
    await sheet.getByRole("button", { name: "内容を確かめる" }).click();
    await expect(sheet.getByRole("button", { name: /^つなぐ（基本）/u })).toBeVisible();
    const leaked = () =>
      page.evaluate(
        (secrets) => {
          const seen = `${location.href} ${JSON.stringify(history.state)}`;
          return secrets.filter((secret) => seen.includes(secret));
        },
        ["harness-bunker-secret", SECRET, "nostrconnect"],
      );
    expect(await leaked()).toEqual([]);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    expect(await leaked()).toEqual([]);
    // ガードにしない（4.2）。開き直すと、URI も貼った文字列も無い。
    await opener(page).click();
    await expect(connectSheet(page)).toBeVisible();
    await expect(connectSheet(page).getByLabel("bunker URI")).toHaveCount(0);
    await expect(connectSheet(page).getByLabel("nostrconnect://")).toHaveValue("");
    expect(await leaked()).toEqual([]);
  });

  test("版 2 の bunker URI: 範囲を選んでから作る。取り消し・期限切れ・つながった結果をシートで見る", async ({
    page,
  }) => {
    await start(page, clients, true);
    await openFromPage(page, clients);
    const sheet = connectSheet(page);
    await expect(
      sheet.getByText(/作った URI は 10 分だけ、一つのアプリに一回だけ使えます/u),
    ).toBeVisible();
    await expect(
      sheet.getByText(/すでにつながっているアプリでは、前の許可がこの範囲に替わります/u),
    ).toBeVisible();
    const make = async (label: string) => {
      await sheet.getByRole("radio", { name: new RegExp(`^${label}`, "u") }).check();
      await sheet
        .getByRole("button", { name: new RegExp(`^bunker URI を作る（${label}`, "u") })
        .click();
      await expect(sheet.getByLabel("bunker URI")).toHaveValue(/secret=harness-bunker-secret/u);
      await expect(sheet.getByTestId("bunker-scope")).toContainText(
        `この URI で許す範囲: ${label}`,
      );
      // 作るボタンはシートの下の方にある。押した後、URI が見える位置に来る。
      await expect(sheet.getByLabel("bunker URI")).toBeInViewport();
    };
    const status = sheet.getByTestId("bunker-status");

    await make("基本");
    // 署名器に渡した範囲が、選んだカードと同じ（最小は自動署名なし、基本は kind 1 を含む）。
    expect(await harnessBunker(page, "bunkerScope")).toMatchObject({
      signKinds: expect.arrayContaining([1]),
    });
    await sheet.getByRole("button", { name: "この URI を取り消す" }).click();
    await expect(status).toContainText("この URI を取り消しました。");
    await expect(sheet.getByLabel("bunker URI")).toHaveCount(0);

    await make("最小");
    expect(await harnessBunker(page, "bunkerScope")).toMatchObject({ signKinds: [] });
    await harnessBunker(page, "bunkerStatus", { kind: "expired" });
    await expect(status).toContainText("この URI は期限が切れました。");
    await expect(status).toBeInViewport();
    await expect(sheet.getByLabel("bunker URI")).toHaveCount(0);
  });
});
