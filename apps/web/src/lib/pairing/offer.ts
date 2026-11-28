// oxlint-disable eslint/max-classes-per-file -- the two refusals are part of this module's contract
import type { DeviceList, KeyPurpose } from "@rime/api-types";
import {
  cancelEnrollment,
  devices,
  finishReshare,
  offerReshare,
  reshareOperation,
  type AccountWasm,
  type OfferTarget,
  type ReshareOperation,
  type ReshareSource,
  type ResharedPair,
} from "../account/index.ts";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  deleteEnrollment,
  listStartRecords,
  saveStartRecord,
  updateStartRecord,
  type DbSource,
  type StartRecord,
} from "../storage/index.ts";
import { TrialClosed, type Trial } from "./trial.ts";

/** D1 side of an enrollment for a verified recipient (QR or SAS), with 4.5.3's cleanup. */

/** An earlier start's outcome is not known yet; try again after this server time (seconds). */
export class OfferWaiting extends Error {
  constructor(readonly retryAtServerSeconds: number) {
    super("offer_waiting");
    this.name = "OfferWaiting";
  }
}

/** The recipient's state does not match any row of the 4.5.3 table. Nothing was started. */
export class OfferStopped extends Error {
  constructor(readonly reason: "pending" | "record-missing" | "conflicting" | "revoked") {
    super(`offer_stopped_${reason}`);
    this.name = "OfferStopped";
  }
}

export type Plan =
  | { kind: "fresh" }
  | { kind: "b-only"; retainedUserPairId: string }
  | { kind: "complete" };

/** The "D1 が確認した状態" table of architecture 4.5.3. */
export function planOffer(list: DeviceList, k2: string, records: readonly StartRecord[]): Plan {
  const device = list.devices.find((entry) => entry.device_key === k2);
  if (device === undefined) return { kind: "fresh" };
  if (device.state === "revoked") throw new OfferStopped("revoked");
  const live = device.pairs.filter((pair) => pair.state !== "revoked");
  if (live.some((pair) => pair.state === "pending")) throw new OfferStopped("pending");
  const a = live.filter((pair) => pair.purpose === "user");
  const b = live.filter((pair) => pair.purpose === "signer");
  if (a.length === 1 && b.length === 1) return { kind: "complete" };
  if (a.length === 0 && b.length === 0) return { kind: "fresh" };
  const retained = a[0];
  if (a.length !== 1 || b.length > 0 || retained === undefined) {
    throw new OfferStopped("conflicting");
  }
  const known = records.find(
    (record) => record.purpose === "user" && record.pairId === retained.pair_id,
  );
  if (known === undefined) throw new OfferStopped("record-missing");
  return { kind: "b-only", retainedUserPairId: retained.pair_id };
}

const SKEW_SECONDS = 60;
const ENROLLMENT_SECONDS = 900;

export interface OfferEnv {
  wasm: AccountWasm;
  db: DbSource;
  api: ApiClient;
  source: ReshareSource;
  trial: Trial;
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/**
 * Settles every unresolved start for this K2 before a new generation starts (4.5.3). A known
 * enrollment ID is cancelled; an unknown one is waited out until its last signature can no
 * longer have created an enrollment, judged by a fresh server time.
 */
export async function settleStarts(
  env: Pick<OfferEnv, "api" | "db"> & { guard?: () => Promise<void> },
  k2: string,
): Promise<void> {
  const { api, db } = env;
  const records = await listStartRecords(db, api.origin, k2);
  const requests = new DurableRequests(db, api);
  for (const record of records.filter((entry) => !entry.resolved)) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    await env.guard?.();
    const id = record.enrollmentId;
    if (id === null) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { server_time: serverNow } = await api.server();
      const settled = record.lastTs + SKEW_SECONDS + ENROLLMENT_SECONDS;
      if (serverNow <= settled) throw new OfferWaiting(settled);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await requests.complete(record.startOp);
    } else {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await cancelEnrollment(api, id);
      } catch (error) {
        // Closed already is as good as cancelled. An active one (conflict) is judged by the
        // device list below, never cancelled.
        if (
          !(
            error instanceof ApiFailure &&
            ["enrollment_closed", "not_found", "conflict"].includes(error.code)
          )
        ) {
          throw error;
        }
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      await requests.forgetTarget(`/v1/enrollments/${id}/messages`);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await requests.complete(record.startOp);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await deleteEnrollment(db, id);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await updateStartRecord(db, api.origin, k2, record.generation, record.purpose, (value) => ({
      ...value,
      resolved: true,
    }));
  }
}

export interface Offered {
  kind: "started";
  recipientKey: string;
  purposes: KeyPurpose[];
  pairs: Partial<Record<KeyPurpose, ResharedPair>>;
  /** After the recipient is active: discard retry material and mark the records done. */
  finish(): Promise<void>;
}

export type OfferResult = Offered | { kind: "complete" };

export interface OfferRequest {
  target: OfferTarget;
  name: string;
  /** This device's 15 minutes after its own finish (QR: the enrollment's own expiry only). */
  until?: { expired(): boolean };
}

/**
 * Starts the enrollment for a verified recipient: settles old starts, reads the recipient's
 * state, and starts A/B or only B. Every start POST is preceded by a record in IndexedDB,
 * and every re-signature by an update of the latest `ts` sent.
 */
export async function offerToRecipient(env: OfferEnv, request: OfferRequest): Promise<OfferResult> {
  try {
    return await offer(env, request);
  } catch (error) {
    // A closed generation shows up as a failed transport; report it as what it is.
    if (env.trial.closed && !(error instanceof TrialClosed)) throw new TrialClosed("closed");
    throw error;
  }
}

// oxlint-disable-next-line eslint/max-lines-per-function -- the start records, recording transport and hooks share one generation
async function offer(env: OfferEnv, request: OfferRequest): Promise<OfferResult> {
  const { wasm, db, api, source, trial } = env;
  const k2 = request.target.deviceKey;
  await settleStarts({ api, db, guard: () => trial.guard() }, k2);
  await trial.guard();
  const before = await listStartRecords(db, api.origin, k2);
  const plan = planOffer(await devices(api), k2, before);
  if (plan.kind === "complete") return { kind: "complete" };
  const purposes: KeyPurpose[] = plan.kind === "fresh" ? ["user", "signer"] : ["signer"];
  const generation = trial.generation;
  const record = (purpose: KeyPurpose, startOp: string): StartRecord => ({
    origin: api.origin,
    k1: source.key.publicKey,
    k2,
    accountId: source.accountId,
    generation,
    purpose,
    startOp,
    lastTs: api.now(),
    enrollmentId: null,
    expiresAt: null,
    pairId: null,
    resolved: false,
  });
  const recording = api.withTransport((inner) => async (input, init) => {
    if (init?.method === "POST" && new URL(requestUrl(input)).pathname === "/v1/enrollments") {
      const ts = /ts=(\d+)/u.exec(new Headers(init.headers).get("authorization") ?? "")?.[1];
      const body: unknown =
        init.body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(init.body)) : null;
      const spec: unknown =
        typeof body === "object" && body !== null && "spec" in body ? body.spec : undefined;
      const purpose =
        typeof spec === "object" && spec !== null && "purpose" in spec ? spec.purpose : undefined;
      if (ts === undefined || (purpose !== "user" && purpose !== "signer")) {
        throw new Error("unrecorded start");
      }
      // The generation must still be open, and the largest ts must be durable before it is sent.
      await trial.guard();
      await updateStartRecord(db, api.origin, k2, generation, purpose, (value) => ({
        ...value,
        lastTs: Math.max(value.lastTs, Number(ts)),
      }));
    }
    return inner(input, init);
  });
  const operations: Record<KeyPurpose, ReshareOperation> = {
    user: reshareOperation(),
    signer: reshareOperation(),
  };
  const start = (purpose: KeyPurpose) =>
    offerReshare(
      wasm,
      db,
      recording,
      source,
      request.target,
      request.name,
      "browser",
      purpose,
      operations[purpose],
      {
        guard: () => trial.guard(),
        ...(request.until === undefined ? {} : { until: request.until }),
        ...(plan.kind === "b-only" ? { retainedUserPairId: plan.retainedUserPairId } : {}),
        hooks: {
          beforeStart: () => saveStartRecord(db, record(purpose, operations[purpose].startId)),
          ticket: (enrollmentId, expiresAt) =>
            updateStartRecord(db, api.origin, k2, generation, purpose, (value) => ({
              ...value,
              enrollmentId,
              expiresAt,
            })),
          accepted: (pairId) =>
            updateStartRecord(db, api.origin, k2, generation, purpose, (value) => ({
              ...value,
              pairId,
            })),
        },
      },
    );
  const pairs: Partial<Record<KeyPurpose, ResharedPair>> = {};
  // Wait for both starts to settle even when one fails, so nothing keeps sending in the
  // background after this call has reported its error.
  const settled = await Promise.allSettled(
    purposes.map(async (purpose) => [purpose, await start(purpose)] as const),
  );
  for (const result of settled) {
    if (result.status === "rejected") throw result.reason;
    pairs[result.value[0]] = result.value[1];
  }
  return {
    kind: "started",
    recipientKey: k2,
    purposes,
    pairs,
    async finish() {
      for (const purpose of purposes) {
        const pair = pairs[purpose];
        if (pair === undefined) continue;
        // oxlint-disable-next-line eslint/no-await-in-loop
        await finishReshare(db, api, pair.enrollmentId, operations[purpose]);
        // oxlint-disable-next-line eslint/no-await-in-loop
        await updateStartRecord(db, api.origin, k2, generation, purpose, (value) => ({
          ...value,
          resolved: true,
        }));
      }
    },
  };
}
