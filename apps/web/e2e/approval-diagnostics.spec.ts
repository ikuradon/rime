/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 一つの流れを順に書き、ページと SW の中の値を読む */
// R1d-2 の診断（docs/r1d2-plan.md 4）を Chromium で通す。試しのページの本物の見張り（watchSharedApprovals）と
// 実際に登録した SW で:
// - 見張りの起動・発見・シートの帯の表示・帯のリンクの行が、変化のときだけ一度ずつ書かれ、時刻の順に並ぶ。
// - ページが controller に問い合わせた実行の場の ID が、同じ SW のグローバルが処理した push の行の ID と一致する。
// - SW を止めて起こし直すと、ID が変わる。
// - 行に URL・オリジン・アカウントを写さない。
import { expect, test, type Page, type Worker } from "@playwright/test";
import { button, confirmQuery, controlled, openSheet } from "./support.ts";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const job = "c".repeat(64);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface Row {
  at: number;
  event: string;
  attempt: string;
  job?: string;
  fence?: number;
  count?: number;
  trigger?: string;
  state?: string;
  surface?: string;
  source?: string;
  result?: string;
  doc?: string;
  run?: string;
}

function rows(page: Page): Promise<Row[]> {
  return page.evaluate(async () => {
    // B1: the ring lives in its own database. Do not create it before the app does.
    if (!(await indexedDB.databases()).some(({ name }) => name === "rime-diagnostics")) return [];
    return new Promise<Row[]>((resolve, reject) => {
      const failed = () => {
        reject(new Error("diagnostics unavailable"));
      };
      const open = indexedDB.open("rime-diagnostics");
      open.addEventListener("error", failed);
      open.addEventListener("success", () => {
        const db = open.result;
        const request = db
          .transaction("worker_diagnostics", "readonly")
          .objectStore("worker_diagnostics")
          .get("events");
        request.addEventListener("success", () => {
          db.close();
          resolve((request.result as Row[] | undefined) ?? []);
        });
        request.addEventListener("error", () => {
          db.close();
          failed();
        });
      });
    });
  });
}

async function only(page: Page, event: string): Promise<Row[]> {
  return (await rows(page)).filter((row) => row.event === event);
}

/** SW の中で push を一つ処理させ、その push の行の実行の場の ID を返す。 */
async function push(page: Page, worker: Worker): Promise<string | undefined> {
  const before = (await only(page, "push-windows")).length;
  await worker.evaluate(async () => {
    const pending: Promise<unknown>[] = [];
    const event = new PushEvent("push", { data: JSON.stringify({ type: "unknown" }) });
    Object.defineProperty(event, "waitUntil", {
      value: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    });
    dispatchEvent(event);
    // waitUntil can add promises while the earlier ones run.
    // oxlint-disable-next-line eslint/no-await-in-loop
    for (let i = 0; i < pending.length; ++i) await pending[i]?.catch(() => {});
  });
  await expect.poll(async () => (await only(page, "push-windows")).length).toBe(before + 1);
  return (await only(page, "push-windows")).at(-1)?.run;
}

test("発見・帯・リンクの行が順に一度ずつ残り、push と controller の実行の場の ID が一致し、止めると変わる", async ({
  page,
  context,
}) => {
  const worker = await controlled(page);
  await button(page, "本物の見張りを始める（試し）").click();
  await expect(page.getByTestId("watcher")).toHaveText("動いています");

  // 起動の行と、起動の契機での発見。controller の答え（同じ文書の ID）。
  await expect.poll(async () => (await only(page, "approval-worker-run")).length).toBe(1);
  const [started] = await only(page, "approval-watch-started");
  const [found] = await only(page, "approval-found");
  const [startRun] = await only(page, "approval-worker-run");
  expect(started).toMatchObject({ state: "visible", doc: expect.stringMatching(uuid) });
  const doc = started?.doc;
  expect(found).toMatchObject({ job, fence: 1, trigger: "start", doc });
  expect(startRun).toMatchObject({ trigger: "start", result: "ok", doc });
  expect(startRun?.run).toMatch(uuid);
  expect(await only(page, "approval-page-visibility")).toEqual([
    expect.objectContaining({ trigger: "load", state: "visible", doc }),
  ]);

  // 同じ SW のグローバルが処理した push の行は、同じ ID を持つ。
  expect(await push(page, worker)).toBe(startRun?.run);
  // B1: the push ends with push-done in the same SW global, after its other rows.
  await expect.poll(async () => (await only(page, "push-done")).length).toBe(1);
  const pushed = (await only(page, "push-windows")).at(-1);
  expect((await only(page, "push-done"))[0]).toMatchObject({
    attempt: pushed?.attempt,
    run: startRun?.run,
  });

  // シートを開くと、帯の表示を一度だけ記録する（見直しや同じ件数の描き直しでは足さない）。
  await openSheet(page, "ふだんのシート", "plain");
  await page.evaluate(() => {
    (Reflect.get(globalThis, "rimeUiHarness") as { releaseOutcome: () => void }).releaseOutcome();
  });
  const link = page.getByRole("link", { name: "承認待ちが 1 件あります" });
  await expect(link).toBeVisible();
  await expect.poll(async () => (await only(page, "approval-surface-shown")).length).toBe(1);
  // 照合のあとの見直し（約 5 秒）の起こしに、発見したジョブの問い合わせが一度だけ相乗りする。
  await expect
    .poll(async () => (await only(page, "approval-worker-run")).length, { timeout: 10_000 })
    .toBe(2);
  const [, afterFound] = await only(page, "approval-worker-run");
  expect(afterFound).toMatchObject({ trigger: "timer", job, fence: 1, result: "ok", doc });
  expect(afterFound?.run).toBe(startRun?.run);
  expect(await only(page, "approval-surface-shown")).toEqual([
    expect.objectContaining({ surface: "sheet", count: 1, job, fence: 1, doc }),
  ]);
  expect(await only(page, "approval-found")).toHaveLength(1);

  // SW を止めてから、ページの復帰の起こしに相乗りした問い合わせは、新しいグローバルの ID を返す。
  const cdp = await context.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
  });
  await expect.poll(async () => (await only(page, "approval-worker-run")).length).toBe(3);
  const restarted = (await only(page, "approval-worker-run")).at(-1);
  expect(restarted).toMatchObject({ trigger: "pageshow", result: "ok", doc });
  expect(restarted?.run).toMatch(uuid);
  expect(restarted?.run).not.toBe(startRun?.run);

  // 帯のリンクを押すと、押した時点（source=banner・surface=sheet）と、ルートの確定を別々に記録する。
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  await expect.poll(async () => (await only(page, "confirmation-route-committed")).length).toBe(1);
  const all = await rows(page);
  const requested = all.find((row) => row.event === "confirmation-route-requested");
  const committed = all.find((row) => row.event === "confirmation-route-committed");
  const shown = all.find((row) => row.event === "approval-surface-shown");
  expect(requested).toMatchObject({ source: "banner", surface: "sheet", job, doc });
  expect(committed).toMatchObject({ job });
  // 発見 ≤ 帯の表示 ≤ 押下 ≤ ルートの確定（UTC の時刻を対応づけて所要時間を出せる）。
  const times = [found?.at, shown?.at, requested?.at, committed?.at].map(Number);
  expect(times).toEqual(times.toSorted((a, b) => a - b));
  // 帯は、シートが閉じたときに表示の終わりを記録する。
  await expect.poll(async () => (await only(page, "approval-surface-hidden")).length).toBe(1);

  const text = JSON.stringify(await rows(page));
  expect(text).not.toContain(new URL(page.url()).origin);
  expect(text).not.toContain("service-worker");
  expect(text).not.toContain("a".repeat(64));
});
