/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の作り物の仕掛けを読む */
// 接続アプリのページ（`/clients`）の試験の共通の手順（docs/ui-s6-plan.md 4.3・4.6、UI-S6a・S6b）。処理は作り物
// （`routes/ui-harness/harness-clients.ts`）。UI-S6b から、操作はカードからシート（接続アプリの詳細）へ移った。
import { expect, type Locator, type Page } from "@playwright/test";
import { useHarnessApp } from "./real-entry.ts";

export const CONNECTED = "a1".repeat(32);
export const BLOCKED = "b2".repeat(32);
export const ENDING = "c3".repeat(32);

export interface ClientsLog {
  calls: Record<string, number>;
  sent: string[];
  logoutIds: string[];
  appends: string[];
}

export type Hook =
  | "hold"
  | "next"
  | "release"
  | "failList"
  | "failStorage"
  | "dropSavedLogout"
  | "settle"
  | "logoutResume"
  | "logState"
  | "failMarks"
  | "dropRow"
  | "twinRow"
  | "reconnect";

export async function hook(page: Page, name: Hook, ...args: string[]): Promise<void> {
  await page.evaluate(
    async ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
      const clients = hooks["clients"] as Record<string, (...values: string[]) => unknown>;
      await clients[key]?.(...values);
    },
    [name, args] as const,
  );
}

export function clientsLog(page: Page): Promise<ClientsLog> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    return (hooks["clients"] as { log: () => ClientsLog }).log();
  });
}

export function held(page: Page): Promise<number> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    return (hooks["clients"] as { held: () => number }).held();
  });
}

/** その関数の呼び出しの数（作り物の記録）。 */
export async function callsOf(page: Page, name: string): Promise<number> {
  return (await clientsLog(page)).calls[name] ?? 0;
}

export function card(page: Page, client: string): Locator {
  return page.locator("li.app-card").filter({ hasText: `C ${client.slice(0, 8)}…` });
}

export function button(scope: Page | Locator, name: string): Locator {
  return scope.getByRole("button", { name, exact: true });
}

/** 接続アプリの詳細のシート。 */
export function clientSheet(page: Page): Locator {
  return page.getByRole("dialog", { name: "接続アプリの詳細" });
}

/** 操作の確かめの窓（切断・ブロック）と、閉じるときの確かめの窓。 */
export function confirmWindow(page: Page, title?: string): Locator {
  return title === undefined
    ? page.getByRole("alertdialog")
    : page.getByRole("alertdialog", { name: title });
}

type Seeds = Omit<NonNullable<Parameters<typeof useHarnessApp>[1]["clients"]>, "shared">;

export async function start(page: Page, shared: boolean, seeds: Seeds = {}): Promise<void> {
  await useHarnessApp(page, { phase: "ready", clients: { shared, ...seeds } });
  await page.goto("/clients");
  await loaded(page);
}

export async function loaded(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name: "接続アプリ" })).toBeVisible();
  await expect(card(page, CONNECTED)).toBeVisible();
  await expect(button(page, "一覧を更新する")).toBeEnabled();
}

/** 操作の後の、一覧の読み直しまで終わるのを待つ（シートを開いていても、後ろのボタンの状態は読める）。 */
export async function idle(page: Page): Promise<void> {
  await expect(button(page, "一覧を更新する")).toBeEnabled();
}

/** 開いているシートのアプリ（短い鍵の表示）。開いていなければ null。 */
async function sheetKey(page: Page): Promise<string | null> {
  // 一度に読む（見てから読むと、間に閉じたときに、無い鍵を待ち続ける）。
  const [key] = await clientSheet(page).locator(".ck").allTextContents();
  return key?.trim() ?? null;
}

/** 確かめの窓を出している間に段階が変わり、窓が消えたときの一行（`controller.svelte.ts` の `STAGE_CHANGED`）。 */
const STAGE_CHANGED = "状態が変わりました。もう一度選んでください。";

/**
 * シートの見出しの閉じるボタンを一度押し、押したボタンの名前を返す。名前は、ガードの有無で「閉じる」と「閉じる…」に
 * 替わる。先に名前を見てから押すと、間に替わったときに無いボタンを待ち続けるので、そのときあるほうを押し、どちら
 * だったかはクリックそのものから読む。押す途中に替わって、どのボタンも押せなかったら空。
 */
async function pressClose(page: Page): Promise<string> {
  const press = await page.evaluateHandle(() => {
    const seen = { name: "" };
    addEventListener(
      "click",
      ({ target }) => {
        const pressed = target instanceof Element ? target.closest("button") : null;
        seen.name = (pressed?.ariaLabel ?? pressed?.textContent ?? "").trim();
      },
      { capture: true, once: true },
    );
    return seen;
  });
  await clientSheet(page)
    .locator(".sheet-head")
    .getByRole("button", { name: /^閉じる…?$/u })
    .click();
  const name = await press.evaluate((seen) => seen.name);
  await press.dispose();
  return name;
}

/**
 * 「閉じる…」を押した後: 確かめの窓は必ず出る（出なければ失敗）。窓の「閉じる」を押せたら true。窓を出している間に
 * ガードの段階が変わり、窓が消えて選び直しの一行が出たら false。一行は窓を出すときに消えるので、前の一行とは混ざらない。
 */
async function confirmClose(page: Page): Promise<boolean> {
  const changed = clientSheet(page).getByText(STAGE_CHANGED, { exact: true });
  const leave = button(confirmWindow(page), "閉じる");
  await expect(leave.or(changed)).toBeVisible();
  if (await changed.isVisible()) return false;
  try {
    await leave.click({ timeout: 5000 });
  } catch (error) {
    if (await changed.isVisible()) return false;
    throw error;
  }
  return true;
}

/**
 * 開いているシートを閉じる（ガードがあれば、確かめの窓の「閉じる」で閉じる。どの場合も操作は止めない）。途中でガードが
 * 外れる・段階が変わるときは、今の状態に合わせて押し直す。
 */
export async function closeClientSheet(page: Page): Promise<void> {
  const sheet = clientSheet(page);
  if (!(await sheet.isVisible())) return;
  let closed = false;
  while (!closed) {
    // oxlint-disable-next-line no-await-in-loop -- 押した結果を見てから、押し直すかを決める
    const pressed = await pressClose(page);
    // oxlint-disable-next-line no-await-in-loop -- 同上
    if (pressed === "閉じる…") closed = await confirmClose(page);
    else closed = pressed === "閉じる";
  }
  await expect(sheet).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]sheet=/u);
}

/**
 * そのアプリのシートを、カードの開くボタン（「権限」「ブロックを解除する」「詳細」のどれか一つ）で開く。ほかの
 * アプリのシートが開いていれば、先に閉じる。同じアプリのシートが開いていれば、そのまま使う。
 */
export async function openClient(page: Page, client: string): Promise<Locator> {
  const key = `C ${client.slice(0, 8)}…${client.slice(-6)}`;
  const shown = await sheetKey(page);
  if (shown === key) return clientSheet(page);
  if (shown !== null) await closeClientSheet(page);
  await card(page, client).locator(".actions button").click();
  await expect(clientSheet(page)).toBeVisible();
  await expect(page).toHaveURL(/[?&]sheet=client&c=[0-9a-f]{16}/u);
  await expect(clientSheet(page).locator(".ck")).toHaveText(key);
  return clientSheet(page);
}

/** 確かめの窓の、実行する側を押す。 */
export async function confirmIn(page: Page, title: string, action: string): Promise<void> {
  const window = confirmWindow(page, title);
  await expect(window).toBeVisible();
  await button(window, action).click();
}

/** そのアプリのシートを開き、切断の確かめの窓で「切断する」。 */
export async function confirmLogout(page: Page, client: string): Promise<void> {
  const sheet = await openClient(page, client);
  await button(sheet, "切断").click();
  await confirmIn(page, "このアプリを切断しますか？", "切断する");
}

/** シートの「ブロックする」と、ブロックの確かめの窓（docs/ui-s6-plan.md 2.7）。 */
export async function block(page: Page, scope: Locator): Promise<void> {
  await button(scope, "ブロックする").click();
  await confirmIn(page, "このアプリをブロックしますか？", "ブロックする");
}

/**
 * 画面の文（`main` の role=status・role=alert と、開いているシートの role=status・role=alert。表示の順。空白は一つに
 * まとめる）。確かめの窓（alertdialog）の文は入れない。
 */
async function readTexts(scope: Locator): Promise<string[]> {
  return (await scope.locator("[role=status], [role=alert]").allTextContents()).map((text) =>
    text.replaceAll(/\s+/gu, " ").trim(),
  );
}

export async function texts(page: Page): Promise<string[]> {
  const read = readTexts;
  const main = await read(page.getByRole("main"));
  const sheet = (await clientSheet(page).isVisible()) ? await read(clientSheet(page)) : [];
  return [...main, ...sheet];
}

/** 前面に戻る（`visibilitychange`）。 */
export async function foreground(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** 同期の通知（`rime-account` の `sync`）。 */
export async function sync(page: Page): Promise<void> {
  await page.evaluate(() => {
    const channel = new BroadcastChannel("rime-account");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
    channel.postMessage({ type: "sync" });
    channel.close();
  });
}

/** IndexedDB の結果不明の印の数（docs/ui-s6-plan.md 2.3 の 2）。 */
export function markCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("rime-client-marks", 1);
        open.addEventListener("upgradeneeded", () => {
          open.result.createObjectStore("marks", { keyPath: "key" });
        });
        open.addEventListener("error", () => {
          reject(new Error("open"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const count = db.transaction("marks").objectStore("marks").getAll();
          count.addEventListener("success", () => {
            db.close();
            const rows = count.result as {
              key: string;
              attempts?: unknown;
              published?: { key: string; previous: string; replacement?: unknown }[];
            }[];
            const deleted = rows.flatMap((row) =>
              (row.published ?? []).filter((entry) => entry.replacement === undefined),
            );
            resolve(
              rows.filter(
                (row) =>
                  Array.isArray(row.attempts) &&
                  !deleted.some(
                    (entry) => entry.key === row.key && entry.previous === JSON.stringify(row),
                  ),
              ).length,
            );
          });
          count.addEventListener("error", () => {
            db.close();
            reject(new Error("count"));
          });
        });
      }),
  );
}
