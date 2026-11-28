import type {
  AccountWasm,
  DeviceKey,
  PairingPin,
  SasAttempt,
  SasMessage,
} from "../account/wasm.ts";
import { wasmCall } from "../account/wasm.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { isSid } from "../storage/index.ts";
import { COMPARISON_MS, Deadline, systemClocks, type Clocks } from "./deadline.ts";
import { guardedApi } from "./guarded-api.ts";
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
  /**
   * D2 only: runs once this attempt's start is recorded and spent, and before any secret is made.
   * Its requests (clock sync, cleanup of an older registration) therefore come after the slot is
   * spent. It may return the verified pin for a retained A.
   */
  afterRecord?: () => Promise<PairingPin | undefined>;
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
  deadline: Deadline,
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
    // Ten minutes, counted from before the start was recorded; the relay's mailbox has its own end.
    deadline,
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
  const deadline = new Deadline(COMPARISON_MS, ctx.clocks ?? systemClocks);
  let failure: { error: unknown } | undefined;
  let pin = ctx.pin;
  let attempt: SasAttempt;
  let commit2: SasMessage;
  try {
    [attempt, commit2] = await ctx.wasm.SasAttempt.startRecipientRecorded(
      ctx.key,
      ctx.api.origin,
      async (sid) => {
        try {
          await ctx.trial.begin("sas", sid);
          pin = (await ctx.afterRecord?.()) ?? pin;
        } catch (error) {
          failure = { error };
          throw error;
        }
      },
    );
  } catch (error) {
    pin?.free();
    await ctx.trial.close("start-failed");
    if (failure !== undefined) throw failure.error;
    throw error instanceof Error ? error : new ApiFailure("invalid_request");
  }
  const sid = commit2.sid;
  const api = guardedApi(ctx.api, ctx.trial, () => {
    if (deadline.expired()) throw new ApiFailure("enrollment_closed");
  });
  return driver(ctx, "d2", sid, attempt, commit2, new PairingRelay(api, sid), deadline, pin);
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
  if (!isSid(sid)) {
    await ctx.trial.close("invalid-sid");
    throw new ApiFailure("invalid_request");
  }
  // The clock for the 10 minutes starts before any of the work of starting.
  const deadline = new Deadline(COMPARISON_MS, ctx.clocks ?? systemClocks);
  await ctx.trial.begin("sas", sid);
  try {
    const api = guardedApi(ctx.api, ctx.trial, () => {
      if (deadline.expired()) throw new ApiFailure("enrollment_closed");
    });
    const relay = new PairingRelay(api, sid);
    const view = await readFirst(relay);
    await ctx.trial.guard();
    // The first answer may come back after this device's 10 minutes: no commitment is made then.
    if (deadline.expired()) throw new ApiFailure("enrollment_closed");
    if (ctx.api.now() >= view.expiresAt) throw new ApiFailure("not_found");
    const commit2 = view.messages.find((entry) => entry.role === "d2" && entry.kind === "commit2");
    if (commit2 === undefined) throw new ApiFailure("not_found");
    const [attempt, commit1] = wasmCall(
      () =>
        ctx.wasm.SasAttempt.acceptSource(ctx.key, ctx.api.origin, sid, accountId, commit2.value),
      "invalid_response",
    );
    return driver(ctx, "d1", sid, attempt, commit1, relay, deadline);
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
