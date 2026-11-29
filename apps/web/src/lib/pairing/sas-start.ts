import type {
  AccountWasm,
  DeviceKey,
  PairingPin,
  SasAttempt,
  SasMessage,
} from "../account/wasm.ts";
import { wasmCall } from "../account/wasm.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  checkRegistration,
  isSid,
  recordSasPublishing,
  recordSasStart,
  type RegistrationLease,
} from "../storage/index.ts";
import { COMPARISON_MS, Deadline } from "./deadline.ts";
import { PairingRelay } from "./relay.ts";
import { SasDriver, type SasView } from "./sas-driver.ts";

export interface SasStartContext {
  wasm: AccountWasm;
  api: ApiClient;
  key: DeviceKey;
  lease: RegistrationLease;
  /**
   * D2 only: runs once this attempt's start is recorded and spent, and before any secret is made.
   * Its requests (clock sync, cleanup of an older registration) therefore come after the slot is
   * spent. It may return the verified pin for a retained A.
   */
  afterRecord?: (api: ApiClient) => Promise<PairingPin | undefined>;
  onView?: (view: SasView) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function driver(
  ctx: SasStartContext,
  role: "d1" | "d2",
  sid: string,
  attempt: SasAttempt,
  first: SasMessage,
  api: ApiClient,
  deadline: Deadline,
  pin?: PairingPin,
): SasDriver {
  const traffic = new AbortController();
  const cancellation = new PairingRelay(api, sid);
  return new SasDriver({
    role,
    sid,
    attempt,
    first,
    relay: new PairingRelay(
      api.withSignal(traffic.signal),
      sid,
      role === "d2" ? () => recordSasPublishing(ctx.lease.writer, sid) : undefined,
    ),
    cancelRelay: () => cancellation.post("cancel", new Uint8Array()),
    abortTraffic: () => {
      traffic.abort();
    },
    ...(pin === undefined ? {} : { pin }),
    // Ten minutes, counted from before the start was recorded; the relay's mailbox has its own end.
    deadline,
    guard: () => checkRegistration(ctx.lease.writer),
    acceptExpiry: (remaining) => {
      deadline.shorten(remaining);
    },
    signal: ctx.lease.signal,
    ...(ctx.onView === undefined ? {} : { onView: ctx.onView }),
    ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
  });
}

/**
 * D2: generate the sid, record it and spend one start in the same transaction, and only then
 * make secrets and the commitment (architecture 4.5.2). Nothing is sent until `start()`.
 */
export async function startRecipientSas(ctx: SasStartContext): Promise<SasDriver> {
  const deadline = new Deadline(COMPARISON_MS);
  const api = comparisonApi(ctx.api, deadline);
  let failure: { error: unknown } | undefined;
  let pin: PairingPin | undefined;
  let attempt: SasAttempt;
  let commit2: SasMessage;
  try {
    [attempt, commit2] = await ctx.wasm.SasAttempt.startRecipientRecorded(
      ctx.key,
      ctx.api.origin,
      async (sid) => {
        try {
          await recordSasStart(ctx.lease.writer, sid);
          pin = await ctx.afterRecord?.(api);
          await checkRegistration(ctx.lease.writer);
          if (deadline.expired()) throw new ApiFailure("enrollment_closed");
        } catch (error) {
          failure = { error };
          throw error;
        }
      },
    );
  } catch {
    pin?.free();
    if (failure !== undefined) throw failure.error;
    throw new ApiFailure("invalid_request");
  }
  const sid = commit2.sid;
  try {
    await checkRegistration(ctx.lease.writer);
    if (deadline.expired()) throw new ApiFailure("enrollment_closed");
  } catch (error) {
    pin?.free();
    commit2.free();
    attempt.free();
    throw error;
  }
  return driver(ctx, "d2", sid, attempt, commit2, api, deadline, pin);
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
  // The clock for the 10 minutes starts before any of the work of starting.
  const deadline = new Deadline(COMPARISON_MS);
  await recordSasStart(ctx.lease.writer, sid);
  const api = comparisonApi(ctx.api, deadline);
  await api.server();
  const relay = new PairingRelay(api, sid);
  const view = await readFirst(relay);
  deadline.shorten(view.receivedRemaining);
  await checkRegistration(ctx.lease.writer);
  // The first answer may come back after this device's 10 minutes: no commitment is made then.
  if (deadline.expired()) throw new ApiFailure("enrollment_closed");
  const commit2 = view.messages.find((entry) => entry.role === "d2" && entry.kind === "commit2");
  if (commit2 === undefined) throw new ApiFailure("not_found");
  const [attempt, commit1] = wasmCall(
    () => ctx.wasm.SasAttempt.acceptSource(ctx.key, ctx.api.origin, sid, accountId, commit2.value),
    "invalid_response",
  );
  return driver(ctx, "d1", sid, attempt, commit1, api, deadline);
}

function comparisonApi(api: ApiClient, deadline: Deadline): ApiClient {
  return api.withRequestTimeout(8000).withGuard(() => {
    if (deadline.expired()) return Promise.reject(new ApiFailure("enrollment_closed"));
    return Promise.resolve();
  });
}

/** The origin must be usable for both SAS and the signed HTTP API. */
export function checkSasOrigin(origin: string): void {
  const url = new URL(origin);
  const labels = url.hostname.split(".");
  const last = labels.at(-1) ?? "";
  const numericHost = /^[0-9]/u.test(last);
  if (
    url.origin !== origin ||
    url.protocol !== "https:" ||
    url.port === "0" ||
    url.hostname.length > 253 ||
    (numericHost && labels.length !== 4) ||
    labels.some(
      (label) =>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label) ||
        (numericHost && (!/^(?:0|[1-9][0-9]{0,2})$/u.test(label) || Number(label) > 255)),
    )
  )
    throw new ApiFailure("invalid_request");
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
