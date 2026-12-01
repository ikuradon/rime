/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザ・SW の中の値を読む */
// 追加のシートの中の D1 の照合（docs/ui-sheets.md 6.3 の UI-S4 のゲート: S5 の前の形）。今の照合の部品と導線のまま、
// 追加のシートの中から始め、結果（成功の「端末が追加されました。」と失敗の理由）が今のとおり出る。照合の途中は、段階の
// 切り替え・閉じようとした操作・拒んだ戻るで、照合の部品を外さない（試行は一回のまま）。止め方は照合の画面のボタンの
// まま（4.3 の確かめの窓は S5）。あわせて、追加のシートの再読み込み・直リンク（3.3）と、ガード中の着地（R1c）。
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
  settled,
  useHarnessApp,
} from "./real-entry.ts";
import { confirmQuery, controlled } from "./support.ts";

const TITLE = "端末を追加";
const SID = "ab".repeat(16);
const HOLD =
  "照合の途中は、このシートを閉じません。止めるときは、照合の画面の中止のボタンを押してください。";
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
  await sheet.getByLabel("照合コード（カメラなし）").fill(SID.toUpperCase());
  await sheet.getByRole("button", { name: "絵文字で照合する" }).click();
  await expect(sheet.getByRole("region", { name: "絵文字で照合する" })).toBeVisible();
  return sheet;
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`追加のシートの中の照合（${label}）`, () => {
    test.use(device);

    test("照合を始めて「同じ」、照合済みで「端末が追加されました。」。途中は閉じず、照合の部品を外さない", async ({
      page,
    }) => {
      await start(page);
      const before = await page.evaluate(() => history.length);
      await openAdd(page);
      const sheet = await startSas(page);
      // 照合コードは URL・履歴に入れない（3.1）。
      expect(page.url()).not.toContain(SID);
      expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain(SID);
      await expect(sheet.getByText("相手の端末の応答を待っています…")).toBeVisible();
      // 背景・「×」・Esc・戻る: 閉じず、理由の一行だけ（照合の部品は外れない）。
      await page.mouse.click(5, 5);
      await expect(sheet.getByRole("status").filter({ hasText: HOLD })).toBeVisible();
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await page.goBack();
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      if (label !== "PC") await dragDown(page, 140);
      await page
        .locator('nav a[href="/history"]')
        .first()
        .evaluate((link: HTMLElement) => {
          link.click();
        });
      await expect(page).toHaveURL(/\/devices\?sheet=add$/u);
      await expect(sheet).toBeVisible();
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
      // 相手の応答が来て、絵文字の比べ合いに進む（段階が変わっても部品は付いたまま）。
      await devicesHook(page, "sasCompare");
      await expect(sheet.getByRole("button", { name: "7 個とも同じ順で同じ" })).toBeVisible();
      await sheet.getByRole("button", { name: "7 個とも同じ順で同じ" }).click();
      await expect(
        sheet.getByText("この端末では「同じ」を選びました。相手の端末の確認を待っています…"),
      ).toBeVisible();
      await expect(sheet.getByRole("status").filter({ hasText: HOLD })).toBeVisible();
      await devicesHook(page, "sasVerify");
      await expect(sheet.getByText(ADDED)).toBeVisible();
      // 照合の試行が終わったら、ガードから来た理由の一行は消す（2.3）。
      await expect(sheet.getByText(HOLD)).toHaveCount(0);
      await expect(sheet.getByRole("button", { name: "照合画面を閉じる" })).toBeVisible();
      // 照合の段階を進めても、試行は一回のまま（部品を付け直していない）。
      expect(await devicesLog(page)).toMatchObject({ sasCalls: 1, aborted: 0 });
      // 試行が終わったので、ガードは外れ、「×」で閉じる。成功の文は一覧の上に移る（一か所だけ）。
      await sheet.getByRole("button", { name: "閉じる", exact: true }).click();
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
      await expect(sheet.getByLabel("照合コード（カメラなし）")).toBeVisible();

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
      await expect(addSheet(page).getByLabel("照合コード（カメラなし）")).toHaveValue("");
    });
  });
}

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
