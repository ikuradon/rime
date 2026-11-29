import { locks } from "node:worker_threads";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import type { DeviceKey } from "../../account/wasm.ts";
import { ApiFailure } from "../../api/index.ts";
import { freshFactory, tab } from "../../storage/test-support.ts";
import type { recordSasPublishing } from "../../storage/index.ts";
import type { SasUi } from "../sas-flow.ts";
import {
  attemptOverrides,
  key,
  never,
  puts,
  runRecipient,
  shortRequestTimeout,
  shown,
} from "./session-support.ts";
import SasSession from "./SasSession.svelte";

const recordPublishing = vi.hoisted(() => vi.fn<typeof recordSasPublishing>());
vi.mock("../../storage/index.ts", async (original) => ({
  ...(await original()),
  recordSasPublishing: recordPublishing,
}));

beforeAll(() => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
});
afterEach(() => {
  cleanup();
  recordPublishing.mockReset();
  vi.restoreAllMocks();
  attemptOverrides.current = {};
});

test.each([
  ["typed storage failure", new ApiFailure("storage_failed")],
  ["transaction error", new DOMException("fixture transaction failed", "QuotaExceededError")],
] as const)(
  "a publication %s sends no PUT and displays local preparation failed",
  async (_, failure) => {
    recordPublishing.mockRejectedValueOnce(failure);
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ error: { code: "rate_limited" } }, { status: 429 })),
      );
    const db = tab(freshFactory());
    const close = vi.fn<() => void>();
    try {
      render(SasSession, {
        role: "d2",
        page: new AbortController().signal,
        run: (ui: SasUi, signal: AbortSignal) => runRecipient(db, transport, ui, signal),
        close,
      });
      const alert = await screen.findByRole("alert");
      expect(recordPublishing).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(
        0,
      );
      expect(alert.textContent).toContain("この端末で照合の準備を終えられませんでした");
      expect(alert.textContent).toContain("新しい照合コード");
      expect(alert.textContent).not.toMatch(/中継に受け付けられません|途中の値が合いません/u);
      await fireEvent.click(await screen.findByRole("button", { name: "照合画面を閉じる" }));
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  },
  10_000,
);

/** The create is accepted; every later request goes unanswered. */
function createdThenSilent(input: RequestInfo | URL, options?: RequestInit): Promise<Response> {
  if (options?.method === "PUT") return Promise.resolve(new Response(null, { status: 204 }));
  return never(input, options);
}

test("a sent create that times out says its result is unconfirmed (N1)", async () => {
  shortRequestTimeout();
  const transport = vi.fn<typeof fetch>().mockImplementation(never);
  const text = await shown(transport);
  expect(recordPublishing).toHaveBeenCalledTimes(1);
  expect(puts(transport)).toBe(1);
  expect(text).toContain("確認できませんでした");
  expect(text).toContain("QR の招待コード");
  expect(text).not.toMatch(/準備を終えられません|中継に受け付けられません|途中の値が合いません/u);
}, 10_000);

test("a create answered with an unreadable body does not claim a rejection", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 })),
    );
  const text = await shown(transport);
  expect(recordPublishing).toHaveBeenCalledTimes(1);
  expect(puts(transport)).toBe(1);
  expect(text).toContain("確認できませんでした");
  expect(text).not.toMatch(/準備を終えられません|中継に受け付けられません|途中の値が合いません/u);
}, 10_000);

test("a signing failure sends nothing and says this device could not prepare (N2)", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockImplementation(() =>
      Promise.resolve(Response.json({ error: { code: "rate_limited" } }, { status: 429 })),
    );
  const broken: DeviceKey = {
    ...key,
    signRequest: () => {
      throw new Error("fixture signer failure");
    },
  };
  const text = await shown(transport, { signer: broken });
  expect(recordPublishing).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(text).toContain("この端末で照合の準備を終えられませんでした");
  expect(text).toContain("新しい照合コード");
  expect(text).not.toMatch(/中継に受け付けられません|途中の値が合いません|作成を制限/u);
}, 10_000);

test("a read that times out after the create does not claim a mismatch", async () => {
  shortRequestTimeout();
  const transport = vi.fn<typeof fetch>().mockImplementation(createdThenSilent);
  const text = await shown(transport);
  expect(puts(transport)).toBe(1);
  expect(transport.mock.calls.some(([, options]) => options?.method === "GET")).toBe(true);
  expect(text).toContain("確認できませんでした");
  expect(text).not.toMatch(/途中の値が合いません|中継に受け付けられません|準備を終えられません/u);
}, 10_000);
