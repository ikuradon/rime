/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の値を読む */
// t511（M1）: 保存が止まったとき、始まって終わらないメインの readwrite を持つ画面か service worker を、別の画面の診断が
// 名指しできる。保持している画面は、最初の要求が成功した直後にイベントループを止める（凍結の代わり）。凍結した画面は何も
// できないので、印は凍結の前にロックの管理側へ届いていなければならない。待っているだけの画面は名指ししない。
// 試験用のビルドの本物の配線で確かめる。
import { expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { records, useHarnessApp } from "./real-entry.ts";

const HOLDER_STORES = "meta+device_keys";
const WAITING_STORES = "meta+ops";
/** 保持する画面が止まる時間。診断を読み終えるまで足りる長さで、試験の終わりに閉じられる。 */
const FREEZE_MS = 20_000;
/** service worker が書き込みを持つ時間。待った書き込みが停止を見て、診断を読み終えるまで足りる。 */
const HOLD_MS = 10_000;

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

/** 保持の後ろに並ぶメインの readwrite（始まらない）。 */
function queue(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          open.result.transaction(["meta", "ops"], "readwrite").objectStore("meta").get("t511");
          resolve();
        });
      }),
  );
}

/** 診断の文の、`title` で始まる部分（次の空行か、次の見出しの前まで）。 */
function section(text: string, title: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(title));
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith("  "));
  return [lines[start], ...rest.slice(0, end === -1 ? undefined : end)].join("\n");
}

/** 停止を見た画面が記録に残した、保存を持っていたもの。 */
async function readHolder(page: Page): Promise<string> {
  await page.getByRole("button", { name: "更新" }).click();
  return section(await records(page), "保存を持っていたもの");
}

/** メインの readwrite を `ms` の間だけ持ち、そのあと終わらせる。 */
function holdFor(page: Page, ms: number): Promise<void> {
  return page.evaluate(
    (time) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["meta", "device_keys"], "readwrite");
          const until = Date.now() + time;
          const next = (): void => {
            tx.objectStore("meta")
              .get("t511")
              .addEventListener("success", () => {
                resolve();
                if (Date.now() < until) next();
              });
          };
          next();
        });
      }),
    ms,
  );
}

/** メインの readwrite を頼んだ直後に、イベントループを `ms` だけ止める。 */
function queueThenStop(page: Page, ms: number): Promise<void> {
  return page.evaluate(
    (time) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["meta", "device_accounts"], "readwrite");
          tx.objectStore("meta").get("t511");
          resolve();
          const until = Date.now() + time;
          setTimeout(() => {
            while (Date.now() < until);
          }, 0);
        });
      }),
    ms,
  );
}

/** service worker の中で、readwrite を `ms` の間だけ持ち、その後ろにもう一つ並べる。 */
function holdAndQueueInWorker(worker: Worker, ms: number): Promise<void> {
  return worker.evaluate(
    (time) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("database unavailable"));
        });
        open.addEventListener("success", () => {
          const tx = open.result.transaction(["meta", "device_keys"], "readwrite");
          const until = Date.now() + time;
          let queued = false;
          const next = (): void => {
            tx.objectStore("meta")
              .get("t511")
              .addEventListener("success", () => {
                if (!queued) {
                  queued = true;
                  const waiting = open.result.transaction(["meta", "ops"], "readwrite");
                  waiting.objectStore("meta").get("t511");
                  resolve();
                }
                if (Date.now() < until) next();
              });
          };
          next();
        });
      }),
    ms,
  );
}

test("始まって終わらない書き込みを持つ画面を、第三の画面の診断が名指しする。待っている画面は名指ししない", async ({
  context,
}) => {
  test.setTimeout(90_000);
  const holder = await openApp(context);
  const waiter = await openApp(context);
  const reader = await openApp(context);
  await hold(holder, FREEZE_MS);
  await queue(waiter);
  await reader.goto("/diagnostics");

  // 待っている画面が停止を見て、記録を残す。
  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain(`stores=${HOLDER_STORES}`);
  const recorded = await readHolder(reader);
  expect(recorded).toContain("画面");
  expect(recorded).not.toContain(WAITING_STORES);
  expect(recorded.match(/stores=/gu)).toHaveLength(1);
  const text = await records(reader);
  // 持ち主は文の先頭（アプリの版の次）にある。止まっている間は、今の持ち主としても出る。
  const live = section(text, "今、保存を持っているもの");
  expect(live).toContain(`stores=${HOLDER_STORES}`);
  expect(live).not.toContain(WAITING_STORES);
  expect(text.indexOf("保存を持っていたもの")).toBeLessThan(text.indexOf("controller "));
  // 待っている側は、待っていた書き込みとして別に出る。
  expect(section(text, "待っていた書き込み")).toContain(`stores=${WAITING_STORES}`);

  // 強制終了の代わりに、待っている画面と保持する画面を閉じる。記録は持ち主を名指ししたまま残る。
  await waiter.close();
  await holder.close();
  await reader.reload();
  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain(`stores=${HOLDER_STORES}`);
});

test("並んですぐ止まった画面は、待っていた書き込みとして残り、持ち主がいないとは書かない", async ({
  context,
}) => {
  test.setTimeout(90_000);
  const holder = await openApp(context);
  const stopped = await openApp(context);
  const waiter = await openApp(context);
  const reader = await openApp(context);
  // 先の持ち主は 1 秒で終わる。
  await holdFor(holder, 1000);
  // 並んだあと 2 秒たつ前に止まる。データベースは後でこの画面の書き込みを始め、この画面が持ったままになる。
  await queueThenStop(stopped, FREEZE_MS);
  await queue(waiter);
  await reader.goto("/diagnostics");

  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain("始まった書き込みの記録はありません");
  const text = await records(reader);
  expect(section(text, "待っていた書き込み")).toContain("stores=meta+device_accounts");
  expect(text).toContain("持ち主がいないとは限りません");
  await stopped.close();
});

test("service worker が持つ始まった書き込みは、待った SW 自身の記録でサービスワーカーと名指しする", async ({
  context,
}) => {
  test.setTimeout(90_000);
  const reader = await openApp(context);
  await expect.poll(() => context.serviceWorkers().length).toBeGreaterThan(0);
  const [worker] = context.serviceWorkers();
  await reader.waitForFunction(() => navigator.serviceWorker.controller !== null);
  // SW の中で、始めた readwrite を `HOLD_MS` の間だけ持ち続け、その後ろに SW の readwrite をもう一つ並べる。
  // 画面の書き込みは待たないので、この停止を記録できるのは SW だけ。
  if (worker !== undefined) await holdAndQueueInWorker(worker, HOLD_MS);
  await reader.goto("/diagnostics");

  await expect
    .poll(() => readHolder(reader), { timeout: 15_000 })
    .toContain(`stores=${HOLDER_STORES}`);
  const recorded = await readHolder(reader);
  expect(recorded).toContain("サービスワーカー");
  expect(recorded).not.toContain(WAITING_STORES);
  expect(await records(reader)).toMatch(/ write-snapshot [^\n]* run=/u);
  // 持ち主が終わると、待っていた書き込みが始まり、どれだけ待ったかが停止の記録に足される（遅いだけの書き込みと分かる）。
  await expect
    .poll(
      async () => {
        await reader.getByRole("button", { name: "更新" }).click();
        return records(reader);
      },
      { timeout: 20_000 },
    )
    .toMatch(/この停止を記録した書き込みは \d+ 秒待って始まりました/u);
});
