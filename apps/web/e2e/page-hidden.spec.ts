// t534（M1）: 置き換えられた画面は WebKit の戻る/進むのキャッシュに残り、開いたままの取引（読み取りも）が保存を止めうる。
// 画面が隠れるときに開いていた取引を、次に開いた画面の診断が、種類・ストア名・経過時間で示すことを、本物の配線で確かめる。
// 診断のデータベース自体が止まっている間も、控えから示し、動き出したら記録へ一度だけ写す。
// Playwright の画面は WebKit の戻る/進むのキャッシュに入らないので、`persisted=true` の行と、残った画面が保存を止めることは
// ここでは見えない（診断の停止は、別の生きた画面が書き込みを持ち続けて作る）。
import { expect, test, type Page } from "@playwright/test";
import { records, useHarnessApp } from "./real-entry.ts";

/** 取引を始め、要求をつなぎ続けて、画面が置き換わるか閉じるまで終わらせない。最初の要求が成功したら返る。 */
function hold(
  page: Page,
  database: string,
  stores: string[],
  mode: "readonly" | "readwrite",
): Promise<void> {
  return page.evaluate(
    ([name, scope, kind]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const store = open.result.transaction(scope, kind).objectStore(scope[0] ?? "");
          const next = (): void => {
            store.get("t534").addEventListener("success", () => {
              resolve();
              next();
            });
          };
          next();
        });
      }),
    [database, stores, mode] as const,
  );
}

async function openApp(page: Page): Promise<void> {
  await useHarnessApp(page, { phase: "ready" });
  await page.goto("/ui-harness");
  await expect
    .poll(() => page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name)))
    .toEqual(expect.arrayContaining(["rime", "rime-diagnostics"]));
}

/** 診断の画面に出ている `page-hidden` の行。 */
async function hiddenRows(page: Page): Promise<string[]> {
  return (await records(page)).split("\n").filter((line) => line.includes(" page-hidden "));
}

const id = "[0-9a-f-]{36}";
const others = "(?:,-:r[ow]:[a-z_+]+:\\d+)*";
/** 行の全体。これ以外の項目は無い。 */
function row(...transactions: string[]): RegExp {
  const open = transactions.map((name) => `-:${name.replaceAll("+", "\\+")}:\\d+${others}`);
  return new RegExp(
    `^[0-9TZ:.-]+ ${id} page-hidden doc=${id} persisted=false pending=\\d+ txs=${open.join(",")}$`,
    "u",
  );
}

test("取引を開いたまま置き換えられた画面を、次の画面の診断が種類・ストア名・経過時間で示す", async ({
  page,
}) => {
  await openApp(page);
  await hold(page, "rime", ["device_keys", "meta"], "readonly");
  await hold(page, "rime-diagnostics", ["worker_diagnostics"], "readwrite");

  await page.goto("/diagnostics");
  await expect.poll(() => hiddenRows(page)).toHaveLength(1);
  expect((await hiddenRows(page))[0]).toMatch(row("ro:device_keys+meta", "rw:worker_diagnostics"));
});

test("診断のデータベースが応答しない間も画面は開いて控えを示し、動き出したら一度だけ記録へ写す", async ({
  context,
  page,
}) => {
  await openApp(page);
  const holder = await context.newPage();
  await openApp(holder);
  await hold(holder, "rime-diagnostics", ["worker_diagnostics"], "readwrite");
  await hold(page, "rime", ["device_keys", "meta"], "readonly");

  await page.goto("/diagnostics");
  const status = page.getByRole("status").first();
  await expect(status).toContainText("この端末の記録を読めませんでした。", { timeout: 15_000 });
  await expect.poll(() => hiddenRows(page)).toHaveLength(1);
  const [line] = await hiddenRows(page);
  expect(line).toMatch(row("ro:device_keys+meta"));
  // まだ写せていないので、控えは残っている。
  const saved = (): Promise<string | null> =>
    page.evaluate(() => localStorage.getItem("rime.hidden-pages"));
  expect(JSON.parse((await saved()) ?? "[]")).toHaveLength(1);

  await holder.close();
  await page.reload();
  await expect.poll(async () => (await hiddenRows(page)).includes(line ?? "")).toBe(true);
  await expect.poll(saved).toBe("[]");
  await page.getByRole("button", { name: "更新" }).click();
  await expect(status).toHaveText("");
  expect((await hiddenRows(page)).filter((shown) => shown === line)).toHaveLength(1);
});
