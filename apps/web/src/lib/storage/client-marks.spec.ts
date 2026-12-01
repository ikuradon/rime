// 結果不明の印の保存先の、本物の IndexedDB のエラー（t319 の F3）。fake-indexeddb の本物の要求のエラー（同じ鍵の
// `add` の ConstraintError）で、拒否は一つだけ呼び出し側へ届き、未処理の拒否が出ないこと。
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { freshFactory } from "./test-support.ts";
import { clientMarkStore, withMarkStore } from "./client-marks.ts";

let unhandled: unknown[] = [];
const record = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  globalThis.indexedDB = freshFactory();
  unhandled = [];
  process.on("unhandledRejection", record);
});
afterEach(() => {
  process.off("unhandledRejection", record);
});

test("F3: 要求のエラーは一回だけ拒否として返り、トランザクションの中断は未処理の拒否にならない", async () => {
  await withMarkStore("readwrite", (store) => store.add({ key: "k" }));
  await expect(
    withMarkStore("readwrite", (store) => store.add({ key: "k" })),
  ).rejects.toMatchObject({ name: "ConstraintError" });
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(unhandled).toEqual([]);
  // 失敗したトランザクションは書いていない。成功は、トランザクションの完了の後にだけ返る。
  expect(await clientMarkStore.all()).toEqual([{ key: "k" }]);
});
