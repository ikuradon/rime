/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: SW の中の clients を読む */
// t568（docs/architecture.md 5.2 の「読み込めなかった画面」）: ファイルをまだ読んでいない画面を、つながらないまま開く。
// 確認ページで、つながらない間に押した通知から承認まで通す流れは `e2e-i6/unreachable.spec.mjs`。
import { expect, test, type Page } from "@playwright/test";
import { confirmQuery, controlled } from "./support.ts";
import { useHarnessApp } from "./real-entry.ts";

test.use({ viewport: { width: 320, height: 568 } });

const tab = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "メインメニュー" }).getByRole("link", { name });
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
const UNREACHABLE = "Rime につながりません";
const again = (page: Page) => page.getByRole("button", { name: "もう一度読み込む" });

/** この文書が、読み込み直しで替わったか。 */
const mark = (page: Page) =>
  page.evaluate(() => {
    Reflect.set(globalThis, "sameDocument", true);
  });
const marked = (page: Page) =>
  page.evaluate(() => Reflect.get(globalThis, "sameDocument") === true).catch(() => true);

/** `lost`: 何も届かない。`files`: HTML だけが届く。`navigator.onLine` は、どちらでも真のまま。 */
async function connection(page: Page) {
  const state: { cut: "lost" | "files" | undefined; loads: number } = { cut: undefined, loads: 0 };
  // SW を通るので（t569）、`route` には文書の読み込みが来ない。
  page.on("request", (request) => {
    if (request.isNavigationRequest()) state.loads += 1;
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const file = new URL(request.url()).pathname.startsWith("/_app/immutable/nodes/");
    if (state.cut === "lost") await route.abort();
    else if (state.cut === "files" && file && !(await loadedAlready(page, request.url())))
      await route.fulfill({ status: 503, body: "" });
    else await route.continue();
  });
  return state;
}

/** 起動に要る画面（レイアウト・エラー・ホーム）のファイルは、最初の読み込みで控えたものだけを通す。 */
const started = new WeakMap<Page, Set<string>>();
function loadedAlready(page: Page, url: string): Promise<boolean> {
  return Promise.resolve(started.get(page)?.has(url) === true);
}

async function home(page: Page) {
  const files = new Set<string>();
  started.set(page, files);
  const note = (request: { url(): string }) => void files.add(request.url());
  page.on("request", note);
  // 確認ページも開ける作り物のアカウント（保存を持つ）。
  await useHarnessApp(page, { phase: "ready", devices: true, sas: "staged" });
  const net = await connection(page);
  await page.goto("/");
  await expect(heading(page, "ホーム")).toBeVisible();
  await page.waitForLoadState("networkidle");
  page.off("request", note);
  await mark(page);
  net.loads = 0;
  return net;
}

test("日本語でつながらないと言い、つながったら自分で開き直す。ボタンは動かない", async ({
  page,
}) => {
  const net = await home(page);
  net.cut = "lost";
  await tab(page, "設定").click();
  await expect(heading(page, UNREACHABLE)).toBeVisible();
  await expect(page.getByText("Internal Error")).toHaveCount(0);
  const before = await again(page).boundingBox();
  expect(before?.width).toBeLessThanOrEqual(320);
  await again(page).click();
  await expect(page.getByText("まだつながりません。")).toBeVisible();
  expect(await again(page).boundingBox()).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  // つながらない間は、文書を離れない。
  expect(net.loads).toBe(0);
  net.cut = undefined;
  await expect(heading(page, "設定")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/settings$/u);
  expect(net.loads).toBe(1);
});

test("前面に戻るとすぐに開き直す。HTML だけが届く間は、一度だけで繰り返さない", async ({
  page,
}) => {
  const net = await home(page);
  net.cut = "lost";
  await tab(page, "設定").click();
  await expect(heading(page, UNREACHABLE)).toBeVisible();
  net.cut = "files";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => marked(page), { timeout: 3000 }).toBe(false);
  await expect(heading(page, UNREACHABLE)).toBeVisible();
  // 次は 1 分後。
  await page.waitForTimeout(12_000);
  expect(net.loads).toBe(1);
  // ボタンは、いつでも効く。
  net.cut = undefined;
  await again(page).click();
  await expect(heading(page, "設定")).toBeVisible();
});

test("Rime の中の誤りは、つながらないとは言わず、自分では読み込み直さない", async ({ page }) => {
  await home(page);
  await page.route("**/_app/immutable/nodes/*.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: 'throw new Error("broken");' }),
  );
  await tab(page, "設定").click();
  await expect(heading(page, "画面を表示できません")).toBeVisible();
  await expect(page.getByText(UNREACHABLE)).toHaveCount(0);
  await page.waitForTimeout(7000);
  expect(await marked(page)).toBe(true);
});

test("つながらない間に SW から通知の行き先が届いても、Rime の画面を失わない", async ({ page }) => {
  const worker = await controlled(page);
  const net = await home(page);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  net.cut = "lost";
  await worker.evaluate(async (url) => {
    const scope = globalThis as unknown as {
      clients: {
        matchAll: (options: object) => Promise<{ postMessage: (data: unknown) => void }[]>;
      };
    };
    for (const client of await scope.clients.matchAll({ type: "window" }))
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage（SW から窓へ）
      client.postMessage({ type: "rime.navigate", url });
  }, `/confirm?${confirmQuery}`);
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
  await expect(heading(page, UNREACHABLE)).toBeVisible();
  expect(await marked(page)).toBe(true);
  net.cut = undefined;
  await expect.poll(() => marked(page), { timeout: 10_000 }).toBe(false);
  await expect(heading(page, "つなぐ許可の確認")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/confirm\\?${confirmQuery}$`, "u"));
});
