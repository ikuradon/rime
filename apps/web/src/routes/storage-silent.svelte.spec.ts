// t542: 保存（メインのデータベース）が答えない間、どの入口も「読み込んでいます…」だけで止まらない。
import { cleanup, render, screen } from "@testing-library/svelte";
import { setImmediate as immediate } from "node:timers/promises";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "../lib/storage/index.ts";
import {
  freshFactory,
  stallTransactions,
  type TransactionStall,
} from "../lib/storage/test-support.ts";
import { confirmUrl } from "../lib/ui/confirm-contract.ts";
import type * as runtimeModule from "../lib/ui/runtime.ts";
import { READ_STALLED_NOTICE } from "../lib/ui/storage-stall.ts";

vi.mock("$app/paths", () => ({ resolve: (path: string) => path, asset: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("$app/state", () => ({
  page: { url: new URL(confirmUrl("a".repeat(64), "b".repeat(64), 2000), "https://rime.example") },
}));
vi.mock("../lib/ui/runtime.ts", async (original) => ({
  ...(await original<typeof runtimeModule>()),
  runtime: () =>
    Promise.resolve({
      db: new Connection(),
      wasm: {},
      origin: location.origin,
      transport: () => Promise.reject(new Error("offline")),
    }),
}));

const LOADING = "読み込んでいます…";
let stall: TransactionStall | undefined;

beforeEach(() => {
  vi.stubGlobal("indexedDB", freshFactory());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 時計を進め、その間に終わる保存の処理（作り物は setImmediate で動く）も済ませる。 */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one step of the clock at a time
    await vi.advanceTimersByTimeAsync(Math.min(500, left));
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    for (let turn = 0; turn < 5; turn += 1) await immediate();
  }
  await tick();
}

test("the start page and the approval page say that the storage does not answer", async () => {
  const { default: Home } = await import("./+page.svelte");
  const { default: Confirm } = await import("./confirm/+page.svelte");
  const { default: Clients } = await import("./clients/+page.svelte");
  const { app } = await import("../lib/ui/app.svelte.ts");
  const pages = [Home, Confirm, Clients];
  for (const page of pages) render(page);
  // 読み取りも書き込みも始まらず、終わらない（iPhone で見た形）。
  // oxlint-disable-next-line vitest/no-conditional-in-test -- which transactions stay silent
  stall = stallTransactions("never", (mode, name) => mode !== "versionchange" && name === "rime");
  void app.init();
  await pass(3000);
  expect(screen.getAllByText(LOADING)).toHaveLength(pages.length);
  // 確認ページは、いつも下に出している。
  expect(screen.getAllByRole("link", { name: "通知の診断" })).toHaveLength(1);

  await pass(4000);
  expect(app.phase).toBe("loading");
  // t580: 起動が続く間は、この端末の記録への道を出す。
  expect(screen.getAllByRole("link", { name: "通知の診断" })).toHaveLength(pages.length);
  expect(screen.getAllByText(READ_STALLED_NOTICE)).toHaveLength(pages.length);
  expect(screen.queryByText(LOADING)).toBeNull();
  // 起動していないだけの端末を、登録されていないとは言わない。
  expect(screen.queryByText("登録済みの端末でだけ使えます。")).toBeNull();
});
