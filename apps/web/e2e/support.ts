// シートの部品の試験の共通の手順（試しのページ `/ui-harness`）。
import { expect, type Locator, type Page, type Worker } from "@playwright/test";

export const TARGET = "0123456789abcdef";

export async function openHarness(page: Page, path = "/ui-harness"): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "シートの試し" })).toBeVisible();
}

export function sheet(page: Page): Locator {
  return page.locator("dialog.sheet");
}

export function confirmWindow(page: Page): Locator {
  return page.getByRole("alertdialog");
}

export function button(page: Page, name: string): Locator {
  return page.getByRole("button", { name, exact: true });
}

/** ページのボタンからシートを開き、URL と見出しの焦点を待つ。 */
export async function openSheet(page: Page, name: string, kind: string): Promise<void> {
  await button(page, name).click();
  await expect(page.getByRole("dialog", { name })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]sheet=${kind}(?:&|#|$)`, "u"));
  await expect(page.locator("dialog.sheet h2")).toBeFocused();
  await expect(page.getByTestId("busy")).toHaveText("idle");
  await settled(page);
}

/** 開く動き（アニメーション）が終わるのを待つ。 */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations().map((motion) => motion.finished)));
}

/** ガードのシートを開いて、操作を始める。 */
export async function openGuarded(page: Page): Promise<void> {
  await openSheet(page, "ガードのシート", "guard");
  await button(page, "始める").click();
  await expect(page.getByTestId("op")).toContainText("running");
  await expect(button(page, "中止")).toBeVisible();
}

export function historyLength(page: Page): Promise<number> {
  return page.evaluate(() => history.length);
}

export async function ticks(page: Page): Promise<number> {
  return Number(await page.getByTestId("ticks").textContent());
}

/** 処理が止まっていない（回数が増え続ける）ことを確かめる。 */
export async function expectRunning(page: Page): Promise<void> {
  const before = await ticks(page);
  await expect.poll(() => ticks(page)).toBeGreaterThan(before + 1);
}

export async function expectNoBodyLock(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.body.getAttribute("style"))).toBeNull();
}

interface AxNode {
  ignored: boolean;
  role?: { value?: string };
  name?: { value?: string };
}

/** ブラウザの読み上げの木（CDP）で、読み上げに出る役割と名前。modal の dialog の外は出ない。 */
export async function exposed(page: Page): Promise<string[]> {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await session.send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
    return nodes
      .filter((node) => !node.ignored && (node.name?.value ?? "") !== "")
      .map((node) => `${node.role?.value ?? ""} ${node.name?.value ?? ""}`);
  } finally {
    await session.detach();
  }
}

/** 今の焦点（シートの中か、どの要素か）。 */
export function focused(page: Page): Promise<{ inSheet: boolean; inPage: boolean; label: string }> {
  return page.evaluate(() => {
    const active = document.activeElement;
    const inSheet = active?.closest("dialog") !== null && active?.closest("dialog") !== undefined;
    return {
      inSheet,
      inPage: active !== null && active !== document.body && !inSheet,
      label: `${active?.tagName ?? ""} ${(active?.textContent ?? "").trim().slice(0, 20)}`,
    };
  });
}

export const confirmQuery = `account=${"a".repeat(64)}&job=${"c".repeat(64)}&deadline=4102444800000`;

/** 画面の操作を起点にした再読み込み（利用者の操作の後なので、ブラウザは離脱の確かめを出せる）。 */
export async function reloadFromPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    setTimeout(() => {
      location.reload();
    }, 0);
  });
}

/** 試しのページを、登録した SW が制御するまで開く。 */
export async function controlled(page: Page): Promise<Worker> {
  await openHarness(page);
  const existing = page.context().serviceWorkers()[0];
  const worker = existing ?? (await page.context().waitForEvent("serviceworker"));
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
  return worker;
}
