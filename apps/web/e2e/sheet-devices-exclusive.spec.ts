/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/no-await-in-loop, typescript/unbound-method -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書く */
// 失効・失効の取り消しの送信を、ブラウザの中で一回にする（PR #130 のレビュー t279 の F1）。同じアカウント・同じ端末の
// 送信は、ルートのインスタンスの外（Web Lock と保存した印）で排他にする:
// - 送っている間は、別のタブの同じ端末の詳細でも、送れない（「別の画面で…送っています」）。終わったら、一覧を読み直して
//   から送れるようにする（古い一覧のまま二度目を送らない）。
// - 送っている間に再読み込みした（送信の成否が分からないまま入り直した）ときは、一覧を照合するまで送れない。
// 作り物の「サーバ」はタブごとにあるので、ここではサーバの結果ではなく、送信の回数と送れる・送れないを見る。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  devicesLog,
  dialog,
  holdRefresh,
  iPhone,
  setDeviceState,
  useHarnessApp,
} from "./real-entry.ts";

const KIT = "キット 1";
const KIT_KEY = "2".repeat(64);
const LOCK = `rime-send:device:${"a".repeat(64)}:${KIT_KEY}`;
const DONE = LOCK.replace("rime-send:", "rime-send-done:");
const ELSEWHERE =
  "別の画面でこの対象の操作を処理しています。その画面を閉じると、ここで確かめてから続けられます。";
const CHECKING = "前に送った操作の結果を、一覧で確かめています…";
const SEND_BUSY = "処理が重なりました。少し待ってから、操作をもう一度選んでください。";
const UNREADABLE =
  "この端末の保存を読めないため、この端末への操作を止めています。「確かめる」で一覧と保存をもう一度確かめます。";
const UNWRITABLE =
  "この端末の保存に書けないため、操作を保留しています。「確かめる」で保存をもう一度確認できます。失効は、ほかの登録済みの端末からも行えます。";

test.use(iPhone);

async function openKit(page: Page, devices: true | "http" | "fresh-list" = true): Promise<Locator> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices });
  await page.goto("/devices");
  await page
    .getByRole("main")
    .getByRole("button", { name: /^キット 1/u })
    .click();
  const sheet = dialog(page, KIT);
  await expect(sheet).toBeVisible();
  return sheet;
}

/**
 * 送信の印（保存の `rime-send` で始まる鍵）の読み・書き・消しを、`sessionStorage` の `rimeBreakSend`（"get,set,remove"
 * の並び）の間だけ例外にする（保存の障害。再読み込みの後も効く）。
 */
async function breakableStorage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const proto = Storage.prototype;
    const original = { get: proto.getItem, set: proto.setItem, remove: proto.removeItem };
    const broken = (operation: string, key: string): boolean =>
      key.startsWith("rime-send") &&
      (original.get.call(sessionStorage, "rimeBreakSend") ?? "").split(",").includes(operation);
    proto.getItem = function getItem(this: Storage, key: string) {
      if (broken("get", key)) throw new DOMException("broken", "SecurityError");
      return original.get.call(this, key);
    };
    proto.setItem = function setItem(this: Storage, key: string, value: string) {
      if (broken("set", key) || (key.startsWith("rime-send-done:") && broken("done", key)))
        throw new DOMException("broken", "SecurityError");
      original.set.call(this, key, value);
      // Simulate a writer stopping after the durable write and before marker cleanup.
      if (key.startsWith("rime-send-done:") && broken("afterDone", key))
        throw new DOMException("stopped", "SecurityError");
    };
    proto.removeItem = function removeItem(this: Storage, key: string) {
      if (broken("remove", key)) throw new DOMException("broken", "SecurityError");
      original.remove.call(this, key);
    };
  });
}

async function breakStorage(page: Page, operations: string): Promise<void> {
  await page.evaluate((value) => {
    sessionStorage.setItem("rimeBreakSend", value);
  }, operations);
}

async function confirmRevoke(page: Page, sheet: Locator): Promise<void> {
  await sheet.getByRole("button", { name: "失効する" }).click();
  await page
    .getByRole("alertdialog", { name: "失効しますか？" })
    .getByRole("button", { name: "失効する" })
    .click();
}

test("M1: 定期更新が新しい一覧を返しても照合中を出さず、開いている確かめから操作を送れる", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ v: 1, id: crypto.randomUUID(), at: Date.now() }));
  }, DONE);
  const sheet = await openKit(page, "fresh-list");
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  await sheet.getByRole("button", { name: "失効する" }).click();
  const confirm = page.getByRole("alertdialog", { name: "失効しますか？" });
  await expect(confirm).toBeVisible();
  const before = (await devicesLog(page)).refreshCalls;
  await page.evaluate((checking) => {
    const observed = new MutationObserver((changes) => {
      if (
        changes.some((change) =>
          [...change.addedNodes].some((node) => node.textContent?.includes(checking) === true),
        )
      ) {
        sessionStorage.setItem("ordinaryRefreshChecking", "1");
      }
    });
    observed.observe(document.body, { childList: true, subtree: true });
  }, CHECKING);
  await page.clock.fastForward(30_000);
  await expect.poll(async () => (await devicesLog(page)).refreshCalls).toBe(before + 2);
  expect(await page.evaluate(() => sessionStorage.getItem("ordinaryRefreshChecking"))).toBeNull();
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "失効する" }).click();
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  await devicesHook(page, "finishRevoke");
});

test("L1: 共有の読み取りと押下が重なったら送信ゼロのまま案内し、選び直せる", async ({ page }) => {
  const sheet = await openKit(page);
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  await page.evaluate(async (name) => {
    const held = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    addEventListener(
      "releaseSendLock",
      () => {
        released.resolve();
      },
      { once: true },
    );
    void navigator.locks.request(name, { mode: "shared" }, () => {
      held.resolve();
      return released.promise;
    });
    await held.promise;
  }, LOCK);
  await confirmRevoke(page, sheet);
  await expect(sheet.getByText(SEND_BUSY)).toBeVisible();
  await expect(sheet.getByText(ELSEWHERE)).toHaveCount(0);
  expect((await devicesLog(page)).revokeCalls).toBe(0);
  await page.evaluate(() => dispatchEvent(new Event("releaseSendLock")));
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  await devicesHook(page, "finishRevoke");
});

test("送っている間は、別のタブの同じ端末から送れない。終わったら一覧を読み直してから送れる", async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  const a = await openKit(first);
  const b = await openKit(second);
  await confirmRevoke(first, a);
  await expect.poll(async () => (await devicesLog(first)).revokeCalls).toBe(1);
  await expect(b.getByText(ELSEWHERE)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(second)).revokeCalls).toBe(0);
  const before = (await devicesLog(second)).refreshCalls;

  await devicesHook(first, "finishRevoke");
  await expect(a.getByText(/キットを失効する手続きを始めました/u)).toBeVisible();
  // 終わったら、別のタブは一覧を読み直してから送れるようにする。
  await expect(b.getByText(ELSEWHERE)).toHaveCount(0);
  await expect(b.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(second)).refreshCalls).toBeGreaterThan(before);
});

test("失効の取り消しも同じ排他（同じ端末の失効と取り消し）", async ({ context }) => {
  const first = await context.newPage();
  const second = await context.newPage();
  for (const page of [first, second]) {
    await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
    await page.goto("/devices");
    await expect(page.getByRole("main").getByRole("button", { name: /^キット 1/u })).toBeVisible();
    await setDeviceState(page, KIT_KEY, "revocation_pending");
    await page
      .getByRole("main")
      .getByRole("button", { name: /^キット 1/u })
      .click();
  }
  await dialog(first, KIT).getByRole("button", { name: "失効を取り消す" }).click();
  const b = dialog(second, KIT);
  await expect(b.getByText(ELSEWHERE)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効を取り消す" })).toBeDisabled();
  await expect(b.getByRole("button", { name: "失効する" })).toHaveCount(0);
  await expect.poll(async () => (await devicesLog(first)).cancelCalls).toBe(1);
  await devicesHook(first, "finishRevoke");
  await expect(b.getByRole("button", { name: "失効を取り消す" })).toBeEnabled();
});

test("送っている間に再読み込みしたら、一覧を照合するまで送れない", async ({ page }) => {
  const sheet = await openKit(page);
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  // 再読み込みの後の一覧の読み直しを待たせる（送信の成否が分からないまま入り直した）。
  await holdRefresh(page);
  await page.reload();
  const again = dialog(page, KIT);
  await expect(again).toBeVisible();
  await expect(again.getByText(CHECKING)).toBeVisible();
  await expect(again.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
  await devicesHook(page, "releaseRefresh");
  await expect(again.getByText(CHECKING)).toHaveCount(0);
  await expect(again.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
});

test("F1b: 別のタブの送信を見た後に詳細を閉じて開き直しても、一覧を読み直してから送れる", async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  const a = await openKit(first);
  const b = await openKit(second);
  await confirmRevoke(first, a);
  await expect(b.getByText(ELSEWHERE)).toBeVisible();
  await b.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(b).toHaveCount(0);
  await expect.poll(async () => (await devicesLog(first)).revokeCalls).toBe(1);
  await devicesHook(first, "finishRevoke");
  await expect(a.getByText(/キットを失効する手続きを始めました/u)).toBeVisible();
  const before = (await devicesLog(second)).refreshCalls;
  await second
    .getByRole("main")
    .getByRole("button", { name: /^キット 1/u })
    .click();
  const again = dialog(second, KIT);
  await expect(again).toBeVisible();
  // 送り終えた後に始めた一覧の読み直しが済むまで、送れない（古い一覧のまま送らない）。
  await expect.poll(async () => (await devicesLog(second)).refreshCalls).toBeGreaterThan(before);
  await expect(again.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(second)).revokeCalls).toBe(0);
});

test("F1a: 送信の印を読めないときは止め、理由と「確かめる」を出す。読めるようになったら送れる", async ({
  page,
}) => {
  await breakableStorage(page);
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true });
  await page.goto("/settings");
  await breakStorage(page, "get");
  const sheet = await openKit(page);
  await expect(sheet.getByText(UNREADABLE)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeDisabled();
  // 読めない間に「確かめる」を押しても止めたままなことは、単体の試験（send-gate.svelte.spec.ts）で見る。ここで押すと、
  // その確かめ直しと保存の回復が競り合うので押さない。開いたときの確かめ（Web Lock の問い合わせの後に保存を読む）が
  // 済むのを、同じ問い合わせを一回往復させて待ってから、保存を直す。
  await page.evaluate(() => navigator.locks.query());
  await breakStorage(page, "");
  await sheet.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect(sheet.getByText(UNREADABLE)).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
});

test("F1c: 再入場の後に印を消せも更新できもしないときは、送れるとは見せず止める", async ({
  page,
}) => {
  await breakableStorage(page);
  const sheet = await openKit(page);
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  await breakStorage(page, "remove,set");
  await page.reload();
  const again = dialog(page, KIT);
  await expect(again.getByText(UNWRITABLE)).toBeVisible();
  await expect(again.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(page)).revokeCalls).toBe(0);
  await breakStorage(page, "");
  await again.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect(again.getByText(UNWRITABLE)).toHaveCount(0);
  await expect(again.getByRole("button", { name: "失効する" })).toBeEnabled();
});

test("F1d: 応答が分からない失敗（通信）の後は、一覧を照合するまで送れない。確定した誤りでは照合だけで送れる", async ({
  page,
}) => {
  const sheet = await openKit(page);
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  await holdRefresh(page);
  await devicesHook(page, "failRevoke", "network");
  // 通信の失敗は、サーバが受け付けたかが分からない。印を残し、一覧を読み直すまで送らない。
  await expect(sheet.getByText(CHECKING)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect(
    await page.evaluate(() =>
      localStorage.getItem(`rime-send:device:${"a".repeat(64)}:${"2".repeat(64)}`),
    ),
  ).not.toBeNull();
  await devicesHook(page, "releaseRefresh");
  await expect(sheet.getByText(CHECKING)).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect(
    await page.evaluate(() =>
      localStorage.getItem(`rime-send:device:${"a".repeat(64)}:${"2".repeat(64)}`),
    ),
  ).toBeNull();

  // サーバが答えた誤り（確定した結果）では、印は残らない。
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(2);
  await devicesHook(page, "failRevoke", "conflict");
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect(
    await page.evaluate(() =>
      localStorage.getItem(`rime-send:device:${"a".repeat(64)}:${"2".repeat(64)}`),
    ),
  ).toBeNull();
});

test("F1c-2: 書き込みが戻れば、削除の失敗が続いていても「確かめる」で送れるようになる", async ({
  page,
}) => {
  await breakableStorage(page);
  const sheet = await openKit(page);
  await confirmRevoke(page, sheet);
  await expect.poll(async () => (await devicesLog(page)).revokeCalls).toBe(1);
  await breakStorage(page, "remove,set");
  await page.reload();
  const again = dialog(page, KIT);
  await expect(again.getByText(UNWRITABLE)).toBeVisible();
  // 書き込みだけが戻った（削除の失敗は続く）。
  await breakStorage(page, "remove");
  await again.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect(again.getByText(UNWRITABLE)).toHaveCount(0);
  await expect(again.getByRole("button", { name: "失効する" })).toBeEnabled();
});

test("F1b-2: 保存した完了の時刻が未来でも、開いたら一覧を照合して送れるようになる", async ({
  page,
}) => {
  await page.addInitScript(
    (key) => {
      localStorage.setItem(`rime-send-done:${key}`, String(Date.now() + 3_600_000));
    },
    `device:${"a".repeat(64)}:${KIT_KEY}`,
  );
  const sheet = await openKit(page);
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeEnabled();
  await expect(sheet.getByText(CHECKING)).toHaveCount(0);
  expect((await devicesLog(page)).refreshCalls).toBeGreaterThan(0);
});

test("F1b-1: 世代を書けない間は二つの文書を止め、発行直後に送信元を閉じても同じ世代を回収する", async ({
  context,
}) => {
  const first = await context.newPage();
  const second = await context.newPage();
  await breakableStorage(first);
  await breakableStorage(second);
  const a = await openKit(first);
  await breakStorage(first, "done");
  await confirmRevoke(first, a);
  await expect.poll(async () => (await devicesLog(first)).revokeCalls).toBe(1);
  await devicesHook(first, "finishRevoke");
  await expect(a.getByText(UNWRITABLE)).toBeVisible();
  await a.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect(a.getByText(UNWRITABLE)).toBeVisible();
  await expect(a.getByRole("button", { name: "失効を取り消す" })).toBeDisabled();

  await second.goto("/settings");
  await breakStorage(second, "done");
  const b = await openKit(second);
  await expect(b.getByText(UNWRITABLE)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
  expect((await devicesLog(second)).revokeCalls).toBe(0);
  const marker = await second.evaluate((key) => localStorage.getItem(key), LOCK);
  expect(marker).not.toBeNull();
  expect(await second.evaluate((key) => localStorage.getItem(key), DONE)).toBeNull();

  await breakStorage(first, "afterDone");
  await a.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect.poll(() => second.evaluate((key) => localStorage.getItem(key), DONE)).not.toBeNull();
  const generation = await second.evaluate((key) => localStorage.getItem(key), DONE);
  expect(await second.evaluate((key) => localStorage.getItem(key), LOCK)).toBe(marker);
  await first.close();

  await breakStorage(second, "");
  await holdRefresh(second);
  await b.getByRole("button", { name: "確かめる", exact: true }).click();
  await expect(b.getByText(CHECKING)).toBeVisible();
  await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
  await devicesHook(second, "releaseRefresh");
  await expect(b.getByRole("button", { name: "失効する" })).toBeEnabled();
  expect(await second.evaluate((key) => localStorage.getItem(key), LOCK)).toBeNull();
  expect(await second.evaluate((key) => localStorage.getItem(key), DONE)).toBe(generation);
  expect((await devicesLog(second)).revokeCalls).toBe(0);
  await confirmRevoke(second, b);
  await expect.poll(async () => (await devicesLog(second)).revokeCalls).toBe(1);
  await devicesHook(second, "finishRevoke");
});

test("L116-2: 送信前の保存が失敗すると失効と取消は送らず、回復後は選び直せる", async ({ page }) => {
  await breakableStorage(page);
  const sheet = await openKit(page);
  await breakStorage(page, "set");
  await confirmRevoke(page, sheet);
  await expect(sheet.getByText(UNWRITABLE)).toBeVisible();
  await expect(sheet.getByRole("button", { name: "失効する" })).toBeDisabled();
  await setDeviceState(page, KIT_KEY, "revocation_pending");
  await expect(sheet.getByRole("button", { name: "失効を取り消す" })).toBeDisabled();
  await sheet.getByRole("button", { name: "確かめる", exact: true }).click();
  await sheet.getByRole("button", { name: "失効を取り消す" }).click();
  await expect(sheet.getByText(UNWRITABLE)).toBeVisible();
  expect(await devicesLog(page)).toMatchObject({ revokeCalls: 0, cancelCalls: 0 });
  await breakStorage(page, "");
  await sheet.getByRole("button", { name: "確かめる", exact: true }).click();
  await sheet.getByRole("button", { name: "失効を取り消す" }).click();
  await expect.poll(async () => (await devicesLog(page)).cancelCalls).toBe(1);
  await devicesHook(page, "finishRevoke");
  expect((await devicesLog(page)).revokeCalls).toBe(0);
});

for (const stalled of ["headers", "body"] as const) {
  test(`L116-1: ${stalled} の時間切れで鍵を放し、別文書で照合するまで印を保つ`, async ({
    context,
  }) => {
    const first = await context.newPage();
    const second = await context.newPage();
    await first.addInitScript((phase) => {
      const fetchReal = globalThis.fetch.bind(globalThis);
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => {
        sessionStorage.setItem("sendTimeout", String(ms));
        return timeout(ms);
      };
      globalThis.fetch = (input, init) => {
        if (typeof input !== "string" || !/\/revoke(?:\/cancel)?$/u.test(input))
          return fetchReal(input, init);
        const attempts = Number(sessionStorage.getItem("sendAttempts") ?? "0");
        sessionStorage.setItem("sendAttempts", String(attempts + 1));
        // Use the product API client with a transport that does not settle on abort.
        if (phase === "headers") return new Promise<Response>(() => {});
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>()));
      };
    }, stalled);
    const a = await openKit(first, "http");
    const b = await openKit(second);
    await holdRefresh(first);
    await holdRefresh(second);
    if (stalled === "headers") {
      await confirmRevoke(first, a);
    } else {
      await setDeviceState(first, KIT_KEY, "revocation_pending");
      await a.getByRole("button", { name: "失効を取り消す" }).click();
    }
    await expect(b.getByText(ELSEWHERE)).toBeVisible();
    await expect(b.getByRole("button", { name: "失効する" })).toBeDisabled();
    await expect(a.getByText(/操作の応答が時間内に届きませんでした/u)).toBeVisible({
      timeout: 14_000,
    });
    await expect(b.getByText(CHECKING)).toBeVisible({ timeout: 3000 });
    expect(await second.evaluate((key) => localStorage.getItem(key), LOCK)).not.toBeNull();
    expect(
      await first.evaluate(() => ({
        timeout: sessionStorage.getItem("sendTimeout"),
        attempts: sessionStorage.getItem("sendAttempts"),
      })),
    ).toEqual({ timeout: "10000", attempts: "1" });
    expect(await devicesLog(second)).toMatchObject({ revokeCalls: 0, cancelCalls: 0 });
    await devicesHook(second, "releaseRefresh");
    await expect(b.getByRole("button", { name: "失効する" })).toBeEnabled();
    expect(await second.evaluate((key) => localStorage.getItem(key), LOCK)).toBeNull();
  });
}
