// oxlint-disable import/max-dependencies -- One fixture drives the receiver, signed send hook, Writer and UI.
import { fireEvent, render, screen } from "@testing-library/svelte";
import { expect, vi } from "vite-plus/test";
import type { AccountWasm, DeviceKey, SasAttempt, SasMessage } from "../../account/wasm.ts";
import { registrationClient } from "../../account/writer-client.ts";
import { ApiClient } from "../../api/index.ts";
import { startRecipientSas, type SasStartContext } from "../../pairing/sas-start.ts";
import { acquireRegistration, saveDeviceKey } from "../../storage/index.ts";
import { freshFactory, tab } from "../../storage/test-support.ts";
import { SasEnded, type SasUi } from "../sas-flow.ts";
import SasSession from "./SasSession.svelte";

/** D2's SAS session over an injected transport, with the WASM attempt replaced. */
export const sid = "01".repeat(16);
export const origin = "https://rime.example";
export const key: DeviceKey = {
  publicKey: "ab".repeat(32),
  export: () => Uint8Array.of(1),
  signRequest: () => "fixture signature",
  free() {},
};

/** Replaces methods of the next attempt the fixture starts. */
export const attemptOverrides: { current: Partial<SasAttempt> } = { current: {} };

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the SAS start runs in this fixture.
export const wasm = {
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
        ...attemptOverrides.current,
      };
      return [attempt, { sid, kind: "commit2", value: new Uint8Array(32), free() {} }];
    },
  },
} as AccountWasm;

export interface RunOptions {
  signer?: DeviceKey;
  sleep?: SasStartContext["sleep"];
}

export async function runRecipient(
  db: ReturnType<typeof tab>,
  transport: typeof fetch,
  ui: SasUi,
  signal: AbortSignal,
  { signer = key, sleep }: RunOptions = {},
) {
  const lease = await acquireRegistration(db, { origin, kind: "join", mode: "sas", signal });
  try {
    await saveDeviceKey(lease.writer, signer.publicKey, signer.export());
    // As in the D2 flow (device-flow.ts): an aborted request ends without waiting for transport.
    const api = registrationClient(
      new ApiClient(origin, signer, transport).interruptOnAbort(),
      lease.writer,
    );
    const driver = await startRecipientSas({
      wasm,
      api,
      key: signer,
      lease,
      onView(view) {
        ui.onView(view);
      },
      ...(sleep === undefined ? {} : { sleep }),
    });
    ui.onControls({
      confirm: () => driver.confirm(),
      reject: () => {
        driver.reject();
      },
      remainingMs: () => driver.remainingMs(),
    });
    driver.start();
    const outcome = await driver.result();
    if (!outcome.ok) throw new SasEnded(outcome.reason);
    outcome.handle.free();
  } finally {
    await lease.end();
  }
}

/** Shortens the comparison's 8-second request limit so a request without an answer times out. */
export function shortRequestTimeout(): void {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 8000 ? 30 : ms));
}

export function never(_input: RequestInfo | URL, options?: RequestInit): Promise<Response> {
  return new Promise((_resolve, fail) => {
    options?.signal?.addEventListener("abort", () => {
      fail(new DOMException("fixture aborted", "AbortError"));
    });
  });
}

export async function shown(transport: typeof fetch, options: RunOptions = {}) {
  const db = tab(freshFactory());
  const close = vi.fn<() => void>();
  try {
    render(SasSession, {
      role: "d2",
      page: new AbortController().signal,
      run: (ui: SasUi, signal: AbortSignal) => runRecipient(db, transport, ui, signal, options),
      close,
    });
    const alert = await screen.findByRole("alert");
    await fireEvent.click(await screen.findByRole("button", { name: "照合画面を閉じる" }));
    expect(close).toHaveBeenCalledTimes(1);
    return alert.textContent ?? "";
  } finally {
    db.close();
  }
}

export function puts(transport: ReturnType<typeof vi.fn<typeof fetch>>): number {
  return transport.mock.calls.filter(([, options]) => options?.method === "PUT").length;
}

/** Polls without the 2-second pace. */
export const quick: NonNullable<SasStartContext["sleep"]> = () =>
  new Promise((done) => {
    setTimeout(done, 1);
  });
