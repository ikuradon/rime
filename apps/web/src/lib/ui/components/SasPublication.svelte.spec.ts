import { locks } from "node:worker_threads";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import type { DeviceKey } from "../../account/wasm.ts";
import { ApiFailure } from "../../api/index.ts";
import { freshFactory, tab } from "../../storage/test-support.ts";
import type { recordSasPublishing } from "../../storage/index.ts";
import type { SasUi } from "../sas-flow.ts";
import { attemptOverrides, key, puts, runRecipient, shown } from "./session-support.ts";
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

/** Expire the request after it reaches the relay fixture. A real timer can fire during
 * the asynchronous registration checks before fetch, especially under load. */
function timeoutTransport(method: "PUT" | "GET") {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let request: AbortController | undefined;
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 8000) return timeout(ms);
    request = new AbortController();
    return request.signal;
  });
  return vi.fn<typeof fetch>().mockImplementation((_input, options) => {
    if (options?.method !== method) return Promise.resolve(new Response(null, { status: 204 }));
    const pending = request;
    if (pending === undefined) throw new Error("missing SAS request timeout");
    queueMicrotask(() => {
      pending.abort(new DOMException("fixture request timed out", "TimeoutError"));
    });
    return Promise.withResolvers<Response>().promise;
  });
}

test("a sent create that times out says its result is unconfirmed (N1)", async () => {
  const transport = timeoutTransport("PUT");
  const text = await shown(transport);
  expect(recordPublishing).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual(["PUT"]);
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
  const transport = timeoutTransport("GET");
  const text = await shown(transport);
  expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual(["PUT", "GET"]);
  expect(text).toContain("確認できませんでした");
  expect(text).not.toMatch(/途中の値が合いません|中継に受け付けられません|準備を終えられません/u);
}, 10_000);
