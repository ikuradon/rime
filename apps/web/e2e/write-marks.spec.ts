/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の値を読む */
// t511（M1）: 保存が止まったとき、始まって終わらないメインの readwrite を持つ画面を、別の画面の診断が名指しできる。
// 保持している画面は、最初の要求が成功した直後にイベントループを止める（凍結の代わり）。凍結した画面は何も書けないので、
// 印は凍結の前に出ていなければならない。待っているだけの画面は名指ししない。試験用のビルドの本物の配線で確かめる。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { records, useHarnessApp } from "./real-entry.ts";

const HOLDER_STORES = "meta+device_keys";
const WAITING_STORES = "meta+ops";
/** 保持する画面が止まる時間。診断を読み終えるまで足りる長さで、試験の終わりに閉じられる。 */
const FREEZE_MS = 20_000;

async function openApp(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await useHarnessApp(page, { phase: "ready" });
  await page.goto("/ui-harness");
  await expect
    .poll(() =>
      page.evaluate(async () => (await indexedDB.databases()).some(({ name }) => name === "rime")),
    )
    .toBe(true);
  return page;
}

/** メインの readwrite を始めたまま持ち、最初の成功の直後に `freezeMs` だけイベントループを止める。 */
function hold(page: Page, freezeMs: number): Promise<void> {
  return page.evaluate(
    (ms) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["meta", "device_keys"], "readwrite");
          const store = tx.objectStore("meta");
          let first = true;
          const next = (): void => {
            store.get("t511").addEventListener("success", () => {
              if (first) {
                first = false;
                // 呼び出し元へ戻してから止める（同じ成功の通知の中で止まる）。
                resolve();
                const until = Date.now() + ms;
                setTimeout(() => {
                  while (Date.now() < until);
                }, 0);
              }
              next();
            });
          };
          next();
        });
      }),
    freezeMs,
  );
}

/** 待つ側の接続は保持の前に開いておく（WebKit は、readwrite の実行中の `open` を待たせることがある）。 */
function connect(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          Reflect.set(globalThis, "rimeWaiterDb", open.result);
          resolve();
        });
      }),
  );
}

/** 保持の後ろに並ぶメインの readwrite（始まらない）。 */
function queue(page: Page): Promise<void> {
  return page.evaluate(() => {
    const db = Reflect.get(globalThis, "rimeWaiterDb") as IDBDatabase;
    db.transaction(["meta", "ops"], "readwrite").objectStore("meta").get("t511");
  });
}

/** 診断の文の先頭にある、保存を持っていたものの部分（次の空行まで）。 */
function holderSection(text: string): string {
  const start = text.indexOf("保存を持っていたもの");
  if (start === -1) return "";
  const end = text.indexOf("\n\n", start);
  return text.slice(start, end === -1 ? undefined : end);
}

async function readHolder(page: Page): Promise<string> {
  await page.getByRole("button", { name: "更新" }).click();
  return holderSection(await records(page));
}

test("始まって終わらない書き込みを持つ画面を、第三の画面の診断が名指しする。待っている画面は名指ししない", async ({
  context,
}) => {
  test.setTimeout(90_000);
  const holder = await openApp(context);
  const waiter = await openApp(context);
  const reader = await openApp(context);
  await connect(waiter);
  await hold(holder, FREEZE_MS);
  await queue(waiter);
  await reader.goto("/diagnostics");

  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain(`stores=${HOLDER_STORES}`);
  const section = await readHolder(reader);
  expect(section).toContain("画面");
  expect(section).not.toContain(WAITING_STORES);
  expect(section.match(/stores=/gu)).toHaveLength(1);
  const text = await records(reader);
  // 持ち主は文の先頭（アプリの版の次）にある。
  expect(text.indexOf("保存を持っていたもの")).toBeLessThan(text.indexOf("controller "));
  // 待っている側は、待っていた書き込みとして別に出る。
  await expect
    .poll(async () => {
      await reader.getByRole("button", { name: "更新" }).click();
      return records(reader);
    })
    .toMatch(
      new RegExp(`待っていた書き込み[\\s\\S]*stores=${WAITING_STORES.replace("+", "\\+")}`, "u"),
    );

  // 強制終了の代わりに、待っている画面と保持する画面を閉じる。診断は持ち主を名指ししたまま残る。
  await waiter.close();
  await holder.close();
  await reader.reload();
  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain(`stores=${HOLDER_STORES}`);
});
