import type {
  AccountWasm,
  DeviceKey,
  PairingPin,
  SasAttempt,
  SasMessage,
} from "../account/wasm.ts";
import { wasmCall } from "../account/wasm.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { isSid, PairingStartError } from "../storage/index.ts";
import { COMPARISON_MS, Deadline, systemClocks, type Clocks } from "./deadline.ts";
import { PairingRelay } from "./relay.ts";
import { SasDriver, type SasView } from "./sas-driver.ts";
import type { Trial } from "./trial.ts";

export interface SasStartContext {
  wasm: AccountWasm;
  api: ApiClient;
  key: DeviceKey;
  trial: Trial;
  clocks?: Clocks;
  /** D2 only: a verified retained A, for a B-only retry. */
  pin?: PairingPin;
  onView?: (view: SasView) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function driver(
  ctx: SasStartContext,
  role: "d1" | "d2",
  sid: string,
  attempt: SasAttempt,
  first: SasMessage,
  relay: PairingRelay,
  pin?: PairingPin,
): SasDriver {
  const clocks = ctx.clocks ?? systemClocks;
  return new SasDriver({
    role,
    sid,
    attempt,
    first,
    relay,
    ...(pin === undefined ? {} : { pin }),
    // Ten minutes from this device's own start; the relay's mailbox has its own fixed end.
    deadline: new Deadline(COMPARISON_MS, clocks),
    guard: () => ctx.trial.guard(),
    serverNow: () => ctx.api.now(),
    signal: ctx.trial.signal,
    clocks,
    ...(ctx.onView === undefined ? {} : { onView: ctx.onView }),
    ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
  });
}

/**
 * D2: generate the sid, record it and spend one start in the same transaction, and only then
 * make secrets and the commitment (architecture 4.5.2). Nothing is sent until `start()`.
 */
export async function startRecipientSas(ctx: SasStartContext): Promise<SasDriver> {
  let refused: PairingStartError | undefined;
  let attempt: SasAttempt;
  let commit2: SasMessage;
  try {
    [attempt, commit2] = await ctx.wasm.SasAttempt.startRecipientRecorded(
      ctx.key,
      ctx.api.origin,
      async (sid) => {
        try {
          await ctx.trial.begin("sas", sid);
        } catch (error) {
          if (error instanceof PairingStartError) refused = error;
          throw error;
        }
      },
    );
  } catch (error) {
    ctx.pin?.free();
    if (refused !== undefined) throw refused;
    await ctx.trial.close("start-failed");
    throw error instanceof Error ? error : new ApiFailure("invalid_request");
  }
  const sid = commit2.sid;
  return driver(ctx, "d2", sid, attempt, commit2, new PairingRelay(ctx.api, sid), ctx.pin);
}

/**
 * D1: the typed sid is checked for shape, then recorded and spent before any request. Then the
 * relay's commit2 for that sid is read and D1's commitment is made from it.
 */
export async function joinSourceSas(
  ctx: SasStartContext,
  sid: string,
  accountId: string,
): Promise<SasDriver> {
  if (!isSid(sid)) throw new ApiFailure("invalid_request");
  await ctx.trial.begin("sas", sid);
  try {
    const relay = new PairingRelay(ctx.api, sid);
    const view = await readFirst(relay);
    if (ctx.api.now() >= view.expiresAt) throw new ApiFailure("not_found");
    const commit2 = view.messages.find((entry) => entry.role === "d2" && entry.kind === "commit2");
    if (commit2 === undefined) throw new ApiFailure("not_found");
    await ctx.trial.guard();
    const [attempt, commit1] = wasmCall(
      () =>
        ctx.wasm.SasAttempt.acceptSource(
          ctx.key,
          ctx.api.origin,
          sid,
          accountId,
          commit2.value,
        ),
      "invalid_response",
    );
    return driver(ctx, "d1", sid, attempt, commit1, relay);
  } catch (error) {
    await ctx.trial.close("join-failed");
    throw error;
  }
}

async function readFirst(relay: PairingRelay) {
  // One retry for a lost connection. A 404 (unknown, expired, or not ours) is final.
  try {
    return await relay.read();
  } catch (error) {
    if (!(error instanceof ApiFailure) || !["network", "unavailable"].includes(error.code)) {
      throw error;
    }
    return relay.read();
  }
}
