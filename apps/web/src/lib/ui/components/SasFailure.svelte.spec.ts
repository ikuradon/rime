import { locks } from "node:worker_threads";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import type { DeviceKey, SasMessage } from "../../account/wasm.ts";
import { relayBody } from "../../pairing/relay.ts";
import { freshFactory, tab } from "../../storage/test-support.ts";
import type { recordSasPublishing } from "../../storage/index.ts";
import type { SasUi } from "../sas-flow.ts";
import { attemptOverrides, key, puts, quick, runRecipient, shown, sid } from "./session-support.ts";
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

/** Signs the first request; every later signature fails. */
function signsOnce(): DeviceKey {
  let signed = 0;
  return {
    ...key,
    signRequest: () => {
      signed += 1;
      if (signed > 1) throw new Error("fixture signer failure");
      return "fixture signature";
    },
  };
}

test("a create whose answer was lost and whose re-signing fails stays unconfirmed (F1)", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.reject(new TypeError("fixture connection lost")));
  const text = await shown(transport, { signer: signsOnce(), sleep: quick });
  expect(recordPublishing).toHaveBeenCalledTimes(1);
  expect(puts(transport)).toBe(1);
  expect(text).toContain("確認できませんでした");
  expect(text).toContain("QR の招待コード");
  expect(text).not.toMatch(/準備を終えられません|中継に受け付けられません|途中の値が合いません/u);
}, 10_000);

/** The signed PUT is unauthorized; the clock sync it starts finds no server endpoint. */
function target(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input.toString();
}

function clockMissing(input: RequestInfo | URL): Promise<Response> {
  if (target(input).endsWith("/v1/server"))
    return Promise.resolve(Response.json({ error: { code: "not_found" } }, { status: 404 }));
  return Promise.resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }));
}

test("a clock sync answered 404 does not say the mailbox ended (F2)", async () => {
  const transport = vi.fn<typeof fetch>().mockImplementation(clockMissing);
  const text = await shown(transport);
  expect(recordPublishing).toHaveBeenCalledTimes(1);
  expect(puts(transport)).toBe(1);
  expect(
    transport.mock.calls.filter(([input]) => target(input).endsWith("/v1/server")),
  ).toHaveLength(1);
  expect(text).toContain("時刻");
  expect(text).not.toMatch(/受け渡しが終わりました|中継に受け付けられません|途中の値が合いません/u);
}, 10_000);

/** The create is accepted and D1's opening and confirmation are on the relay. */
function peerConfirmed(_input: RequestInfo | URL, options?: RequestInit): Promise<Response> {
  if (options?.method !== "GET") return Promise.resolve(new Response(null, { status: 204 }));
  return Promise.resolve(
    Response.json({
      expires_at: Math.floor(Date.now() / 1000) + 600,
      messages: [
        { role: "d1", message: relayBody("open1", new Uint8Array(32)) },
        { role: "d1", message: relayBody("confirm1", new Uint8Array(32)) },
      ],
    }),
  );
}

function fails(): never {
  throw new Error("fixture local failure");
}

const confirmation: SasMessage = {
  sid,
  kind: "confirm2",
  value: new Uint8Array(32),
  free() {},
};

test.each([
  ["confirmLocal", { confirmLocal: fails }],
  ["finish", { confirmLocal: () => confirmation, finish: fails }],
] as const)(
  "a local %s exception is not shown as the other device's values (F3)",
  async (_, overrides) => {
    attemptOverrides.current = {
      emojiIndices: () => Uint8Array.of(0, 1, 2, 3, 4, 5, 6),
      ...overrides,
    };
    const transport = vi.fn<typeof fetch>().mockImplementation(peerConfirmed);
    const db = tab(freshFactory());
    try {
      render(SasSession, {
        role: "d2",
        page: new AbortController().signal,
        run: (ui: SasUi, signal: AbortSignal) =>
          runRecipient(db, transport, ui, signal, { sleep: quick }),
        close: vi.fn<() => void>(),
      });
      await fireEvent.click(await screen.findByRole("button", { name: "7 個とも同じ順で同じ" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("照合を完了できませんでした");
      expect(alert.textContent).not.toMatch(/途中の値が合いません|中継に受け付けられません/u);
      expect(await screen.findByRole("button", { name: "照合画面を閉じる" })).toBeTruthy();
    } finally {
      db.close();
    }
  },
  10_000,
);
