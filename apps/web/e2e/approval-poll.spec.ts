/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザの中の値を読む */
// R1d-2 本体（docs/r1d2-plan.md 1・2 と「試験と受け入れ」）。本物の入口（`+layout.svelte` の見張りと帯・バナー）を、
// 版 2 の作り物のアカウント（`approvals: true`）で動かす。試験は承認待ちの箱に、SW の push が保存したのと同じ形の
// 行を置くだけで、SW の知らせ（BroadcastChannel・postMessage）は一度も送らない（iPhone で push の中の配送が
// 窓 0 だった形）。
// - (a) 空の箱を読んだ後、ホーム・/clients を前面のままにして置くと、操作なしでホームは確認ページへ、/clients はバナー。
// - (b) シートを開いてから置くと、上の帯が出て URL・入力・焦点・ボタンの位置を保つ。帯のリンクは既存の確認ページへ。
//   S3（接続の入力中）・S5b（SAS の照合中）・S6b（権限の操作のガード中）。押す途中に帯が出ても、元の操作が一度だけ走る。
// - (c) 背面（hidden・freeze）の間に置くと表示も遷移もせず、復帰で直ちに読む。
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  callsOf,
  closeClientSheet,
  CONNECTED,
  hook,
  held,
  openClient,
  loaded,
} from "./clients-support.ts";
import {
  addSheet,
  advanceTo,
  begin,
  confirmWindow as sasConfirmWindow,
  openAdd,
} from "./devices-sas-support.ts";
import {
  connectCalls,
  dialog,
  iPhone,
  pc,
  sasPoint,
  settled,
  useHarnessApp,
  type HarnessApp,
} from "./real-entry.ts";

const ACCOUNT = "a".repeat(64);
const JOB = "c".repeat(64);
const DEADLINE = 4_102_444_800;
const confirmPath = `/confirm?${new URLSearchParams({ account: ACCOUNT, job: JOB, deadline: String(DEADLINE) }).toString()}`;
const confirmPage = new RegExp(`${confirmPath.replaceAll("?", "\\?")}$`, "u");
const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;
/** 帯・バナーまでの目安（docs/r1d2-plan.md「本体の時間の目安」）。CI の揺れを見込まず、そのまま使う。 */
const SURFACE_MS = 3000;
const ROUTE_MS = 8000;

interface Row {
  event: string;
  job?: string;
  trigger?: string;
  surface?: string;
  source?: string;
  result?: string;
}

function hookCall(page: Page, name: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(
    async ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as
        | Record<string, (...rest: unknown[]) => unknown>
        | undefined;
      return await hooks?.[key]?.(...values);
    },
    [name, args] as const,
  );
}

/**
 * 承認待ちの箱（IndexedDB の `approval_mailbox`）に、SW の push が保存するのと同じ形の行を書く・消す。
 * 作り物のアカウントの端末の鍵は `harness-app.ts` の `self`（`1` の 64 桁）。
 */
function mailbox(page: Page, job: string, phase: "ready" | "submitted" | "remove"): Promise<void> {
  return page.evaluate(
    ([id, account, deadline, kind]) =>
      new Promise<void>((resolve, reject) => {
        const device = "1".repeat(64);
        const key = ["shared", account, device, id];
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("mailbox unavailable"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const transaction = db.transaction("approval_mailbox", "readwrite");
          const store = transaction.objectStore("approval_mailbox");
          if (kind === "remove") store.delete(key);
          else
            store.put(
              {
                account,
                device,
                job: id,
                fence: 1,
                deadline,
                expiresAt: deadline,
                client: "d".repeat(64),
                digest: "e".repeat(64),
                display: { appName: "試しのアプリ", method: "connect" },
                phase: kind,
              },
              key,
            );
          transaction.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          transaction.addEventListener("error", () => {
            db.close();
            reject(new Error("mailbox write failed"));
          });
        });
      }),
    [job, ACCOUNT, DEADLINE, phase] as const,
  );
}

const put = (page: Page, job = JOB) => mailbox(page, job, "ready");
const submit = (page: Page) => mailbox(page, JOB, "submitted");
const outcomeRequests = async (page: Page) => (await hookCall(page, "outcomeRequests")) as number;

function rows(page: Page): Promise<Row[]> {
  return page.evaluate(async () => {
    // まだ無い DB を開いて作らない（アプリの版の更新を妨げない）。B1: 診断の記録は専用の DB にある。
    if (!(await indexedDB.databases()).some(({ name }) => name === "rime-diagnostics")) return [];
    return new Promise<Row[]>((resolve, reject) => {
      const open = indexedDB.open("rime-diagnostics");
      open.addEventListener("error", () => {
        reject(new Error("diagnostics unavailable"));
      });
      open.addEventListener("success", () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("worker_diagnostics")) {
          db.close();
          resolve([]);
          return;
        }
        const request = db
          .transaction("worker_diagnostics", "readonly")
          .objectStore("worker_diagnostics")
          .get("events");
        request.addEventListener("success", () => {
          db.close();
          resolve((request.result as Row[] | undefined) ?? []);
        });
      });
    });
  });
}

/** 見張りが起動して、空の箱を一度読み終えるまで待つ。 */
async function watching(page: Page): Promise<void> {
  await expect.poll(() => hookCall(page, "watching")).toBe(true);
  // 起動の読み（start）が終わるだけの間。
  await page.waitForTimeout(300);
}

async function start(page: Page, path: string, config: Partial<HarnessApp> = {}): Promise<void> {
  await useHarnessApp(page, { phase: "ready", approvals: true, ...config });
  await page.goto(path);
  await watching(page);
}

/** SW の知らせが一度も届いていない（受けた行が無い）。 */
async function noHints(page: Page): Promise<void> {
  const events = (await rows(page)).map((row) => row.event);
  expect(events.filter((event) => /^approval-(?:broadcast|message)-/u.test(event))).toEqual([]);
}

const band = (page: Page): Locator => page.locator("dialog.sheet .sheet-approvals");
const bandLink = (page: Page): Locator =>
  page.locator("dialog.sheet").getByRole("link", { name: "承認待ちが 1 件あります" });

interface Layout {
  boxes: ({ x: number; y: number; width: number; height: number } | null)[];
  scroll: number;
  body: { y: number; height: number } | null;
}

async function layout(page: Page, targets: Locator[]): Promise<Layout> {
  const boxes = await Promise.all(targets.map((target) => target.boundingBox()));
  const scroll = await page.locator("dialog.sheet .sheet-body").evaluate((body) => body.scrollTop);
  const box = await page.locator("dialog.sheet .sheet-body").boundingBox();
  return { boxes, scroll, body: box === null ? null : { y: box.y, height: box.height } };
}

/** 帯の出現・件数の更新・消去の前後で、ボタン・本文・スクロールの位置が変わらない。 */
async function bandKeepsLayout(page: Page, targets: Locator[]): Promise<void> {
  await expect(band(page)).toHaveCount(1);
  await expect(band(page)).toHaveText("");
  const before = await layout(page, targets);
  const shown = Date.now();
  await put(page);
  await expect(bandLink(page)).toBeVisible({ timeout: SURFACE_MS });
  test.info().annotations.push({ type: "band-ms", description: String(Date.now() - shown) });
  expect(await layout(page, targets)).toEqual(before);
  await put(page, "f".repeat(64));
  await expect(
    page.locator("dialog.sheet").getByRole("link", { name: "承認待ちが 2 件あります" }),
  ).toBeVisible({ timeout: SURFACE_MS });
  expect(await layout(page, targets)).toEqual(before);
  await mailbox(page, "f".repeat(64), "remove");
  await expect(bandLink(page)).toBeVisible({ timeout: SURFACE_MS });
  await submit(page);
  await expect(band(page)).toHaveText("", { timeout: SURFACE_MS });
  expect(await layout(page, targets)).toEqual(before);
}

/** 押し始め（pointerdown）と離す（pointerup）の間に帯を出しても、同じ座標の元の操作だけが一度走る。 */
async function pressAcrossBand(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box === null) throw new Error("no target");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await put(page);
  await expect(bandLink(page)).toBeVisible({ timeout: SURFACE_MS });
  expect(await target.boundingBox()).toEqual(box);
  await page.mouse.up();
}

async function hide(page: Page, hidden: boolean): Promise<void> {
  // Chromium の headless は前面のまま。ページの見え方（visibilityState）を差し替えて、その通知を送る。
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (value ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

for (const [label, device] of [
  ["iPhone の幅", iPhone],
  ["PC", pc],
] as const) {
  test.describe(`前面のまま（${label}）`, () => {
    test.use(device);

    test("(a) ホーム: 空の箱を読んだ後に置くと、知らせなしで確認ページへ移る", async ({ page }) => {
      await start(page, "/");
      const before = await outcomeRequests(page);
      const saved = Date.now();
      await put(page);
      await expect(page).toHaveURL(confirmPage, { timeout: ROUTE_MS });
      test.info().annotations.push({ type: "route-ms", description: String(Date.now() - saved) });
      // 照合はこのジョブの発見で一度（空の読みでは一度も無い）。
      expect(before).toBe(0);
      expect(await outcomeRequests(page)).toBeGreaterThanOrEqual(1);
      // B1 (t443): the page writes its rows on the next idle tick, so they are polled.
      await expect
        .poll(async () =>
          (await rows(page))
            .filter((row) => row.event === "approval-found")
            .map(({ job, trigger }) => ({ job, trigger })),
        )
        .toEqual([{ job: JOB, trigger: "timer" }]);
      // 着いた確認ページは、箱の行と照合から判断のフォームを出す（ready）。
      await expect
        .poll(async () =>
          (await rows(page)).some(
            (row) =>
              row.event === "confirmation-stage" && row.job === JOB && row.result === "ready",
          ),
        )
        .toBe(true);
      await expect(
        page.getByRole("heading", { level: 1, name: "アプリがつなぐことを求めています" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "拒否" })).toBeEnabled();
      await noHints(page);
    });

    test("(a) /clients: 自動では移らず、バナーを出す。押すと確認ページへ", async ({ page }) => {
      await start(page, "/clients", { clients: { shared: true } });
      await loaded(page);
      const saved = Date.now();
      await put(page);
      const banner = page.getByRole("link", { name: "承認待ち 1 件" });
      await expect(banner).toBeVisible({ timeout: SURFACE_MS });
      test.info().annotations.push({ type: "banner-ms", description: String(Date.now() - saved) });
      await page.waitForTimeout(2500);
      await expect(page).toHaveURL(/\/clients$/u);
      await noHints(page);
      await banner.click();
      await expect(page).toHaveURL(confirmPage);
      await expect
        .poll(async () =>
          (await rows(page)).findLast((row) => row.event === "confirmation-route-requested"),
        )
        .toMatchObject({ source: "banner", surface: "banner", job: JOB });
    });

    test("空の安定状態では照合（HTTP）も見張りの行も増えない", async ({ page }) => {
      await start(page, "/clients", { clients: { shared: true } });
      await loaded(page);
      const events = (await rows(page)).length;
      await page.waitForTimeout(6500);
      expect(await outcomeRequests(page)).toBe(0);
      const after = (await rows(page)).slice(events).map((row) => row.event);
      expect(after.filter((event) => event.startsWith("approval-"))).toEqual([]);
    });
  });
}

test.describe("シートの上（iPhone の幅）", () => {
  test.use(iPhone);

  test("(b) S3 接続の入力中: 帯の出し入れで「つなぐ」と隣の操作・本文・入力・焦点・URL が動かない。帯から確認ページへ", async ({
    page,
  }) => {
    await start(page, "/", { connect: {} });
    await page.getByRole("button", { name: "アプリをつなぐ", exact: true }).click();
    const sheet = dialog(page, "アプリをつなぐ");
    await settled(page);
    const field = sheet.getByLabel("nostrconnect://");
    await field.fill(code);
    await sheet.getByRole("button", { name: "内容を確かめる" }).click();
    const connect = sheet.getByRole("button", { name: /^つなぐ/u }).first();
    await expect(connect).toBeVisible();
    const targets = [connect, sheet.getByRole("button", { name: "やめる" })];
    await connect.focus();
    const url = page.url();
    await bandKeepsLayout(page, targets);
    await expect(connect).toBeFocused();
    expect(page.url()).toBe(url);
    // 押す途中に帯が出ても、「つなぐ」の送信が一度だけ始まる。
    await pressAcrossBand(page, connect);
    await expect.poll(() => connectCalls(page)).toBe(1);
    await expect(sheet.getByRole("button", { name: "閉じる…" })).toBeVisible();
    await noHints(page);
  });

  test("(b) S3 入力の途中: 欄の値と焦点を保ち、帯のリンクで既存の確認ページへ着く", async ({
    page,
  }) => {
    await start(page, "/", { connect: {} });
    await page.getByRole("button", { name: "アプリをつなぐ", exact: true }).click();
    const sheet = dialog(page, "アプリをつなぐ");
    await settled(page);
    const field = sheet.getByLabel("nostrconnect://");
    await field.fill("nostrconnect://abc");
    await field.focus();
    const box = await field.boundingBox();
    await put(page);
    await expect(bandLink(page)).toBeVisible({ timeout: SURFACE_MS });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("nostrconnect://abc");
    expect(await field.boundingBox()).toEqual(box);
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    await page.waitForTimeout(2500);
    // シートを開いている間は自動では移らない。
    await expect(page).toHaveURL(/\/\?sheet=connect$/u);
    // 帯の行（`surface=sheet`）は版 2 のビルドの診断が書く（`approval-diagnostics.spec.ts`）。ここは着地だけ。
    await bandLink(page).click();
    await expect(page).toHaveURL(confirmPage);
  });

  test("(b) S5b SAS の照合中: 帯の出し入れで「一致」と隣の操作が動かず、押す途中の帯でも照合は一度だけ進む", async ({
    page,
  }) => {
    await useHarnessApp(page, {
      phase: "ready",
      kits: 1,
      devices: true,
      sas: "staged",
      approvals: true,
    });
    await page.goto("/devices");
    await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
    await watching(page);
    const sheet = await openAdd(page);
    await begin(page);
    await advanceTo(page, "comparing");
    const match = sheet.getByRole("button", { name: "7 個とも同じ順で同じ" });
    const targets = [match, sheet.getByRole("button", { name: "違う・中止" })];
    await bandKeepsLayout(page, targets);
    await expect(addSheet(page)).toBeVisible();
    await expect(page).toHaveURL(/\/devices\?sheet=add/u);
    await pressAcrossBand(page, match);
    await expect.poll(() => sasPoint(page)).toBe("waiting-mac");
    // 帯から移ろうとすると、照合の中止の確かめ（4.3）を通る。続けるを選べば試行はそのまま。
    await bandLink(page).click();
    await expect(sasConfirmWindow(page)).toBeVisible();
    await sasConfirmWindow(page).getByRole("button", { name: "照合を続ける" }).click();
    await expect(addSheet(page)).toBeVisible();
    expect(await sasPoint(page)).toBe("waiting-mac");
    await noHints(page);
  });

  test("(b) S6b 権限の操作のガード中: 帯の出し入れでボタンが動かず、押す途中の帯でも操作は一度。帯のリンクは確かめの窓を通り、拒めばそのまま。閉じ確定の後は直ちに見直す", async ({
    page,
  }) => {
    await start(page, "/clients", { clients: { shared: true } });
    await loaded(page);
    const sheet = await openClient(page, CONNECTED);
    await settled(page);
    const revokeAll = sheet.getByRole("button", { name: "すべての許可を取り消す" });
    const targets = [revokeAll, sheet.getByRole("button", { name: "ブロックする" })];
    await bandKeepsLayout(page, targets);
    // 押す途中に帯が出ても、権限の操作（送信中＝G-send になる）が一度だけ始まる。
    await hook(page, "hold", "restrictClient");
    await pressAcrossBand(page, revokeAll);
    await expect.poll(() => held(page)).toBe(1);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    const closing = sheet.getByRole("button", { name: "閉じる…" });
    const guarded = [closing, ...targets];
    const before = await layout(page, guarded);
    await submit(page);
    await expect(bandLink(page)).toHaveCount(0, { timeout: SURFACE_MS });
    expect(await layout(page, guarded)).toEqual(before);
    await put(page);
    await expect(bandLink(page)).toBeVisible({ timeout: SURFACE_MS });
    expect(await layout(page, guarded)).toEqual(before);
    await bandLink(page).click();
    const window = page.getByRole("alertdialog");
    await expect(window).toBeVisible();
    await window.getByRole("button", { name: "シートに戻る" }).click();
    await expect(window).toHaveCount(0);
    await expect(page).toHaveURL(/sheet=client/u);
    expect(await held(page)).toBe(1);
    expect(await callsOf(page, "restrictClient")).toBe(1);
    await hook(page, "release");
    // 操作が終わり、ガードが外れてから閉じる（「閉じる…」が「閉じる」に替わる）。
    await expect(sheet.getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
    // 閉じ確定で止めが外れ、見直し（照合）がすぐ走る。/clients は自動では移らず、タブのバナーを出す。
    const probes = await outcomeRequests(page);
    await closeClientSheet(page);
    await expect.poll(() => outcomeRequests(page), { timeout: 1000 }).toBeGreaterThan(probes);
    await expect(page.getByRole("link", { name: "承認待ち 1 件" })).toBeVisible();
    await expect(page).toHaveURL(/\/clients$/u);
    await noHints(page);
  });
});

// 直し 1（t365 の 4）: 拡大文字・狭い幅でも、帯の文は欠けずに全文が読める。枠の高さは幅と文字の大きさだけで決まり
// （最長の件数の文で確保）、帯の出し入れ・件数の更新でボタンは動かない。
for (const [label, scale, width] of [
  ["150%", "150%", 390],
  ["200%", "200%", 390],
  ["300%", "300%", 390],
  ["幅 320", "100%", 320],
] as const) {
  test(`拡大文字・狭い幅（${label}）: 帯の全文が読め、帯の出し入れでボタンが動かない`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript((size) => {
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.style.fontSize = size;
      });
    }, scale);
    await start(page, "/", { connect: {} });
    await page.getByRole("button", { name: "アプリをつなぐ", exact: true }).click();
    const sheet = dialog(page, "アプリをつなぐ");
    await settled(page);
    const targets = [
      sheet.getByRole("button", { name: "QR を読み取る" }),
      sheet.getByRole("button", { name: "閉じる", exact: true }),
    ];
    const before = await layout(page, targets);
    for (const job of [JOB, "f".repeat(64)]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one more waiting approval at a time
      await put(page, job);
    }
    const link = page
      .locator("dialog.sheet")
      .getByRole("link", { name: /承認待ちが 2 件あります/u });
    await expect(link).toBeVisible({ timeout: SURFACE_MS });
    expect(await layout(page, targets)).toEqual(before);
    // 文がリンクの箱にも枠にも収まる（省略・切り取りが無い）。
    const fits = await page.locator("dialog.sheet .sheet-approvals").evaluate((slot) => {
      const anchor = slot.querySelector("a");
      if (anchor === null) return "no link";
      const box = slot.getBoundingClientRect();
      const text = anchor.getBoundingClientRect();
      return {
        width: anchor.scrollWidth <= anchor.clientWidth + 1,
        height: slot.scrollHeight <= slot.clientHeight + 1,
        inside: text.top >= box.top - 0.5 && text.bottom <= box.bottom + 0.5,
      };
    });
    expect(fits).toEqual({ width: true, height: true, inside: true });
    await expect(link).toHaveText(/承認待ちが 2 件あります/u);
    await submit(page);
    await mailbox(page, "f".repeat(64), "remove");
    await expect(page.locator("dialog.sheet").getByRole("link")).toHaveCount(0, {
      timeout: SURFACE_MS,
    });
    expect(await layout(page, targets)).toEqual(before);
  });
}

// 直し 1（t365 の 1）: 自動の誘導はホームだけ。ほかのタブの画面は、合図が無くてもバナーだけ。
for (const path of ["/settings", "/history"]) {
  test(`${path}: 承認待ちが来ても自動では移らず、バナーを出す`, async ({ page }) => {
    await page.setViewportSize(iPhone.viewport);
    await start(page, path);
    await put(page);
    const banner = page.getByRole("link", { name: "承認待ち 1 件" });
    await expect(banner).toBeVisible({ timeout: SURFACE_MS });
    await page.waitForTimeout(6000);
    await expect(page).toHaveURL(new RegExp(`${path}$`, "u"));
    await noHints(page);
  });
}

test("二つの窓のホーム: それぞれが一度だけ確認ページへ案内する（判断の一回性は確認ページと保存が守る）", async ({
  context,
  page,
}) => {
  await page.setViewportSize(iPhone.viewport);
  const other = await context.newPage();
  await start(page, "/");
  await start(other, "/");
  await put(page);
  await expect(page).toHaveURL(confirmPage, { timeout: ROUTE_MS });
  await expect(other).toHaveURL(confirmPage, { timeout: ROUTE_MS });
  // 同じ文書の中では、同じジョブ・fence へ二度は誘導しない。
  await other.evaluate(() => {
    history.back();
  });
  await expect(other).toHaveURL(/\/$/u);
  await other.waitForTimeout(4500);
  await expect(other).toHaveURL(/\/$/u);
});

test.describe("背面と復帰（iPhone の幅）", () => {
  test.use(iPhone);

  test("(c) hidden の間に置くと表示も遷移もせず、visible で直ちに読む", async ({ page }) => {
    await start(page, "/clients", { clients: { shared: true } });
    await loaded(page);
    await hide(page, true);
    await put(page);
    await page.waitForTimeout(4500);
    await expect(page.getByRole("link", { name: "承認待ち 1 件" })).toHaveCount(0);
    expect(await outcomeRequests(page)).toBe(0);
    const back = Date.now();
    await hide(page, false);
    await expect(page.getByRole("link", { name: "承認待ち 1 件" })).toBeVisible({
      timeout: 1000,
    });
    test.info().annotations.push({ type: "visible-ms", description: String(Date.now() - back) });
    await expect
      .poll(async () => (await rows(page)).findLast((row) => row.event === "approval-found"))
      .toMatchObject({ job: JOB, trigger: "visible" });
  });

  test("(c) 凍結（freeze）の間に置き、resume で直ちに読む。ホームは確認ページへ", async ({
    page,
  }) => {
    await start(page, "/");
    // headless の Chromium は `Page.setWebLifecycleState` で freeze・resume を送らないので、その通知だけを送る。
    await page.evaluate(() => document.dispatchEvent(new Event("freeze")));
    await put(page);
    await page.waitForTimeout(3000);
    await expect(page).toHaveURL(/\/$/u);
    expect(await outcomeRequests(page)).toBe(0);
    await page.evaluate(() => document.dispatchEvent(new Event("resume")));
    await expect(page).toHaveURL(confirmPage, { timeout: ROUTE_MS });
    await expect
      .poll(async () => (await rows(page)).findLast((row) => row.event === "approval-found"))
      .toMatchObject({ job: JOB, trigger: "resume" });
  });
});
