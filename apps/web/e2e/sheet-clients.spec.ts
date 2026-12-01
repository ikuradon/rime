/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザの中の値を読む */
// 接続アプリの詳細のシート（docs/ui-s6-plan.md 1 章・4.3 の `sheet-clients.spec.ts`、6.2 の 1〜5・9）。カードの開く
// ボタン（「権限」「ブロックを解除する」「詳細」）から開き、URL は `/clients?sheet=client&c=<先頭 16 桁>`。開閉・
// 五つの閉じ方・履歴・焦点・形・スクロール・版 1 の編集の欄とキーボード・読み上げの木。処理は作り物
// （`harness-clients.ts`）。
import { expect, test, type Page } from "@playwright/test";
import {
  BLOCKED,
  button,
  card,
  clientSheet,
  CONNECTED,
  ENDING,
  loaded,
} from "./clients-support.ts";
import {
  dragDown,
  expectNoBodyLock,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";
import { exposed, focused } from "./support.ts";

const PREFIX = CONNECTED.slice(0, 16);

async function start(page: Page, shared = true): Promise<void> {
  await useHarnessApp(page, { phase: "ready", clients: { shared, savedLogout: "failed" } });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/clients");
  await loaded(page);
  await markDocument(page);
}

async function openFrom(page: Page, client: string, name: string): Promise<void> {
  const opener = card(page, client).getByRole("button", { name, exact: true });
  await opener.click();
  await expect(clientSheet(page)).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/clients\\?sheet=client&c=${client.slice(0, 16)}$`, "u"),
  );
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await settled(page);
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`接続アプリの詳細のシート（${label}）`, () => {
    test.use(device);

    test("「権限」から開き、五つの手段で閉じる。履歴は一つだけ積み、閉じると焦点は開いたボタンへ", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      await openFrom(page, CONNECTED, "権限");
      expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
      const sheet = clientSheet(page);
      // 見出しは「接続アプリの詳細」。申告の名前は見出し・ボタンに入れず、本文の最初に未検証の表示（7 章）。
      await expect(page.locator("dialog.sheet h2")).toHaveText("接続アプリの詳細");
      await expect(sheet.getByText("未検証のアプリ")).toBeVisible();
      await expect(sheet.getByRole("region", { name: "このアプリの権限" })).toBeVisible();
      // 鍵の全桁は URL に入れない（先頭 16 桁だけ。3.1）。
      expect(page.url()).not.toContain(CONNECTED.slice(0, 17));
      for (const key of ["Tab", "Tab", "Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        expect((await focused(page)).inPage).toBe(false);
      }
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/clients$/u);
      await expect(card(page, CONNECTED).getByRole("button", { name: "権限" })).toBeFocused();
      expect(await page.evaluate(() => history.length)).toBe(before + 1);

      await openFrom(page, CONNECTED, "権限");
      await page.keyboard.press("Escape");
      await expect(clientSheet(page)).toHaveCount(0);
      // 終了していない、切断の途中の行は「詳細」。
      await openFrom(page, ENDING, "詳細");
      await expect(button(clientSheet(page), "切断を再試行する")).toBeVisible();
      await page.goBack();
      await expect(clientSheet(page)).toHaveCount(0);
      await page.goForward();
      await expect(clientSheet(page)).toBeVisible();
      await page.mouse.click(5, 5);
      await expect(clientSheet(page)).toHaveCount(0);
      if (label !== "PC") {
        await openFrom(page, CONNECTED, "権限");
        await dragDown(page, 140);
        await expect(clientSheet(page)).toHaveCount(0);
      }
      await expectNoBodyLock(page);
      expect(await sameDocument(page)).toBe(true);
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
    });

    test("ブロック中の行の「ブロックを解除する」は、解除の欄を開いたシートを出す。閉じて開き直すと最初の段階", async ({
      page,
    }) => {
      await start(page);
      await openFrom(page, BLOCKED, "ブロックを解除する");
      const sheet = clientSheet(page);
      await expect(button(sheet, "解除して承認する")).toBeVisible();
      // 解除の欄を開いている間は、シートの中に「ブロックを解除する」を出さない（4.1）。
      await expect(button(sheet, "ブロックを解除する")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      // 「詳細」の替わりに、ブロック中の行の開くボタンはいつも「ブロックを解除する」。URL から開くと最初の段階。
      await page.goForward();
      await expect(sheet).toBeVisible();
      await expect(button(sheet, "解除して承認する")).toHaveCount(0);
      await expect(button(sheet, "ブロックを解除する")).toBeVisible();
    });

    test("読み上げの木: 開いている間は後ろのページが出ない。名前は見出し。確かめの窓は題と説明で結び付く", async ({
      page,
    }) => {
      await start(page);
      await openFrom(page, CONNECTED, "権限");
      const tree = await exposed(page);
      expect(tree).toContain("dialog 接続アプリの詳細");
      expect(tree.some((node) => node.includes("接続アプリの一覧"))).toBe(false);
      expect(
        tree.some((node) => node.startsWith("heading 接続アプリ") && !node.includes("詳細")),
      ).toBe(false);
      await button(clientSheet(page), "ブロックする").click();
      const window = page.getByRole("alertdialog", { name: "このアプリをブロックしますか？" });
      await expect(window).toBeVisible();
      await expect(window).toHaveAccessibleDescription(
        "このアプリの許可を取り消し、サーバにブロックを要求します。もう一度使うには、ブロックを解除して承認し直してください。",
      );
      // 焦点は「やめる」側（危ない側に初めから焦点を置かない）。Esc は窓だけを閉じ、焦点は元のボタンへ。
      await expect(window.getByRole("button", { name: "やめる" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(window).toHaveCount(0);
      await expect(clientSheet(page)).toBeVisible();
      await expect(button(clientSheet(page), "ブロックする")).toBeFocused();
    });

    test("長い権限の欄: 本文だけがスクロールし、後ろのページは動かない", async ({ page }) => {
      await start(page);
      const y = await page.evaluate(() => window.scrollY);
      await openFrom(page, CONNECTED, "権限");
      const body = page.locator(".sheet-body");
      const box = await body.boundingBox();
      if (box === null) throw new Error("no body");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let turn = 0; turn < 8; turn += 1) await page.mouse.wheel(0, 600);
      await expect(button(clientSheet(page), "すべての許可を取り消す")).toBeInViewport();
      expect(await page.evaluate(() => document.body.style.position)).toBe("fixed");
      await page.keyboard.press("Escape");
      await expect(clientSheet(page)).toHaveCount(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(y);
      await expectNoBodyLock(page);
    });
  });
}

test.describe("URL から開いたシート", () => {
  test.use(iPhone);

  test("直リンクで開き、閉じると焦点はページの h1 へ。URL は置き換えで `sheet=` を外す", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", clients: { shared: true } });
    await page.goto(`/clients?sheet=client&c=${PREFIX}`);
    await expect(clientSheet(page)).toBeVisible();
    await expect(page.locator("dialog.sheet h2")).toBeFocused();
    const length = await page.evaluate(() => history.length);
    await clientSheet(page).getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(clientSheet(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/clients$/u);
    await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeFocused();
    expect(await page.evaluate(() => history.length)).toBe(length);
  });
});

test.describe("版 1 の「詳しく設定する」の欄とキーボード（iPhone の幅、visualViewport の差し替え）", () => {
  test.use(iPhone);
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const fake = Object.assign(new EventTarget(), {
        height: window.innerHeight,
        width: window.innerWidth,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
        onresize: null,
        onscroll: null,
        onscrollend: null,
      });
      Object.defineProperty(window, "visualViewport", { value: fake, configurable: true });
      Reflect.set(globalThis, "fakeViewport", fake);
    });
  });

  test("kind の欄に焦点があり見える高さが縮むと、シートの下端がキーボードの上に合い、「この権限にする」へ届く", async ({
    page,
  }) => {
    await start(page, false);
    await openFrom(page, CONNECTED, "権限");
    const sheet = clientSheet(page);
    await button(sheet, "詳しく設定する").click();
    const field = sheet.getByLabel("署名を許す kind");
    await field.click();
    await page.evaluate(() => {
      const fake = Reflect.get(globalThis, "fakeViewport") as EventTarget & { height: number };
      fake.height = 420;
      fake.dispatchEvent(new Event("resize"));
    });
    await expect(sheet).toHaveAttribute("data-keyboard", "open");
    const box = await sheet.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(420);
    await expect(field).toBeInViewport();
    const submit = button(sheet, "この権限にする");
    await submit.scrollIntoViewIfNeeded();
    const target = await submit.boundingBox();
    expect((target?.y ?? 0) + (target?.height ?? 0)).toBeLessThanOrEqual(420.5);
    await field.blur();
    await page.evaluate(() => {
      const fake = Reflect.get(globalThis, "fakeViewport") as EventTarget & { height: number };
      fake.height = 844;
      fake.dispatchEvent(new Event("resize"));
    });
    await expect(sheet).not.toHaveAttribute("data-keyboard", "open");
  });
});
