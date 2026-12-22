/* oxlint-disable eslint/no-await-in-loop, typescript/no-unsafe-type-assertion -- 作り物を観測の点まで一つずつ進め、ブラウザの中の試しの仕掛けを読む */
// UI-S5b の SAS のシートの試験の共通の手順（docs/ui-s5-plan.md 8.4）。照合の段階の作り物（`harness-devices.ts` の
// `sas: "staged"`）を観測の点（P0〜V2）まで進め、確かめの窓と閉じた後の一覧の上の文を読む。
import { expect, type Locator, type Page } from "@playwright/test";
import {
  devicesHook,
  dialog,
  markDocument,
  sasPoint,
  settled,
  useHarnessApp,
  type HarnessApp,
} from "./real-entry.ts";

export const TITLE = "端末を追加";
export const SID = "ef".repeat(16);

/** 段階ごとの理由の一行（2.3）。 */
export const REASON_BEFORE = "照合中は、下に引いても外を押しても閉じません。";
export const REASON_VERIFIED =
  "追加を進めている間は、閉じられません。止めるときは「中止する」を押してください。";
export const REASON_STOPPING = "追加の手順を止めています。終わるまで閉じられません。";
/** 確かめの窓の本文（docs/ui-sheets.md 4.3 の表）。 */
export const BODY_PREPARING =
  "中止すると、この照合は続けられません。この端末からは追加を進めません。入力した照合コードは、もう使えないことがあります。追加し直すときは、新しい照合コードから始めます。";
export const BODY_COMPARING =
  "中止すると、この照合は続けられません。この端末からは追加を進めません。追加し直すときは、新しい照合コードから始めます。";
export const BODY_VERIFIED =
  "照合は済み、この端末で追加を進めています。中止すると、この端末は追加の手順と完了の待機をやめます。ここまでに送った分で追加が済むことがあります。追加が済んだかは、止めたあと一覧を読み直して確かめます。";
export const VERIFIED_BUTTONS: [string, string] = ["追加を続ける", "中止する"];
/** 閉じた後の一覧の上の文（2.4・2.5・2.7）。 */
export const TEXT = {
  added: "端末が追加されました。",
  stopping: "照合を止めています…",
  stopped: "照合を中止しました。この端末からは追加を進めていません。",
  endedUnattributed: "照合は終わりました。この端末からは追加を進めていません。",
  checking: "追加が済んだかを確かめています…",
  addedConfirmed: "端末が追加されました（確かめました）。",
  peerActive: "一覧ではこの端末が有効です。この操作で追加が済んだかは確かめられていません。",
  absent: "追加が済んだかは、まだ確かめられていません。",
  unreadable: "一覧を更新できませんでした。追加が済んだかは、確かめられていません。",
  noPeer: "追加が済んだかは確かめられていません。端末の一覧で確かめてください。",
  waitStopping: "前の照合を止めています。終わるまで待ってください。",
  waitAdding: "前の追加の手順を止めています。終わるまで待ってください。",
  changed: "状態が変わりました。もう一度選んでください。",
} as const;

export type Point =
  | "P0"
  | "P1"
  | "P2"
  | "waiting"
  | "comparing"
  | "waiting-mac"
  | "V0"
  | "V1"
  | "V2";
const ORDER: Point[] = ["P0", "P1", "P2", "waiting", "comparing", "waiting-mac", "V0", "V1", "V2"];

export function addSheet(page: Page): Locator {
  return dialog(page, TITLE);
}

export function confirmWindow(page: Page): Locator {
  return page.getByRole("alertdialog");
}

/** 照合の段階の作り物を使う文書で、端末のページを開く。 */
export async function start(page: Page, extra: Partial<HarnessApp> = {}): Promise<void> {
  await useHarnessApp(page, { phase: "ready", kits: 1, devices: true, sas: "staged", ...extra });
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto("/devices");
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await markDocument(page);
}

export async function openAdd(page: Page): Promise<Locator> {
  await page.getByRole("main").getByRole("button", { name: "端末を追加する" }).click();
  await expect(addSheet(page)).toBeVisible();
  await settled(page);
  return addSheet(page);
}

/** 8 桁を 1 桁ずつの枠に入れる欄に切り替える（既定の欄は、相手の画面に出た形のまま受ける）。 */
export async function openBoxes(sheet: Locator): Promise<void> {
  await sheet.getByRole("button", { name: "8 桁の数字を枠に入力する" }).click();
}

/** 照合コードを入れて「絵文字で照合する」（作り物は P0 で止まる）。 */
export async function begin(page: Page, sid = SID): Promise<Locator> {
  const sheet = addSheet(page);
  await sheet.getByLabel("照合コード（32 桁の英数字）").fill(sid.toUpperCase());
  await sheet.getByRole("button", { name: "絵文字で照合する" }).click();
  await expect.poll(() => sasPoint(page)).toBe("P0");
  return sheet;
}

/** 作り物を観測の点 `target` まで進める（照合の段階は作り物の応答と照合の画面のボタンで進める）。 */
export async function advanceTo(page: Page, target: Point): Promise<void> {
  const sheet = addSheet(page);
  for (;;) {
    const now = (await sasPoint(page)) as Point;
    if (now === target) return;
    if (ORDER.indexOf(now) > ORDER.indexOf(target)) throw new Error(`passed ${target} at ${now}`);
    if (now === "waiting") await devicesHook(page, "sasCompare");
    else if (now === "comparing")
      await sheet.getByRole("button", { name: "7 個とも同じ順で同じ" }).click();
    else if (now === "waiting-mac") await devicesHook(page, "sasVerify");
    else await devicesHook(page, "sasAdvance");
    await expect.poll(() => sasPoint(page)).not.toBe(now);
  }
}

/** 一覧の上（シートの外）の文。 */
export function listLine(page: Page, text: string): Locator {
  return page.getByRole("main").getByText(text, { exact: true });
}

/** アプリの中のリンク（下のタブ）を押す。SvelteKit は遷移を描いた後に始めるので、結果は呼び手が見る。 */
export async function clickTab(page: Page, href: string): Promise<void> {
  await page
    .locator(`nav a[href="${href}"]`)
    .first()
    .evaluate((link: HTMLElement) => {
      link.click();
    });
}

/** 確かめの窓の題・本文・ボタンを確かめる。 */
export async function expectWindow(
  page: Page,
  title: string,
  body: string,
  buttons: [stay: string, leave: string],
): Promise<Locator> {
  const window = confirmWindow(page);
  await expect(window).toBeVisible();
  await expect(window).toHaveAccessibleName(title);
  await expect(window).toHaveAccessibleDescription(body);
  await expect(window.getByRole("button")).toHaveText(buttons);
  return window;
}

/** 試験用のビルドの仕掛け（`RestackGate.svelte`）を呼ぶ。 */
export function restackHook(
  page: Page,
  name: "pauseSheetRestack" | "resumeSheetRestack" | "sheetRestacks",
): Promise<number | undefined> {
  return page.evaluate((hook) => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => number>;
    return hooks[hook]?.();
  }, name);
}

/**
 * 照合済み（進行中）の出口: シートの中の「中止する」→確かめの窓→「中止する」。止めてもシートは閉じない
 * （docs/ui-sheets.md 4.1 の `lock`）。
 */
export async function stopVerified(page: Page): Promise<void> {
  const sheet = addSheet(page);
  await sheet
    .getByRole("region", { name: "絵文字で照合する" })
    .getByRole("button", { name: "中止する", exact: true })
    .click();
  await expectWindow(page, "追加を中止しますか？", BODY_VERIFIED, VERIFIED_BUTTONS);
  await confirmWindow(page).getByRole("button", { name: "中止する" }).click();
  await expect(confirmWindow(page)).toHaveCount(0);
  await expect(sheet).toBeVisible();
}

/** 止めたことが確かめられた（`run` が返った）後、ふつうの「×」で閉じる。 */
export async function closeStopped(page: Page): Promise<void> {
  const sheet = addSheet(page);
  await expect.poll(() => sasPoint(page)).toBe("ended");
  await sheet.locator(".sheet-close").click();
  await expect(sheet).toHaveCount(0);
}
