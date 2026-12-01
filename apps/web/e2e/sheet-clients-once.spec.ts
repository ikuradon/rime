import { expect, test } from "@playwright/test";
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
