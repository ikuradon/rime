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
import { ClockFailure } from "./clock-failure.ts";
import { PairingRelay } from "./relay.ts";
import { POLL_MS, SasDriver, waitForSasPoll, type SasView } from "./sas-driver.ts";

const REQUEST_MS = 8000;

export class SasFirstFailure extends Error {
  constructor(
    readonly reason: "missing" | "busy" | "connection",
    readonly slotReturned = false,
  ) {
    super("SAS first retrieval ended");
  }
}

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
  const returnSlot = await recordSasStart(ctx.lease.writer, sid);
  const api = comparisonApi(ctx.api, deadline);
  const firstApi = ctx.api.withSignal(ctx.lease.signal).withRequestTimeout(REQUEST_MS);
  const view = await readFirst(firstApi, sid, deadline, ctx.lease.signal, ctx.sleep).catch(
    async (error: unknown) => {
      ctx.lease.signal.throwIfAborted();
      const failure = connectionFailure(error) ? new SasFirstFailure("connection") : error;
      if (!(failure instanceof SasFirstFailure)) throw failure;
      // Leaving readFirst fixes its result. Only this path can return the slot, while the
      // caller still owns the lease. No response from the old read can enter acceptSource.
      const returned = await returnSlot?.().catch(() => false);
      ctx.lease.signal.throwIfAborted();
      throw new SasFirstFailure(failure.reason, returned === true);
    },
  );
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
  return api.withRequestTimeout(REQUEST_MS).withGuard(() => {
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

function connectionFailure(error: unknown): boolean {
  return (
    (error instanceof ApiFailure && error.status === undefined && error.code === "network") ||
    (error instanceof DOMException && error.name === "TimeoutError")
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- One loop owns the first acquisition and its last HTTP failure.
async function readFirst(
  api: ApiClient,
  sid: string,
  deadline: Deadline,
  signal: AbortSignal,
  sleep = waitForSasPoll,
) {
  let previous429 = false;
  const guarded = api.withGuard(() => {
    if (deadline.remainingMs() < REQUEST_MS) {
      return Promise.reject(
        previous429 ? new SasFirstFailure("busy") : new ApiFailure("enrollment_closed"),
      );
    }
    // This send replaces the previous answer as the basis for any final classification.
    previous429 = false;
    return Promise.resolve();
  });
  await guarded.server();
  const relay = new PairingRelay(guarded, sid);
  let delay = POLL_MS;
  let connectionRetry = true;
  /* oxlint-disable eslint/no-await-in-loop -- Each result controls the next signed request. */
  for (;;) {
    try {
      return await relay.read(() => {
        signal.throwIfAborted();
        if (deadline.expired()) throw new ApiFailure("enrollment_closed");
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ApiFailure)) throw error;
      if (!(error instanceof ClockFailure) && error.status === 404 && error.code === "not_found")
        throw new SasFirstFailure("missing");
      if (
        !(error instanceof ClockFailure) &&
        error.status === 429 &&
        error.code === "rate_limited"
      ) {
        delay = Math.min(Math.max(error.retry_after_ms ?? delay, POLL_MS), 60_000);
        if (deadline.remainingMs() < delay + REQUEST_MS) throw new SasFirstFailure("busy");
        previous429 = true;
        await sleep(delay, signal);
        continue;
      }
      if (!connectionRetry || !["network", "unavailable"].includes(error.code)) throw error;
      connectionRetry = false;
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
}
