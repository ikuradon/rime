/* oxlint-disable typescript/no-unsafe-type-assertion -- Playwright の試験: ブラウザの中の試しの仕掛けを読む */
// UI-S2 の本物の入口（ホーム・端末・通知の設定・診断）の試験の共通の手順（docs/ui-sheets.md 6.3 の UI-S2 のゲート）。
// 試験用のビルドの作り物の起動（`routes/ui-harness/harness-app.ts`）を、`sessionStorage` の設定で選ぶ。
import { expect, type JSHandle, type Locator, type Page } from "@playwright/test";

export interface HarnessApp {
  phase: "ready" | "none" | "failed";
  bootMs?: number;
  hold?: boolean;
  kits?: number;
  /** 接続のシートの処理を作り物にする（`routes/ui-harness/harness-connect.ts`）。 */
  connect?: { shared?: boolean };
  /** 端末のシートの処理を作り物にする（`routes/ui-harness/harness-devices.ts`）。 */
  devices?: boolean | "http" | "fresh-list";
  /** 接続アプリのページの処理を作り物にする（`routes/ui-harness/harness-clients.ts`）。 */
  clients?: {
    shared?: boolean;
    savedApprovals?: ("narrowing" | "single")[];
    resume?: "pending" | "ok";
    savedLogout?: "completed" | "failed";
    holdResume?: boolean;
  };
  /** 端末の照合の作り物を観測の点ごとに止める（`harness-devices.ts` の `sas: "staged"`。UI-S5a）。 */
  sas?: "staged";
  /** 版 2 の承認の見張りを、試験が行を置く承認待ちの箱で動かす（`harness-approvals.ts`。R1d-2 本体）。 */
  approvals?: boolean;
}

/** この窓の文書（再読み込みの後も）を、作り物の起動で始める。`page.goto` より前に呼ぶ。 */
export async function useHarnessApp(page: Page, config: HarnessApp): Promise<void> {
  await page.addInitScript((value) => {
    sessionStorage.setItem("rimeUiHarnessApp", value);
  }, JSON.stringify(config));
}

/**
 * 試験用のビルドの仕掛け（`rimeUiHarness`）を呼ぶ。仕掛けは、画面とは別に読み込むファイル（`harness-app.ts`）が置く。
 * 画面が先に出ることがあるので、置かれるまで待つ（t579: 待たずに呼ぶと何も起きず、後の確かめだけが落ちた）。
 */
export async function harnessCall(
  page: Page,
  name: "finishBoot" | "revoke" | "recordDiagnostic",
): Promise<void> {
  const hook = await page.waitForFunction((key) => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as
      | Record<string, () => unknown>
      | undefined;
    return hooks?.[key];
  }, name);
  await (hook as JSHandle<() => unknown>).evaluate((run) => run());
}

/** 起動を待たせている（`hold`）とき、試験から起動を終える。 */
export async function finishBoot(page: Page): Promise<void> {
  await harnessCall(page, "finishBoot");
}

/** 版 2 の bunker URI の作り物: 署名器に渡った範囲を読む・URI の様子を決める（`harness-connect.ts`）。 */
export function harnessBunker(
  page: Page,
  name: "bunkerScope" | "bunkerStatus",
  value?: { kind: "expired" },
): Promise<unknown> {
  return page.evaluate(
    ([hook, input]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<
        string,
        (given: unknown) => unknown
      >;
      return hooks[hook]?.(input);
    },
    [name, value] as const,
  );
}

/** 作り物の接続の送信を終える（`harness-connect.ts`）。 */
export async function finishConnect(
  page: Page,
  kind: "completed" | "released" | "needs_input" | "unknown" | "checking",
): Promise<void> {
  await page.evaluate((value) => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<
      string,
      (kind: string) => void
    >;
    hooks["finishConnect"]?.(value);
  }, kind);
}

/** 作り物の接続の仕掛け（引数なし）を呼ぶ。 */
export async function connectHook(
  page: Page,
  name: "holdList" | "releaseList" | "expireOutbound" | "busyChecks",
): Promise<void> {
  await page.evaluate((hook) => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => void>;
    hooks[hook]?.();
  }, name);
}

/** 作り物の保存した結果の照会（`list`・`check`）の回数。 */
export function outboundChecks(page: Page): Promise<number> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => number>;
    return hooks["outboundChecks"]?.() ?? 0;
  });
}

/** 作り物の接続の送信を始めた回数。 */
export function connectCalls(page: Page): Promise<number> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, () => number>;
    return hooks["connectCalls"]?.() ?? 0;
  });
}

export function dialog(page: Page, name: string): Locator {
  return page.getByRole("dialog", { name });
}

/** 開く動き（アニメーション）が終わるのを待つ。 */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations().map((motion) => motion.finished)));
}

/** 形（2.1）: ボトムシートか中央の窓か。 */
export async function shape(page: Page): Promise<"bottom" | "center"> {
  const viewport = page.viewportSize();
  const box = await page.locator("dialog.sheet").boundingBox();
  const grabber = await page.locator(".sheet-grabber").isVisible();
  if (viewport === null || box === null) throw new Error("no layout");
  const touchesBottom = Math.abs(box.y + box.height - viewport.height) < 1.5;
  const fullWidth = Math.abs(box.width - viewport.width) < 1.5;
  if (touchesBottom && fullWidth && grabber) return "bottom";
  expect(grabber).toBe(false);
  expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(1.5);
  expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(1.5);
  return "center";
}

export async function dragDown(page: Page, distance: number): Promise<void> {
  const box = await page.locator(".sheet-grab").boundingBox();
  if (box === null) throw new Error("no grabber");
  const x = box.x + box.width / 3;
  const y = box.y + 6;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + distance / 2);
  await page.mouse.move(x, y + distance);
  await page.mouse.up();
}

export async function expectNoBodyLock(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.body.getAttribute("style"))).toBeNull();
}

/** 同じ文書のままか（文書ごとの印を置いて確かめる）。 */
export async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    Reflect.set(globalThis, "rimeSameDocument", true);
  });
}

export function sameDocument(page: Page): Promise<boolean> {
  return page.evaluate(() => Reflect.get(globalThis, "rimeSameDocument") === true);
}

/** 診断の記録（`<pre>`）の文。畳んであっても DOM の文を読む。 */
export async function records(page: Page): Promise<string> {
  const pre = page.locator("pre[aria-label='サービスワーカーの記録']");
  await expect(pre).toHaveCount(1);
  return (await pre.textContent()) ?? "";
}

export const PROBE_ID = "b5529ad7-c06f-46c8-8db4-3f4779c1321c";

export const iPhone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
export const pc = { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false };

/** 作り物の端末の処理の記録（`routes/ui-harness/harness-devices.ts`。秘密は入れない）。 */
export interface DevicesLog {
  addCalls: number;
  abortedAtStart: number;
  aborted: number;
  finishCalls: number;
  refreshCalls: number;
  sasCalls: number;
  revokeCalls: number;
  cancelCalls: number;
  /** 閉じた後の読み直し（`devices`）の回数（UI-S5b）。 */
  readCalls: number;
  /** 表示のための取り直しが別のアカウントで代入されなかった回数（UI-S5b）。 */
  displayRefused: number;
  /** 表示のための取り直しが一覧に代入した回数・試行の失効で代入しなかった回数（直し 1 の F2）。 */
  displayApplied: number;
  displayStale: number;
}

/** 作り物の端末の処理を進める（`devices.ready()` など）。 */
export async function devicesHook(
  page: Page,
  name:
    | "ready"
    | "complete"
    | "kitReady"
    | "publish"
    | "finishRevoke"
    | "releaseRefresh"
    | "failRevoke"
    | "sasCompare"
    | "sasVerify"
    | "sasFail"
    | "sasAdvance"
    | "sasHoldPeer"
    | "sasPeer"
    | "sasHoldEnd"
    | "sasReleaseEnd"
    | "sasRecheck"
    | "sasReleaseRecheck"
    | "sasDisplayMismatch"
    | "sasRaceReject",
  argument?: string,
): Promise<void> {
  await page.evaluate(
    ([hook, value]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
      const devices = hooks["devices"] as Record<string, (value?: string) => void>;
      devices[hook]?.(value);
    },
    [name, argument] as const,
  );
}

export function devicesLog(page: Page): Promise<DevicesLog> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    const devices = hooks["devices"] as { log: () => DevicesLog };
    return devices.log();
  });
}

/** 作り物の照合の、今の段階。 */
export function sasPhase(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    const devices = hooks["devices"] as { sasPhase: () => string | undefined };
    return devices.sasPhase();
  });
}

/** 照合の段階の作り物（`sas: "staged"`。UI-S5a）の今の観測の点（P0〜P2・照合の段階・V0〜V2・ended）。 */
export function sasPoint(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    const devices = hooks["devices"] as { sasPoint: () => string | undefined };
    return devices.sasPoint();
  });
}

/** 照合の段階の作り物の記録（照合コードの記録・中継・中止の通知・登録の開始・`completed()` の数）。 */
export interface SasLog {
  records: number;
  relay: number;
  relayCancel: number;
  starts: number;
  completedCalls: number;
  /** 照合の試行の signal が止まった数（同じタブの文書をまたいで数える）。 */
  stopped: number;
}

export function sasLog(page: Page): Promise<SasLog> {
  return page.evaluate(() => {
    const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
    const devices = hooks["devices"] as { sasLog: () => SasLog };
    return devices.sasLog();
  });
}

/** 一覧の更新で、端末の状態が変わったことにする（作り物の「サーバ」の一覧を変えて写す）。 */
export async function setDeviceState(page: Page, key: string, state: string): Promise<void> {
  await page.evaluate(
    ([device, value]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as Record<string, unknown>;
      const devices = hooks["devices"] as { stateOf: (key: string, state: string) => void };
      devices.stateOf(device, value);
    },
    [key, state] as const,
  );
}

/** 一覧の読み直しを、`releaseRefresh` まで待たせる（この窓の文書と、再読み込みの後の文書の両方）。 */
export async function holdRefresh(page: Page): Promise<void> {
  await page.evaluate(() => {
    sessionStorage.setItem("rimeUiHarnessHoldRefresh", "1");
  });
}
