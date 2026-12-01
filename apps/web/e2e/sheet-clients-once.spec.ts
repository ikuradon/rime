import { expect, test, type Page } from "@playwright/test";
import {
  block,
  button,
  callsOf,
  clientSheet,
  clientsLog,
  closeClientSheet,
  CONNECTED,
  held,
  hook,
  idle,
  markCount,
  openClient,
  start,
} from "./clients-support.ts";

test("G3: Web Locks が使えないときは対応ブラウザでの再開を案内する", async ({ page }) => {
  await start(page, true);
  const shown = await openClient(page, CONNECTED);
  await page.evaluate(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await button(shown, "すべての許可を取り消す").click();
  await idle(page);
  expect(await callsOf(page, "restrictClient")).toBe(0);
  await expect(shown.getByText(/対応するブラウザ/u)).toBeVisible({ timeout: 2_000 });
  await expect(shown.getByText(/この端末の記録を読めないため/u)).toHaveCount(0);
  await expect(button(shown, "確かめる")).toHaveCount(0);

  await closeClientSheet(page);
  const lists = await callsOf(page, "listClients");
  await button(page, "一覧を更新する").click();
  await idle(page);
  expect(await callsOf(page, "listClients")).toBe(lists + 1);
  await expect(page.getByText(/対応するブラウザ/u)).toBeVisible();
});

// L134 N2: シートを開いている間の毎秒の見直し（`loadMarks`）が同じ案内で上書きするので、上の試験だけでは、押した操作や
// 一覧の更新そのものが出す理由を確かめられない。見直しを止めた画面と、シートを開かない一覧だけの画面で確かめる。
test("G3（N2）: 毎秒の見直しが無くても、押した操作の拒否が対応ブラウザでの再開を案内する", async ({
  page,
}) => {
  await start(page, true);
  const shown = await openClient(page, CONNECTED);
  // 見直しは画面が見えているときだけ走る。visibilitychange は送らないので、再読み込みも走らない。
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
  });
  await button(shown, "すべての許可を取り消す").click();
  await idle(page);
  expect(await callsOf(page, "restrictClient")).toBe(0);
  await expect(shown.getByText(/対応するブラウザ/u)).toBeVisible();
  await expect(page.getByText(/この端末の記録を読めないため/u)).toHaveCount(0);
  await expect(button(shown, "確かめる")).toHaveCount(0);
});

test("G3（N2）: シートを開かずに一覧を更新すると、自動の再開を始めず対応ブラウザでの再開を案内する", async ({
  page,
}) => {
  await start(page, true);
  const before = (await clientsLog(page)).calls;
  await page.evaluate(() => {
    Object.defineProperty(navigator, "locks", {
      get() {
        throw new DOMException("Web Locks are not allowed here", "SecurityError");
      },
      configurable: true,
    });
  });
  await button(page, "一覧を更新する").click();
  await idle(page);
  const after = (await clientsLog(page)).calls;
  expect(after["listClients"]).toBe((before["listClients"] ?? 0) + 1);
  expect(after["resumeApprovals"] ?? 0).toBe(before["resumeApprovals"] ?? 0);
  expect(after["resumeLogouts"] ?? 0).toBe(before["resumeLogouts"] ?? 0);
  await expect(clientSheet(page)).toHaveCount(0);
  await expect(page.getByText(/対応するブラウザ/u)).toBeVisible();
  await expect(page.getByText(/この端末の記録を読めないため/u)).toHaveCount(0);
});

test("M5: 別タブの正常な完了後は古い一覧から送らない", async ({ page: second, context }) => {
  await start(second, true);
  const shown = await openClient(second, CONNECTED);
  const first = await context.newPage();
  await start(first, true);
  await block(first, await openClient(first, CONNECTED));
  await idle(first);
  expect(await callsOf(first, "restrictClient")).toBe(1);
  await button(shown, "すべての許可を取り消す").click();
  await idle(second);
  expect(await callsOf(second, "restrictClient")).toBe(0);
  await expect(shown.getByText(/表示している一覧が古いため/u)).toBeVisible();
});

test("別タブを追記の応答前に閉じても、新しい ID を送る前に同じ試みを確かめる", async ({
  page: second,
  context,
}) => {
  await start(second, true);
  const shown = await openClient(second, CONNECTED);
  const first = await context.newPage();
  await start(first, true);
  await hook(first, "hold", "restrictClient");
  await block(first, await openClient(first, CONNECTED));
  await expect.poll(() => held(first)).toBe(1);
  await expect.poll(() => markCount(second)).toBe(1);
  await first.close();
  await button(shown, "すべての許可を取り消す").click();
  await idle(second);
  expect(await callsOf(second, "restrictClient")).toBe(0);
  await expect(shown.getByText("前の操作の結果をまだ確かめられていません。")).toBeVisible();
  await button(shown, "確かめる").click();
  await button(shown, "前の操作を続ける").click();
  await expect(shown.getByText(/前の操作は、権限の記録に書かれました/u)).toBeVisible();
  expect(await markCount(second)).toBe(0);
});

type SavedAction =
  | "show"
  | "resume"
  | "attempted"
  | "marks"
  | "whenReleased"
  | "fresh"
  | "observeApproval"
  | "recheck"
  | "recoverLogout";

function saved(page: Page, action: SavedAction, kind?: "approval" | "logout"): Promise<unknown> {
  return page.evaluate(
    ([name, mode]) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- browser fixture hooks
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as {
        savedClients: Record<SavedAction, (kind?: "approval" | "logout") => unknown>;
      };
      return hooks.savedClients[name](mode);
    },
    [action, kind] as const,
  );
}

async function failPublication(page: Page, account = "12".repeat(32)) {
  await page.evaluate((accountId) => {
    // oxlint-disable-next-line typescript/unbound-method -- Apply the original to this store.
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (
        typeof value === "object" &&
        value !== null &&
        "key" in value &&
        typeof value.key === "string" &&
        value.key.startsWith(`client:${accountId}:`) &&
        "marker" in value &&
        value.marker === null
      ) {
        IDBObjectStore.prototype.put = original;
        this.transaction.abort();
      }
      return original.call(this, value, key);
    };
  }, account);
}

async function savedHttpSection(page: Page, account: string): Promise<void> {
  await page.evaluate(
    (key) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime-client-marks", 1);
        open.addEventListener("upgradeneeded", () => {
          open.result.createObjectStore("marks", { keyPath: "key" });
        });
        open.addEventListener("error", () => {
          reject(open.error ?? new Error("could not open marks"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const tx = db.transaction("marks", "readwrite");
          tx.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          tx.addEventListener("abort", () => {
            db.close();
            reject(tx.error ?? new Error("could not save marker"));
          });
          const generation = crypto.randomUUID();
          tx.objectStore("marks").put({
            key,
            v: 1,
            generation,
            marker: { v: 1, id: crypto.randomUUID(), at: Date.now(), state: "unknown", generation },
          });
        });
      }),
    `client:${account}:${CONNECTED}`,
  );
}

test("G2: HTTP の印だけでも完了世代の保存が回復するまで確かめる手段を保つ", async ({ page }) => {
  await start(page, true);
  const shown = await openClient(page, CONNECTED);
  const account = "a".repeat(64);
  await savedHttpSection(page, account);
  expect(await markCount(page)).toBe(0);
  const check = button(shown, "確かめる");
  await expect(check).toBeVisible();
  await failPublication(page, account);
  await check.click();
  await expect(shown.getByText(/照合結果をこの端末に保存できませんでした/u)).toBeVisible();
  await check.click();
  await expect(check).toBeHidden();
  await expect(shown.getByText(/照合結果をこの端末に保存できませんでした/u)).toHaveCount(0);
  expect(await callsOf(page, "restrictClient")).toBe(0);
});

test("保存済みの承認を確定中に閉じ、別タブで完了世代の保存をやり直す", async ({
  page: second,
  context,
}) => {
  await start(second, true);
  await saved(second, "show");
  const first = await context.newPage();
  await start(first, true);
  await saved(first, "resume", "approval");
  await expect.poll(() => saved(first, "attempted")).toBe("confirm_session");
  await first.close();
  await saved(second, "whenReleased");
  expect(await saved(second, "fresh")).toBe("pending");

  await saved(second, "observeApproval");
  await failPublication(second);
  expect(await saved(second, "recheck")).toMatchObject({
    settled: [],
    pending: [{ outcome: "recorded" }],
  });
  expect(await saved(second, "fresh")).toBe("pending");
  expect(await saved(second, "recheck")).toMatchObject({
    settled: ["recorded"],
    pending: [],
  });
  expect(await saved(second, "marks")).toEqual([]);
  expect(await saved(second, "fresh")).toBe("stale");
});

test("保存済みの切断を最初の追記中に閉じ、別タブで同じ ID と元の世代で続ける", async ({
  page: second,
  context,
}) => {
  await start(second, true);
  await saved(second, "show");
  const first = await context.newPage();
  await start(first, true);
  await saved(first, "resume", "logout");
  await expect.poll(() => saved(first, "attempted")).toBe("restrict");
  await first.close();
  await saved(second, "whenReleased");
  const id = "ab".repeat(32);
  expect(await saved(second, "marks")).toMatchObject([
    { operationId: id, logout: { generation: 7 }, attempts: [{ seq: 4 }] },
  ]);
  expect(await saved(second, "fresh")).toBe("pending");
  expect(await saved(second, "recoverLogout")).toEqual([
    expect.objectContaining({ op_id: id, expected_generation: 7 }),
  ]);
});
