import { expect, test, type Page } from "@playwright/test";
import {
  block,
  button,
  callsOf,
  CONNECTED,
  held,
  hook,
  idle,
  markCount,
  openClient,
  start,
} from "./clients-support.ts";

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

async function failPublication(page: Page) {
  await page.evaluate(() => {
    // oxlint-disable-next-line typescript/unbound-method -- Apply the original to this store.
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if (
        typeof value === "object" &&
        value !== null &&
        "key" in value &&
        typeof value.key === "string" &&
        value.key.startsWith(`client:${"12".repeat(32)}:`) &&
        "marker" in value &&
        value.marker === null
      ) {
        IDBObjectStore.prototype.put = original;
        this.transaction.abort();
      }
      return original.call(this, value, key);
    };
  });
}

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
