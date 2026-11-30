/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 接続のシートの入口（docs/ui-sheets.md 3.2 の「古い URL」の行・3.3・3.4・3.5、6.3 の UI-S3 のゲート）:
// - `/connect` の直リンクは `/clients?sheet=connect` に置き換わり、直接リンクと同じ扱い（「×」は置き換え、戻るは文書を
//   離れる）。起動中は `sheet=` を消さずに待ち、`ready` 以外で終わったら外す。
// - iPhone の幅で、貼り付けの欄とキーボード（`visualViewport` の差し替え）。
// - 送信中のシートを開いたホームに、通知からの着地（R1c）が来ても止まらない（O1 の条件がシートに変わったため）。
import { expect, test, type Page, type Worker } from "@playwright/test";
import {
  dialog,
  expectNoBodyLock,
  finishBoot,
  finishConnect,
  harnessCall,
  iPhone,
  markDocument,
  pc,
  sameDocument,
  useHarnessApp,
} from "./real-entry.ts";
import { confirmQuery, controlled } from "./support.ts";

const TITLE = "アプリをつなぐ";
const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;
const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`/connect の直リンク（${label}）`, () => {
    test.use(device);

    test("/clients?sheet=connect に置き換わる。「×」は置き換えで閉じ、戻るは文書を離れる", async ({
      page,
    }) => {
      await useHarnessApp(page, { phase: "ready", connect: {} });
      await page.goto("/settings");
      await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
      await page.goto("/connect");
      const sheet = dialog(page, TITLE);
      await expect(sheet).toBeVisible();
      await expect(page).toHaveURL(/\/clients\?sheet=connect$/u);
      await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeAttached();
      await expect(page.locator("dialog.sheet h2")).toBeFocused();
      await markDocument(page);
      // `/connect` の項目は残らない（置き換え）。前の文書の項目と、この項目だけ。
      const length = await page.evaluate(() => history.length);
      expect(length).toBe(3);
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(/\/clients$/u);
      expect(await page.evaluate(() => history.length)).toBe(length);
      // URL から開いたので、焦点はページの見出し。
      await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeFocused();
      await expectNoBodyLock(page);
      expect(await sameDocument(page)).toBe(true);
      // 戻るは前の文書（`/connect` へは戻らない）。
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
      await page.goForward();
      await expect(page).toHaveURL(/\/clients$/u);
      await expect(dialog(page, TITLE)).toHaveCount(0);
    });
  });
}

test.describe("/connect の直リンク（起動の待ち）", () => {
  test.use(iPhone);

  test("起動中は sheet= を消さずに待ち、ready で開く", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", hold: true, connect: {} });
    await page.goto("/connect");
    await expect(page).toHaveURL(/\/clients\?sheet=connect$/u);
    await expect(dialog(page, TITLE)).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/clients\?sheet=connect$/u);
    await finishBoot(page);
    await expect(dialog(page, TITLE)).toBeVisible();
    await expect(page).toHaveURL(/\/clients\?sheet=connect$/u);
  });

  test("ready 以外（未登録）で終わったら、置き換えで外して一行出す", async ({ page }) => {
    await useHarnessApp(page, { phase: "none" });
    await page.goto("/connect");
    await expect(page).toHaveURL(/\/clients$/u);
    await expect(dialog(page, TITLE)).toHaveCount(0);
    await expect(
      page.getByRole("status").filter({ hasText: "この画面は開けませんでした。" }),
    ).toBeVisible();
  });
});

async function viewport(
  page: Page,
  height: number,
  offsetTop: number,
  type: string,
): Promise<void> {
  await page.evaluate(
    ([h, top, kind]) => {
      const fake = Reflect.get(globalThis, "fakeViewport") as EventTarget & {
        height: number;
        offsetTop: number;
      };
      fake.height = h;
      fake.offsetTop = top;
      fake.dispatchEvent(new Event(kind));
    },
    [height, offsetTop, type] as const,
  );
}

test.describe("貼り付けの欄とキーボード（iPhone の幅、visualViewport の差し替え）", () => {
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

  test("欄に焦点があり見える高さが縮むと、欄と下のボタンがキーボードの上に見える。貼り付けて確かめられる", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await page.goto("/");
    await page.getByRole("button", { name: TITLE, exact: true }).click();
    const sheet = dialog(page, TITLE);
    await expect(sheet).toBeVisible();
    const field = sheet.getByLabel("nostrconnect://");
    // 開いた直後は欄に焦点を置かない（キーボードを出さない）。欄を押してから。
    await expect(field).not.toBeFocused();
    await field.click();
    await viewport(page, 420, 0, "resize");
    await expect(sheet).toHaveAttribute("data-keyboard", "open");
    const box = await sheet.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(420);
    await expect(field).toBeInViewport();
    const fieldBox = await field.boundingBox();
    expect((fieldBox?.y ?? 0) + (fieldBox?.height ?? 0)).toBeLessThanOrEqual(420);
    for (const name of ["QR を読み取る", "内容を確かめる"]) {
      const button = await sheet.getByRole("button", { name }).boundingBox();
      expect(button?.y ?? 0).toBeGreaterThanOrEqual(box?.y ?? 0);
      expect((button?.y ?? 0) + (button?.height ?? 0)).toBeLessThanOrEqual(420);
    }
    // 見える領域が下へずれた（offsetTop）ときも、その下端に合わせる。
    await viewport(page, 420, 100, "scroll");
    const shifted = await sheet.boundingBox();
    expect(Math.round((shifted?.y ?? 0) + (shifted?.height ?? 0))).toBe(520);
    // 貼り付けられる。キーボードを閉じたら元の上限に戻る（すき間を残さない）。
    await viewport(page, 420, 0, "scroll");
    await field.fill(code);
    await expect(field).toHaveValue(code);
    await field.blur();
    await viewport(page, 844, 0, "resize");
    await expect(sheet).not.toHaveAttribute("data-keyboard", "open");
    expect(await sheet.evaluate((element) => element.getAttribute("style"))).toBeNull();
    // 確かめると、アプリの表示とテンプレートのカードの後に「つなぐ」が出る（今の画面と同じ順。下の帯に固定しない）。
    await sheet.getByRole("button", { name: "内容を確かめる" }).click();
    await expect(sheet.getByRole("button", { name: /^つなぐ（最小）/u })).toBeVisible();
    await expect(page.locator(".sheet-foot")).toHaveCount(0);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expectNoBodyLock(page);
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

/** ホームで、ボタンから接続のシートを開き、送信中にする（ガード中）。 */
async function sending(page: Page): Promise<void> {
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  await page.getByRole("button", { name: TITLE, exact: true }).click();
  const sheet = dialog(page, TITLE);
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/\/\?sheet=connect$/u);
  await sheet.getByLabel("nostrconnect://").fill(code);
  await sheet.getByRole("button", { name: "内容を確かめる" }).click();
  await sheet.getByRole("button", { name: /^つなぐ（最小）/u }).click();
  await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
}

function countDialogs(page: Page): () => number {
  let dialogs = 0;
  page.on("dialog", (prompt) => {
    dialogs += 1;
    void prompt.dismiss();
  });
  return () => dialogs;
}

test.describe("送信中の接続のシートを開いたホームへの着地（R1c）", () => {
  test.use(iPhone);

  test("通知の URL（/#approve&…）を直接開いても、確かめの窓で止まらず確認ページへ着地する", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await controlled(page);
    await sending(page);
    const dialogs = countDialogs(page);
    await page.evaluate((query) => {
      location.href = `/#approve&${query}`;
    }, confirmQuery);
    await expect(page).toHaveURL(confirmPage);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(dialogs()).toBe(0);
  });

  test("SW の WindowClient.navigate() の着地は止まらない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    const worker = await controlled(page);
    await sending(page);
    const dialogs = countDialogs(page);
    await workerNavigate(worker, `/#approve&${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    expect(dialogs()).toBe(0);
  });

  test("SW の移動の頼み（rime.navigate）の着地は止まらない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    const worker = await controlled(page);
    await sending(page);
    const dialogs = countDialogs(page);
    await workerMessage(worker, `/confirm?${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    expect(dialogs()).toBe(0);
  });

  test("送信が終わったあとの着地も止まらない（ガードの外れた接続のシート）", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    const worker = await controlled(page);
    await sending(page);
    await finishConnect(page, "completed");
    await expect(
      dialog(page, TITLE).getByRole("button", { name: "閉じる", exact: true }),
    ).toBeVisible();
    await workerNavigate(worker, `/#approve&${confirmQuery}`);
    await expect(page).toHaveURL(confirmPage);
  });
});

test.describe("表示中の失効（接続のシート）", () => {
  test.use(iPhone);

  test("送っていないときは閉じて sheet= を外し、履歴を余らせない", async ({ page }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await page.goto("/settings");
    await page.goto("/clients");
    await page.getByRole("main").getByRole("button", { name: TITLE, exact: true }).click();
    await expect(dialog(page, TITLE)).toBeVisible();
    const length = await page.evaluate(() => history.length);
    await harnessCall(page, "revoke");
    await expect(dialog(page, TITLE)).toHaveCount(0);
    await expect(page).toHaveURL(/\/clients$/u);
    await expectNoBodyLock(page);
    expect(await page.evaluate(() => history.length)).toBe(length);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings$/u);
  });

  test("送信中（ガード中）は閉じない。送信は続き、終わったら「×」で閉じられる", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await page.goto("/");
    await page.getByRole("button", { name: TITLE, exact: true }).click();
    const sheet = dialog(page, TITLE);
    await sheet.getByLabel("nostrconnect://").fill(code);
    await sheet.getByRole("button", { name: "内容を確かめる" }).click();
    await sheet.getByRole("button", { name: /^つなぐ（最小）/u }).click();
    await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
    await harnessCall(page, "revoke");
    await expect(sheet.getByText("登録済みの端末でだけ使えます。")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await finishConnect(page, "completed");
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/u);
    await expectNoBodyLock(page);
  });
});

test.describe("手で作った /?sheet=connect#approve&…（R1c の合図は退ける）", () => {
  test.use(iPhone);

  test("確認ページへ移らずハッシュだけ消え、接続のシートが開く。開閉と戻る・進むで戻ってこない", async ({
    page,
  }) => {
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await page.goto("/ui-harness/other");
    await page.goto(`/?sheet=connect#approve&${confirmQuery}`);
    const sheet = dialog(page, TITLE);
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/u);
    await page.getByRole("button", { name: TITLE, exact: true }).click();
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await page.goBack();
    await expect(page).toHaveURL(/\/$/u);
    await page.goForward();
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await page.goBack();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "別のルート" })).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(/\/$/u);
    expect(await page.evaluate(() => location.hash)).toBe("");
  });
});

// 後送りの「逆の順」（閉じる確定の `history.back()` を出したあとに、文書の遷移が始まる）。接続のシートを閉じた直後に
// 通知の URL へ移っても、戻るが着地を取り消さないこと（Chromium。iPhone の実機は 7 章の 11）。
for (const delay of [0, 30]) {
  test(`閉じる確定の戻るの ${delay} ms 後に始まった着地（/#approve&…）も、確認ページへ着く`, async ({
    page,
  }) => {
    await page.setViewportSize(iPhone.viewport);
    await useHarnessApp(page, { phase: "ready", connect: {} });
    await page.goto("/settings");
    await page.goto("/");
    await page.getByRole("button", { name: TITLE, exact: true }).click();
    await expect(dialog(page, TITLE)).toBeVisible();
    await page.evaluate(
      ([query, wait]) => {
        document.querySelector<HTMLButtonElement>("dialog.sheet .sheet-close")?.click();
        setTimeout(() => {
          location.href = `/#approve&${query}`;
        }, wait);
      },
      [confirmQuery, delay] as const,
    );
    await expect(page).toHaveURL(confirmPage);
  });
}
