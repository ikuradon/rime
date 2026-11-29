import type { StartOutboundRequest } from "@rime/api-types";
import { currentStores, sameActiveDevice, type CurrentDeviceRef } from "./current-device.ts";
import { onSuccess, transact, write, type DbSource } from "./db.ts";
import { compareDeleteOp } from "./ops.ts";
import { isOpRecord, row } from "./records.ts";
import { STORES, type OpRecord } from "./schema.ts";

interface OutboundOperation {
  body: StartOutboundRequest;
  origin: string;
  owner: string;
  signer: string;
  startedAt: number;
  reviewed?: OutboundSessionStatus;
  replacedJobs?: OutboundReservation[];
  /** Legacy rows saved only the immediately preceding job. */
  replacesJobId?: string;
}

export interface OutboundSessionStatus {
  state: "absent" | "known" | "blocked" | "logged_out";
  generation: number;
}

export interface OutboundReservation {
  jobId: string;
  fence: number;
  deadline: number;
}

type OutboundProgress =
  | { phase: "reserving" }
  | ({ phase: "reserved"; started: boolean } & OutboundReservation)
  | ({ phase: "checking"; eventId: string } & OutboundReservation)
  | ({ phase: "completed"; eventId: string } & OutboundReservation)
  | ({ phase: "closed" } & Partial<OutboundReservation>);

export type OutboundResultRow = OutboundOperation & OutboundProgress;

const kind = "outbound-result";
const stores = [...currentStores, STORES.permissionLog, STORES.ops] as const;

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function validReservation(value: unknown): value is OutboundReservation {
  return (
    record(value) && hex(value["jobId"]) && counter(value["fence"]) && counter(value["deadline"])
  );
}

function valid(value: unknown): value is OutboundResultRow {
  if (!record(value)) return false;
  const {
    body,
    origin,
    owner,
    signer,
    startedAt,
    phase,
    jobId,
    started,
    eventId,
    reviewed,
    replacedJobs,
    replacesJobId,
  } = value;
  if (
    !record(body) ||
    Object.keys(body).length !== 3 ||
    !hex(body["op_id"]) ||
    !hex(body["account_id"]) ||
    !hex(body["client_key"]) ||
    typeof origin !== "string" ||
    !hex(owner) ||
    !hex(signer) ||
    !counter(startedAt) ||
    (replacesJobId !== undefined && !hex(replacesJobId)) ||
    (replacedJobs !== undefined &&
      (!Array.isArray(replacedJobs) || !replacedJobs.every((job) => validReservation(job))))
  )
    return false;
  if (
    reviewed !== undefined &&
    (!record(reviewed) ||
      (reviewed["state"] === "absent"
        ? reviewed["generation"] !== 0
        : !["known", "logged_out"].includes(String(reviewed["state"])) ||
          !counter(reviewed["generation"])))
  )
    return false;
  if (phase === "reserving" || (phase === "closed" && jobId === undefined)) return true;
  if (!validReservation(value)) return false;
  if (phase === "reserved") return typeof started === "boolean";
  return phase === "closed" || ((phase === "checking" || phase === "completed") && hex(eventId));
}

export function activeOutboundDevice(db: DbSource, ref: CurrentDeviceRef): Promise<boolean> {
  return transact(db, stores, "readonly", false, (tx, done) => {
    sameActiveDevice(tx, db, ref, () => {
      done(true);
    });
  });
}

function decode(raw: unknown): OutboundResultRow | undefined {
  const operation = row(raw, isOpRecord, "op");
  if (operation?.kind !== kind) return undefined;
  if (operation.detail === null) throw new TypeError("missing outbound result");
  const data: unknown = JSON.parse(new TextDecoder().decode(operation.detail));
  if (!valid(data) || operation.opId !== data.body.op_id)
    throw new TypeError("invalid outbound result");
  return data;
}

function scopeMatches(result: OutboundResultRow, ref: CurrentDeviceRef, signer: string): boolean {
  return (
    result.origin === ref.origin &&
    result.body.account_id === ref.account &&
    result.signer === signer
  );
}

function encode(result: OutboundResultRow): OpRecord {
  return {
    opId: result.body.op_id,
    kind,
    detail: new TextEncoder().encode(JSON.stringify(result)),
    createdAt: result.startedAt,
  };
}

export function outboundResults(
  db: DbSource,
  ref: CurrentDeviceRef,
  signer: string,
): Promise<OutboundResultRow[] | undefined> {
  return transact<OutboundResultRow[] | undefined>(
    db,
    stores,
    "readonly",
    undefined,
    (tx, done) => {
      sameActiveDevice(tx, db, ref, () => {
        onSuccess(tx.objectStore(STORES.ops).getAll(), (values) => {
          const results = [];
          for (const value of values as unknown[]) {
            const result = decode(value);
            if (result !== undefined && scopeMatches(result, ref, signer)) results.push(result);
          }
          done(results.toSorted((a, b) => b.startedAt - a.startedAt));
        });
      });
    },
  );
}

function mayAdvance(before: OutboundResultRow, after: OutboundResultRow): boolean {
  if (before.phase === "reserving") return after.phase === "reserved" || after.phase === "closed";
  if (
    before.phase === "completed" ||
    before.phase === "closed" ||
    after.phase === "reserving" ||
    before.jobId !== after.jobId ||
    before.fence !== after.fence ||
    before.deadline !== after.deadline
  )
    return false;
  if (after.phase === "closed") return true;
  if (before.phase === "checking")
    return after.phase === "completed" && after.eventId === before.eventId;
  return before.started ? after.phase === "checking" : after.phase === "reserved" && after.started;
}

/** Compare the exact saved operation and the active device in a single transaction. */
export function saveOutboundResult(
  db: DbSource,
  ref: CurrentDeviceRef,
  expected: OutboundResultRow | undefined,
  next: OutboundResultRow,
): Promise<boolean> {
  if (
    !valid(next) ||
    !scopeMatches(next, ref, next.signer) ||
    (expected === undefined
      ? next.phase !== "reserving" || next.owner !== ref.key
      : !scopeMatches(expected, ref, next.signer) ||
        expected.body.op_id !== next.body.op_id ||
        expected.body.client_key !== next.body.client_key ||
        expected.owner !== next.owner ||
        expected.startedAt !== next.startedAt ||
        expected.replacesJobId !== next.replacesJobId ||
        JSON.stringify(expected.replacedJobs) !== JSON.stringify(next.replacedJobs) ||
        JSON.stringify(expected.reviewed) !== JSON.stringify(next.reviewed) ||
        !mayAdvance(expected, next))
  )
    throw new TypeError("invalid outbound transition");
  return write(db, kind, false, (tx, done) => {
    sameActiveDevice(tx, db, ref, () => {
      const store = tx.objectStore(STORES.ops);
      onSuccess<unknown>(store.get(next.body.op_id), (raw) => {
        const saved = decode(raw);
        if (
          expected === undefined
            ? raw !== undefined
            : saved === undefined || JSON.stringify(saved) !== JSON.stringify(expected)
        )
          return;
        const operation = encode(next);
        store.put(operation, operation.opId);
        done(true);
      });
    });
  });
}

/** Collect settled attempts using the same scope and snapshot checks as updates. */
export function deleteSettledOutboundResults(
  db: DbSource,
  ref: CurrentDeviceRef,
  signer: string,
  expected: readonly OutboundResultRow[],
): Promise<void> {
  const settled = expected.filter(
    (result) =>
      (result.phase === "completed" || result.phase === "closed") &&
      scopeMatches(result, ref, signer),
  );
  if (settled.length === 0) return Promise.resolve();
  return write(db, kind, undefined, (tx) => {
    sameActiveDevice(tx, db, ref, () => {
      const store = tx.objectStore(STORES.ops);
      for (const result of settled) compareDeleteOp(store, encode(result));
    });
  });
}
