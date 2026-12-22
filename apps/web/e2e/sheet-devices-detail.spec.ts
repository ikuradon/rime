/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 端末の詳細のシート（docs/ui-sheets.md 1 章・4.2 の失効の行・6.3 の UI-S4 のゲート）。一覧の行から開き、失効の
// 確かめを今の `window.confirm` の文のまま、シートの上の確かめの窓で出す。送信中は五つの手段のどれでも閉じず、理由の
// 一行「送っています…」を出す。結果の文は、シートを開いている間はシートの中、閉じたら一覧の上に一か所だけ。
// URL は `/devices?sheet=device&d=<端末鍵の先頭 16 桁>`（3.1）。直リンク・再読み込み・見つからない対象（3.3）。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  dragDown,
  expectNoBodyLock,
  finishBoot,
  harnessCall,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  setDeviceState,
  settled,
  shape,
  useHarnessApp,
} from "./real-entry.ts";
import { focused } from "./support.ts";

const KIT = "キット 1";
const KIT_PREFIX = "2".repeat(16);
const SELF = "試しの端末";
const SELF_PREFIX = "1".repeat(16);
const ADDED = new Date(1_790_000_000_000).toLocaleString("ja-JP");
const KIT_TEXT = `「${KIT}」（復旧キット・追加 ${ADDED}・鍵 22222222…）を失効します。72 時間の猶予のあとに効きます。よろしいですか？`;
const SELF_TEXT = `この端末自身（「${SELF}」・ブラウザ・追加 ${ADDED}・鍵 11111111…）を失効します。このブラウザでは署名できなくなります。よろしいですか？`;
const SENDING = "送っています…";
const KIT_REVOKED =
  /^キットを失効する手続きを始めました。\d{4}\/\d+\/\d+ [\d:]+ に効きます。それまでは取り消せます。$/u;

function row(page: Page, name: string): Locator {
  return page.getByRole("main").getByRole("button", { name: new RegExp(`^${name}`, "u") });
}

function confirmWindow(page: Page): Locator {
  return page.getByRole("alertdialog", { name: "失効しますか？" });
}

async function start(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/devices");
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await markDocument(page);
}

async function openRow(page: Page, name: string, prefix: string): Promise<Locator> {
  await row(page, name).click();
  const sheet = dialog(page, name);
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/devices\\?sheet=device&d=${prefix}$`, "u"));
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await settled(page);
  return sheet;
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`端末の詳細のシート（${label}）`, () => {
    test.use(device);

    test("行から開き、状態を出す。「×」・Esc・戻る・背景で閉じ、焦点は行へ戻る", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      const sheet = await openRow(page, KIT, KIT_PREFIX);
      expect(await shape(page)).toBe(label === "PC" ? "center" : "bottom");
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
      await expect(sheet.getByText("復旧キット", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "失効する" })).toBeVisible();
      // 鍵の全桁は URL に入れない（先頭 16 桁だけ。3.1）。
      expect(page.url()).not.toContain("2".repeat(17));
      for (const key of ["Tab", "Tab", "Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        expect((await focused(page)).inPage).toBe(false);
      }
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/devices$/u);
      await expect(row(page, KIT)).toBeFocused();
      expect(await page.evaluate(() => history.length)).toBe(before + 1);

      await openRow(page, KIT, KIT_PREFIX);
      await page.keyboard.press("Escape");
      await expect(dialog(page, KIT)).toHaveCount(0);
      await openRow(page, SELF, SELF_PREFIX);
      await expect(dialog(page, SELF).getByText("この端末", { exact: true })).toBeVisible();
      await page.goBack();
      await expect(dialog(page, SELF)).toHaveCount(0);
      await page.goForward();
      await expect(dialog(page, SELF)).toBeVisible();
      await page.mouse.click(5, 5);
      await expect(dialog(page, SELF)).toHaveCount(0);
      if (label !== "PC") {
        await openRow(page, KIT, KIT_PREFIX);
        await dragDown(page, 140);
        await expect(dialog(page, KIT)).toHaveCount(0);
      }
      await expectNoBodyLock(page);
      expect(await sameDocument(page)).toBe(true);
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
    });

    test("失効の確かめは端末を名指しする。送信中は五つの手段のどれでも閉じず「送っています…」。結果はシート、閉じたら一覧の上", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      const sheet = await openRow(page, KIT, KIT_PREFIX);
      const revoke = sheet.getByRole("button", { name: "失効する" });
      await revoke.click();
      const window = confirmWindow(page);
      await expect(window).toBeVisible();
      await expect(window).toHaveAccessibleDescription(KIT_TEXT);
      // 焦点は「やめる」側（危ない側に初めから焦点を置かない。2.2）。Esc は窓だけを閉じ、焦点は元のボタンへ。
      await expect(window.getByRole("button", { name: "やめる" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(window).toHaveCount(0);
      await expect(sheet).toBeVisible();
      await expect(revoke).toBeFocused();
      expect((await devicesLog(page)).revokeCalls).toBe(0);
      await revoke.click();
      await window.getByRole("button", { name: "やめる" }).click();
      await expect(window).toHaveCount(0);
      expect((await devicesLog(page)).revokeCalls).toBe(0);

      await revoke.click();
      await window.getByRole("button", { name: "失効する" }).click();
      await expect(window).toHaveCount(0);
      await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
      await expect(revoke).toBeDisabled();
      const reason = sheet.getByRole("status").filter({ hasText: SENDING });
      // 背景・「×」・Esc・戻る: 閉じず、確かめの窓も出さず、理由の一行（4.2）。
      await page.mouse.click(5, 5);
      await expect(reason).toBeVisible();
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(sheet).toBeVisible();
      // Esc を間を置かずに 2 回（close watcher が cancel を取り消せずに閉じることがある）: 開き直し、閉じない。
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(sheet).toBeVisible();
      await expect(reason).toBeVisible();
      if (label !== "PC") {
        await dragDown(page, 140);
        await expect(sheet).toBeVisible();
      }
      // アプリの中のリンクの取り消しは、次の試験で見る（SvelteKit はリンクの遷移を、画面を描いた後に始める。
      // 取り消されたことを理由の一行で見てから送信を終えないと、終えた後に遷移が始まってシートごと離れる）。

      // 送信は Web Lock を取ってから始まる。始まってから作り物の返答を返す。
      await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBeGreaterThan(0);
      await devicesHook(page, "finishRevoke");
      await expect(sheet.getByText(KIT_REVOKED)).toBeVisible();
      await expect(sheet.getByText("失効の猶予中")).toBeVisible();
      await expect(sheet.getByRole("button", { name: "失効を取り消す" })).toBeVisible();
      await expect(page.getByRole("main").getByText(KIT_REVOKED)).toHaveCount(0);
      // 送信が終わったのでガードは外れ、「×」で閉じる。結果の文は一覧の上に移る（一か所だけ）。
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByRole("main").getByText(KIT_REVOKED)).toHaveCount(1);
      await expect(page.getByRole("main").getByText(/キットの失効が .* に効きます/u)).toBeVisible();
      expect(await sameDocument(page)).toBe(true);
      // 拒んだ戻るは積み直し（前の項目の上に一つ）。確定の後の戻るで閉じたので、履歴は余らない。
      expect(await page.evaluate(() => history.length)).toBe(before + 1);

      // 結果はその端末に結び付く（4.1）。同じ端末を開き直すとシートの中に戻り、一覧の上からは消える。別の端末を開いたら
      // 切り替える（前の端末の結果の文は、シートにも一覧の上にも出さない）。
      const same = await openRow(page, KIT, KIT_PREFIX);
      await expect(same.getByText(KIT_REVOKED)).toBeVisible();
      await expect(page.getByRole("main").getByText(KIT_REVOKED)).toHaveCount(0);
      await same.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page.getByRole("main").getByText(KIT_REVOKED)).toHaveCount(1);
      const other = await openRow(page, SELF, SELF_PREFIX);
      await expect(other.getByText(KIT_REVOKED)).toHaveCount(0);
      await other.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(page.getByRole("main").getByText(KIT_REVOKED)).toHaveCount(0);

      // 失効の取り消しも同じ送信中の扱い。
      const again = await openRow(page, KIT, KIT_PREFIX);
      await again.getByRole("button", { name: "失効を取り消す" }).click();
      await page.mouse.click(5, 5);
      await expect(again.getByRole("status").filter({ hasText: SENDING })).toBeVisible();
      // 送信は Web Lock を取ってから始まる。始まってから作り物の返答を返す。
      await expect.poll(async () => (await devicesLog(page)).cancelCalls).toBeGreaterThan(0);
      await devicesHook(page, "finishRevoke");
      await expect(again.getByText("キットの失効を取り消しました。")).toBeVisible();
      await expect(again.getByText("有効", { exact: true })).toBeVisible();
      // ガードから来た理由の一行（「送っています…」）は、送信が終わったら消す（2.3）。
      await expect(again.getByText(SENDING)).toHaveCount(0);
    });

    test("送信中にアプリの中のリンクを押しても遷移せず、理由の一行だけ。送信が終わってもシートは開いたまま", async ({
      page,
    }) => {
      await start(page);
      const sheet = await openRow(page, KIT, KIT_PREFIX);
      await sheet.getByRole("button", { name: "失効する" }).click();
      await confirmWindow(page).getByRole("button", { name: "失効する" }).click();
      // 送信は Web Lock を取ってから始まる。始まってから、リンクを押す。
      await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
      const reason = sheet.getByRole("status").filter({ hasText: SENDING });
      await expect(reason).toHaveCount(0);
      await page
        .locator('nav a[href="/history"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      // SvelteKit はリンクの遷移を、画面を描いた後に始める。取り消された結果（理由の一行）が出るのを見てから、
      // 送信を終える（ガードが外れた後に遷移が始まると、取り消されずにシートごと離れる）。
      await expect(reason).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
      await expect(sheet).toBeVisible();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await devicesHook(page, "finishRevoke");
      await expect(sheet.getByText(KIT_REVOKED)).toBeVisible();
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
      await expect(reason).toHaveCount(0);
      expect(await sameDocument(page)).toBe(true);
    });

    test("送信中の戻る（hold）の後でも、次に開く失効の確かめを Esc で閉じると焦点は「失効する」へ戻る", async ({
      page,
    }) => {
      await start(page);
      const sheet = await openRow(page, KIT, KIT_PREFIX);
      await sheet.getByRole("button", { name: "失効する" }).click();
      await confirmWindow(page).getByRole("button", { name: "失効する" }).click();
      const close = sheet.getByRole("button", { name: "閉じる", exact: true });
      await close.focus();
      await page.goBack();
      await expect(sheet.getByText(SENDING)).toBeVisible();
      // 送信は Web Lock を取ってから始まる。始まってから作り物の返答を返す。
      await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBeGreaterThan(0);
      await devicesHook(page, "finishRevoke");
      await expect(sheet.getByText(SENDING)).toHaveCount(0);
      // 猶予の間は「失効する」を出さない。取り消してから、もう一度確かめを開く。
      await sheet.getByRole("button", { name: "失効を取り消す" }).click();
      await expect.poll(async () => (await devicesLog(page)).cancelCalls).toBeGreaterThan(0);
      await devicesHook(page, "finishRevoke");
      await expect(sheet.getByText("キットの失効を取り消しました。")).toBeVisible();
      await expect(sheet.getByText(SENDING)).toHaveCount(0);
      const revoke = sheet.getByRole("button", { name: "失効する" });
      await revoke.click();
      await expect(confirmWindow(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(confirmWindow(page)).toHaveCount(0);
      await expect(revoke).toBeFocused();
    });

    test("この端末の失効の確かめは端末を名指しする。窓を出している間に対象の状態が変わったら、選び直してもらう", async ({
      page,
    }) => {
      await start(page);
      const sheet = await openRow(page, SELF, SELF_PREFIX);
      await sheet.getByRole("button", { name: "失効する" }).click();
      await expect(confirmWindow(page)).toHaveAccessibleDescription(SELF_TEXT);
      await confirmWindow(page).getByRole("button", { name: "やめる" }).click();
      await expect(confirmWindow(page)).toHaveCount(0);

      // キットの窓を出している間に、一覧の更新で状態が変わった（2.3: 古い文のまま危ない側を押せない）。
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      const kit = await openRow(page, KIT, KIT_PREFIX);
      await kit.getByRole("button", { name: "失効する" }).click();
      await expect(confirmWindow(page)).toBeVisible();
      await setDeviceState(page, "2".repeat(64), "revocation_pending");
      await expect(confirmWindow(page)).toHaveCount(0);
      await expect(
        kit.getByRole("status").filter({ hasText: "状態が変わりました。もう一度選んでください。" }),
      ).toBeVisible();
      expect((await devicesLog(page)).revokeCalls).toBe(0);
    });
  });
}

test.describe("端末の詳細の直リンク・再読み込み（3.3）", () => {
  test.use(iPhone);

  test("直リンクで開き、「×」は置き換えで閉じる（項目は増えない）。再読み込みで開き直す", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
    await page.goto("/settings");
    await page.goto(`/devices?sheet=device&d=${KIT_PREFIX}`);
    const sheet = dialog(page, KIT);
    await expect(sheet).toBeVisible();
    await page.reload();
    await expect(dialog(page, KIT)).toBeVisible();
    const before = await page.evaluate(() => history.length);
    await dialog(page, KIT).getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(dialog(page, KIT)).toHaveCount(0);
    await expect(page).toHaveURL(/\/devices$/u);
    await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeFocused();
    expect(await page.evaluate(() => history.length)).toBe(before);
  });

  test("起動中は sheet= を消さずに待ち、一覧を読んでから開く", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", kits: 1, devices: true, hold: true });
    await page.goto(`/devices?sheet=device&d=${KIT_PREFIX}`);
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
    // 起動を待つ間は「読み込んでいます」（3.3）。登録済みでないとは、確定するまで言わない。
    await expect(page.getByRole("main").getByText("読み込んでいます…")).toBeVisible();
    await expect(page.getByText("登録済みの端末でだけ使えます。")).toHaveCount(0);
    await finishBoot(page);
    await expect(dialog(page, KIT)).toBeVisible();
  });

  for (const [name, query] of [
    ["一覧に無い端末", `sheet=device&d=${"f".repeat(16)}`],
    ["形の違う d=", "sheet=device&d=ABC"],
    ["d= の無い詳細", "sheet=device"],
  ] as const) {
    test(`${name}は、開けないと決まってから置き換えで外し、一行出す`, async ({ page }) => {
      await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
      await page.goto(`/devices?${query}`);
      await expect(page).toHaveURL(/\/devices$/u);
      await expect(page.getByText("この画面は開けませんでした。")).toBeVisible();
      await expect(page.locator("dialog.sheet")).toHaveCount(0);
    });
  }
});

test.describe("端末の詳細を開いている間の失効（3.3 の「開いている間に開けなくなった」）", () => {
  test.use(iPhone);

  test("ガードが無ければ閉じて sheet= を外し、履歴を余らせない", async ({ page }) => {
    await start(page);
    const before = await page.evaluate(() => history.length);
    await openRow(page, KIT, KIT_PREFIX);
    await harnessCall(page, "revoke");
    await expect(page.locator("dialog.sheet")).toHaveCount(0);
    await expect(page).toHaveURL(/\/devices$/u);
    await expect(page.getByText(/^この端末は失効されています。/u)).toBeVisible();
    await expectNoBodyLock(page);
    expect(await page.evaluate(() => history.length)).toBe(before + 1);
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  });

  test("送信中（ガード中）は閉じない。送信が終わったら閉じる", async ({ page }) => {
    await start(page);
    const sheet = await openRow(page, KIT, KIT_PREFIX);
    await sheet.getByRole("button", { name: "失効する" }).click();
    await confirmWindow(page).getByRole("button", { name: "失効する" }).click();
    await expect(sheet.getByRole("button", { name: "失効する" })).toBeDisabled();
    // 送信は Web Lock を取ってから始まる。始まる前に失効（アカウントが無くなる）を起こすと、送る処理が何もせずに
    // 終わってガードが外れ、シートが閉じる。送信が始まった（作り物の返答を待っている）のを見てから起こす。
    await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBeGreaterThan(0);
    await harnessCall(page, "revoke");
    // 失効が画面に届いた（一覧の上は「この端末は失効されています。…」）後も、ガード中のシートは閉じない。
    await expect(page.getByText(/^この端末は失効されています。/u)).toBeVisible();
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`sheet=device&d=${KIT_PREFIX}$`, "u"));
    await devicesHook(page, "finishRevoke");
    await expect(page.locator("dialog.sheet")).toHaveCount(0);
    await expect(page).toHaveURL(/\/devices$/u);
    await expectNoBodyLock(page);
  });
});
