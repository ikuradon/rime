// oxlint-disable import/max-dependencies -- Exercise the receiver, signed send hook, Writer and UI together.
import { locks } from "node:worker_threads";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import type { AccountWasm, DeviceKey, SasAttempt, SasMessage } from "../../account/wasm.ts";
import { registrationClient } from "../../account/writer-client.ts";
import { ApiClient, ApiFailure } from "../../api/index.ts";
import { startRecipientSas } from "../../pairing/sas-start.ts";
import {
  acquireRegistration,
  saveDeviceKey,
  type recordSasPublishing,
} from "../../storage/index.ts";
import { freshFactory, tab } from "../../storage/test-support.ts";
import { SasEnded, type SasUi } from "../sas-flow.ts";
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
});

const sid = "01".repeat(16);
const origin = "https://rime.example";
const key: DeviceKey = {
  publicKey: "ab".repeat(32),
  export: () => Uint8Array.of(1),
  signRequest: () => "fixture signature",
  free() {},
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the SAS start runs in this fixture.
const wasm = {
  SasAttempt: {
    async startRecipientRecorded(
      _key: DeviceKey,
      _origin: string,
      record: (id: string) => Promise<void>,
    ): Promise<[SasAttempt, SasMessage]> {
      await record(sid);
      const attempt: SasAttempt = {
        receive: vi.fn<SasAttempt["receive"]>(),
        emojiIndices: vi.fn<SasAttempt["emojiIndices"]>(),
        confirmLocal: vi.fn<SasAttempt["confirmLocal"]>(),
        finish: vi.fn<SasAttempt["finish"]>(),
        finishWithPin: vi.fn<SasAttempt["finishWithPin"]>(),
        free() {},
      };
      return [attempt, { sid, kind: "commit2", value: new Uint8Array(32), free() {} }];
    },
  },
} as AccountWasm;

async function runRecipient(
  db: ReturnType<typeof tab>,
  transport: typeof fetch,
  ui: SasUi,
  signal: AbortSignal,
) {
  const lease = await acquireRegistration(db, { origin, kind: "join", mode: "sas", signal });
  try {
    await saveDeviceKey(lease.writer, key.publicKey, key.export());
    const api = registrationClient(new ApiClient(origin, key, transport), lease.writer);
    const driver = await startRecipientSas({
      wasm,
      api,
      key,
      lease,
      onView(view) {
        ui.onView(view);
      },
    });
    driver.start();
    const outcome = await driver.result();
    if (!outcome.ok) throw new SasEnded(outcome.reason);
    outcome.handle.free();
  } finally {
    await lease.end();
  }
}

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
