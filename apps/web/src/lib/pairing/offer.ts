// oxlint-disable eslint/max-classes-per-file, eslint/max-lines, import/max-dependencies -- the two refusals, the plan and the cleanup are one module's contract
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
  type Writer,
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
  constructor(
    readonly reason: "pending" | "record-missing" | "conflicting" | "revoked" | "retained-lost",
  ) {
    super(`offer_stopped_${reason}`);
    this.name = "OfferStopped";
  }
}

export type Plan =
  | { kind: "fresh" }
  | { kind: "b-only"; retainedUserPairId: string }
  /** Both pairs are active; their IDs are what `confirmed` checks again later. */
  | { kind: "complete"; pairIds: string[] };

/** The "D1 が確認した状態" table of architecture 4.5.3. */
export function planOffer(list: DeviceList, k2: string, records: readonly StartRecord[]): Plan {
  const device = list.devices.find((entry) => entry.device_key === k2);
  if (device === undefined) return { kind: "fresh" };
  if (device.state === "revoked") throw new OfferStopped("revoked");
  const live = device.pairs.filter((pair) => pair.state !== "revoked");
  if (live.some((pair) => pair.state === "pending")) throw new OfferStopped("pending");
  const a = live.filter((pair) => pair.purpose === "user");
  const b = live.filter((pair) => pair.purpose === "signer");
  const [first] = a;
  const [second] = b;
  if (first !== undefined && second !== undefined && a.length === 1 && b.length === 1) {
    return { kind: "complete", pairIds: [first.pair_id, second.pair_id] };
  }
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
// oxlint-disable-next-line eslint/max-lines-per-function -- known IDs, unknown IDs and the wait share one pass
export async function settleStarts(
  env: {
    api: ApiClient;
    /** The owner's writer (the lease alone): settling an old start is not tied to one generation. */
    owner: Writer;
    guard?: () => Promise<void>;
  },
  k2: string,
): Promise<void> {
  const { api, owner: db } = env;
  const records = await listStartRecords(db, api.origin, k2);
  const requests = new DurableRequests(db, api);
  // Known enrollment IDs first: one start of unknown result must not keep a known one waiting.
  const open = records
    .filter((entry) => !entry.resolved)
    .toSorted((a, b) => Number(a.enrollmentId === null) - Number(b.enrollmentId === null));
  let waiting: number | undefined;
  for (const record of open) {
    // oxlint-disable-next-line eslint/no-await-in-loop
    await env.guard?.();
    const id = record.enrollmentId;
    if (id === null) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { server_time: serverNow } = await api.server();
      const settled = record.lastTs + SKEW_SECONDS + ENROLLMENT_SECONDS;
      if (serverNow <= settled) {
        waiting = Math.max(waiting ?? 0, settled);
        continue;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      await requests.complete(record.startOp);
    } else {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await cancelEnrollment(api, id);
      } catch (error) {
        // Closed already is as good as cancelled. An active one (conflict) is judged by the
        // device list, never cancelled.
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
  if (waiting !== undefined) throw new OfferWaiting(waiting);
}

export interface Offered {
  kind: "started";
  recipientKey: string;
  purposes: KeyPurpose[];
  pairs: Partial<Record<KeyPurpose, ResharedPair>>;
  /** The pair IDs this offer is expected to turn active (the retained A included for B only). */
  expectedPairIds: string[];
  /** After the recipient is active: discard retry material and mark the records done. */
  finish(): Promise<void>;
}

/** The recipient was already complete when we looked; `confirmed` still checks again. */
export interface AlreadyComplete {
  kind: "complete";
  recipientKey: string;
  expectedPairIds: string[];
}

export type OfferResult = Offered | AlreadyComplete;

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
  // Reads and the cancels of old registrations stop with the generation.
  const readApi = api.withSignal(trial.signal);
  await settleStarts(
    { api: trial.ownerApi(readApi), owner: trial.ownerWriter(), guard: () => trial.guard() },
    k2,
  );
  await trial.guard();
  const before = await listStartRecords(db, api.origin, k2);
  const plan = planOffer(await devices(readApi), k2, before);
  if (plan.kind === "complete") {
    return { kind: "complete", recipientKey: k2, expectedPairIds: plan.pairIds };
  }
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
  const windows = new Map<string, number>();
  const recording = recordingApi(env, k2, generation, request.until, windows);
  const operations: Record<KeyPurpose, ReshareOperation> = {
    user: reshareOperation(),
    signer: reshareOperation(),
  };
  // oxlint-disable-next-line eslint/max-lines-per-function -- the hooks of one start share its record, ts and ticket
  const start = (purpose: KeyPurpose) =>
    offerReshare(
      wasm,
      trial.writer(),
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
          beforeStart: async () => {
            // B only: the retained A must still be there right before B is started (4.5.3).
            if (plan.kind === "b-only") await retainedStillActive(api, k2, plan.retainedUserPairId);
            await saveStartRecord(trial.writer(), record(purpose, operations[purpose].startId));
          },
          // A ticket or an acceptance may come back after the generation closed: it is still
          // written, into the record of its own generation, while this tab owns the lease.
          ticket: (enrollmentId, expiresAt) => {
            windows.set(enrollmentId, expiresAt);
            return updateStartRecord(
              trial.ownerWriter(),
              api.origin,
              k2,
              generation,
              purpose,
              (value) => ({
                ...value,
                enrollmentId,
                expiresAt,
              }),
            );
          },
          accepted: (pairId) =>
            updateStartRecord(
              trial.ownerWriter(),
              api.origin,
              k2,
              generation,
              purpose,
              (value) => ({
                ...value,
                pairId,
              }),
            ),
        },
      },
    );
  const pairs: Partial<Record<KeyPurpose, ResharedPair>> = {};
  // Wait for both starts to settle even when one fails, so nothing keeps sending in the
  // background after this call has reported its error.
  const settled = await Promise.allSettled(
    purposes.map(async (purpose) => [purpose, await start(purpose)] as const),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    // One start may have a ticket and an accepted contribution: cancel what is known at once.
    await settleStarts({ api: trial.ownerApi(api), owner: trial.ownerWriter() }, k2).catch(
      () => {},
    );
    throw failed.reason;
  }
  for (const result of settled) {
    if (result.status === "fulfilled") pairs[result.value[0]] = result.value[1];
  }
  return {
    kind: "started",
    recipientKey: k2,
    purposes,
    pairs,
    expectedPairIds: [
      ...(plan.kind === "b-only" ? [plan.retainedUserPairId] : []),
      ...Object.values(pairs).map((pair) => pair.pairId),
    ],
    async finish() {
      for (const purpose of purposes) {
        const pair = pairs[purpose];
        if (pair === undefined) continue;
        // oxlint-disable-next-line eslint/no-await-in-loop
        await finishReshare(trial.ownerWriter(), api, pair.enrollmentId, operations[purpose]);
        // oxlint-disable-next-line eslint/no-await-in-loop
        await updateStartRecord(
          trial.ownerWriter(),
          api.origin,
          k2,
          generation,
          purpose,
          (value) => ({
            ...value,
            resolved: true,
          }),
        );
      }
    },
  };
}

/** B only: A under the recipient's key is still active and is the one we recorded. */
async function retainedStillActive(api: ApiClient, k2: string, retained: string): Promise<void> {
  const list = await devices(api);
  const device = list.devices.find((entry) => entry.device_key === k2);
  const active = device?.pairs.some(
    (pair) => pair.purpose === "user" && pair.state === "active" && pair.pair_id === retained,
  );
  if (device === undefined || device.state === "revoked" || active !== true) {
    throw new OfferStopped("retained-lost");
  }
}

const ENROLLMENT_MESSAGES = /^\/v1\/enrollments\/[0-9a-f]{64}\/messages$/u;

/**
 * The client that sends this generation's start and contribution requests. Each of them, and each
 * re-signed retry, first checks the open generation and this device's window; a start also makes
 * the largest `ts` it may carry durable, and checks again before it goes out.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- the window checks and the durable ts update are one transport
function recordingApi(
  env: OfferEnv,
  k2: string,
  generation: number,
  until: OfferRequest["until"],
  windows: ReadonlyMap<string, number>,
): ApiClient {
  const { api, trial } = env;
  // The device's window and the enrollment's own expiry are checked last, as the request leaves.
  const timely = (path: string): void => {
    if (until?.expired() === true) throw new ApiFailure("enrollment_closed");
    const id = /^\/v1\/enrollments\/([0-9a-f]{64})\/messages$/u.exec(path)?.[1];
    const expiry = id === undefined ? undefined : windows.get(id);
    if (expiry !== undefined && api.now() >= expiry) throw new ApiFailure("enrollment_closed");
  };
  const check = async (path: string): Promise<void> => {
    await trial.guard();
    timely(path);
  };
  return api.withTransport((inner) => async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    // A read stops with the generation; a start or contribution is never cut off in flight, so
    // that a ticket that comes late can still be recorded and cancelled.
    if (init?.method === undefined || init.method === "GET") {
      return inner(input, {
        ...init,
        signal: AbortSignal.any([trial.signal, ...(init?.signal ? [init.signal] : [])]),
      });
    }
    if (init?.method === "POST" && (path === "/v1/enrollments" || ENROLLMENT_MESSAGES.test(path))) {
      await check(path);
      if (path === "/v1/enrollments") {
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
        await updateStartRecord(trial.writer(), api.origin, k2, generation, purpose, (value) => ({
          ...value,
          lastTs: Math.max(value.lastTs, Number(ts)),
        }));
        // The tab may have been closed while the ts was being made durable.
        await check(path);
      }
    }
    return inner(input, init);
  });
}
