import { expect, test, vi } from "vite-plus/test";
import { available } from "../account/integration-support.ts";
import type { KitWasm } from "../account/recovery-kit.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { RegistrationBusy } from "../storage/index.ts";
import { freshFactory, snapshotStorage, tab } from "../storage/test-support.ts";
import { Registration } from "./registration-flow.ts";
import { startJoining } from "./device-flow.ts";
import { initSyncWasm } from "../sync/signed-record-support.ts";
import type { AppWasm, Runtime } from "./runtime.ts";

type Procedure = "account" | "join" | "recover";
const procedures: Procedure[] = ["account", "join", "recover"];
const origin = "https://rime.example";

function begin(rt: Runtime & { wasm: KitWasm }, procedure: Procedure, signal: AbortSignal) {
  switch (procedure) {
    case "account":
      return Registration.start(rt, { kind: "dkg", name: "Test" }, signal);
    case "join":
      return startJoining(rt, undefined, signal);
    case "recover":
      return RecoveryBrowser.open(rt.wasm, rt.db, rt.origin, true, rt.transport, signal);
    default:
      throw new Error("unknown procedure");
  }
}

async function started(
  first: Procedure,
  winner: Promise<unknown>,
  arrived: Promise<void>,
): Promise<void> {
  await (first === "account" ? winner : Promise.race([winner, arrived]));
}

async function cleanWinner(settled: Promise<unknown>): Promise<void> {
  const opened = await settled;
  if (opened instanceof Registration) await opened.free();
}

function clockSignal(options?: RequestInit): AbortSignal {
  if (!options?.signal) throw new Error("recovery clock was not cancellable");
  return options.signal;
}

test
  .skipIf(!available)
  .each(
    procedures.flatMap((first) =>
      procedures.filter((second) => first !== second).map((second) => [first, second] as const),
    ),
  )("%s in one tab refuses %s in another before any communication", async (first, second) => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test uses the complete wasm package
  const wasm = (await initSyncWasm()) as unknown as AppWasm & KitWasm;
  const factory = freshFactory();
  const left = tab(factory);
  const right = tab(factory);
  const arrived = Promise.withResolvers<void>();
  const control = new AbortController();
  const paused: typeof fetch = (_request, options) => {
    arrived.resolve();
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener(
        "abort",
        () => {
          reject(new Error("cancelled"));
        },
        {
          once: true,
        },
      );
    });
  };
  const fetcher = vi.fn<typeof fetch>();
  const winner = begin({ wasm, db: left, origin, transport: paused }, first, control.signal);
  const settled = winner.catch(() => null);
  try {
    await started(first, winner, arrived.promise);
    const before = await snapshotStorage(left);
    await expect(
      begin({ wasm, db: right, origin, transport: fetcher }, second, new AbortController().signal),
    ).rejects.toBeInstanceOf(RegistrationBusy);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await snapshotStorage(right)).toEqual(before);
  } finally {
    control.abort();
    await cleanWinner(settled);
    left.close();
    right.close();
  }
});

test.skipIf(!available)(
  "leaving recovery while its clock request is pending ignores a late success",
  async () => {
    const wasm = await initSyncWasm();
    const db = tab(freshFactory());
    const control = new AbortController();
    const arrived = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<Response>();
    const transport = vi.fn<typeof fetch>((_request, options) => {
      arrived.resolve(clockSignal(options));
      return response.promise;
    });
    const opening = RecoveryBrowser.open(wasm, db, origin, true, transport, control.signal);
    const outcome = opening.catch((error: unknown) => error);
    const request = await arrived.promise;
    control.abort();
    expect(request.aborted).toBe(true);
    response.resolve(Response.json({}));
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(transport).toHaveBeenCalledTimes(1);
    db.close();
  },
);
