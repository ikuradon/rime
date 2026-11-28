// oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/max-classes-per-file -- trials, budget, sid history and start records share one transaction discipline
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { STORES } from "./schema.ts";

/**
 * Pairing trials of one browser profile and origin (architecture 4.5.2). Every row lives in the
 * `meta` store, so no schema step is needed:
 *
 * - `pairing-trial:{origin}:{role}`: the latest trial's generation and mode. Never deleted, so a
 *   generation is never reused.
 * - `sas-budget:{origin}:{role}`: the start times of the last 24 hours and a clock high-water mark.
 * - `sas-sids:{origin}`: every sid this profile has used for a SAS start (D1 and D2 together).
 *
 * `beginTrial` is the one transaction that advances the generation and, for SAS, spends a slot
 * and records the sid. A spent slot is never returned on failure, cancel, expiry or success.
 */

export type PairingRole = "d1" | "d2";
export type TrialMode = "qr" | "sas";

/** Three SAS starts per role in any 24 hours. */
export const SAS_START_LIMIT = 3;
export const SAS_START_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A fail-closed bound on the used-sid list (about three years at the maximum rate). */
const SID_HISTORY_LIMIT = 4096;

export type PairingStartCode =
  | "budget_exhausted"
  | "clock_rewound"
  | "sid_reused"
  | "history_full"
  | "storage_failed";

export class PairingStartError extends Error {
  constructor(
    readonly code: PairingStartCode,
    /** For `budget_exhausted`: when the oldest slot comes back (ms). */
    readonly retryAt?: number,
  ) {
    super(code);
    this.name = "PairingStartError";
  }
}

/** Names one generation. A write that carries a gate commits only while that generation is open. */
export interface TrialGate {
  origin: string;
  role: PairingRole;
  generation: number;
}

/** The generation named by a gate is no longer the open one. Nothing was written. */
export class GateClosedError extends Error {
  constructor() {
    super("pairing_gate_closed");
    this.name = "GateClosedError";
  }
}

export interface TrialRecord {
  generation: number;
  role: PairingRole;
  mode: TrialMode;
  deviceKey: string;
  startedAt: number;
  sid: string | null;
  open: boolean;
  closedReason: string | null;
}

interface Budget {
  starts: number[];
  highWater: number;
}

const HEX_64 = /^[0-9a-f]{64}$/u;
const SID = /^[0-9a-f]{32}$/u;

export function isSid(value: string): boolean {
  return SID.test(value) && value !== "0".repeat(32);
}

function trialKey(origin: string, role: PairingRole): string {
  return `pairing-trial:${origin}:${role}`;
}
function budgetKey(origin: string, role: PairingRole): string {
  return `sas-budget:${origin}:${role}`;
}
function sidsKey(origin: string): string {
  return `sas-sids:${origin}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTrial(value: unknown): value is TrialRecord {
  return (
    isObject(value) &&
    Number.isSafeInteger(value["generation"]) &&
    (value["role"] === "d1" || value["role"] === "d2") &&
    (value["mode"] === "qr" || value["mode"] === "sas") &&
    typeof value["deviceKey"] === "string" &&
    HEX_64.test(value["deviceKey"]) &&
    typeof value["startedAt"] === "number" &&
    (value["sid"] === null || (typeof value["sid"] === "string" && SID.test(value["sid"]))) &&
    typeof value["open"] === "boolean" &&
    (value["closedReason"] === null || typeof value["closedReason"] === "string")
  );
}

function isBudget(value: unknown): value is Budget {
  return (
    isObject(value) &&
    Array.isArray(value["starts"]) &&
    value["starts"].every((start) => typeof start === "number" && Number.isFinite(start)) &&
    typeof value["highWater"] === "number" &&
    Number.isFinite(value["highWater"])
  );
}

function isSids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((sid) => typeof sid === "string" && SID.test(sid));
}

export interface BeginInput {
  origin: string;
  role: PairingRole;
  mode: TrialMode;
  deviceKey: string;
  now: number;
  /** Required for SAS, absent for QR. */
  sid?: string;
}

function planSas(
  input: BeginInput,
  budget: Budget | undefined,
  sids: string[] | undefined,
): { budget: Budget; sids: string[] } {
  const { sid, now } = input;
  if (sid === undefined || !isSid(sid)) throw new PairingStartError("storage_failed");
  const previous = budget ?? { starts: [], highWater: 0 };
  const newest = Math.max(previous.highWater, ...previous.starts);
  // A clock that went backwards past anything already recorded stops SAS starts.
  if (!Number.isFinite(now) || now < newest) throw new PairingStartError("clock_rewound");
  const live = previous.starts.filter((start) => now - start < SAS_START_WINDOW_MS);
  if (live.length >= SAS_START_LIMIT) {
    throw new PairingStartError("budget_exhausted", Math.min(...live) + SAS_START_WINDOW_MS);
  }
  const used = sids ?? [];
  if (used.includes(sid)) throw new PairingStartError("sid_reused");
  if (used.length >= SID_HISTORY_LIMIT) throw new PairingStartError("history_full");
  return { budget: { starts: [...live, now], highWater: now }, sids: [...used, sid] };
}

/**
 * Advances the generation in one transaction and, for SAS, consumes one start and records the
 * sid first. Call it before generating any secret, committing, or talking to the relay.
 */
export async function beginTrial(source: DbSource, input: BeginInput): Promise<TrialRecord> {
  const { origin, role } = input;
  try {
    return await transact<TrialRecord | undefined>(
      source,
      [STORES.meta],
      "readwrite",
      undefined,
      (tx, done, fail) => {
        const meta = tx.objectStore(STORES.meta);
        const sas = input.mode === "sas";
        const rows: { trial?: unknown; budget?: unknown; sids?: unknown } = {};
        let pending = sas ? 3 : 1;
        const arrived = (): void => {
          pending -= 1;
          if (pending > 0) return;
          try {
            const last = rows.trial === undefined ? undefined : checkTrial(rows.trial);
            const plan = sas
              ? planSas(
                  input,
                  rows.budget === undefined ? undefined : checkBudget(rows.budget),
                  rows.sids === undefined ? undefined : checkSids(rows.sids),
                )
              : undefined;
            const record: TrialRecord = {
              generation: (last?.generation ?? 0) + 1,
              role,
              mode: input.mode,
              deviceKey: input.deviceKey,
              startedAt: input.now,
              sid: sas ? (input.sid ?? null) : null,
              open: true,
              closedReason: null,
            };
            if (plan) {
              meta.put(plan.budget, budgetKey(origin, role));
              meta.put(plan.sids, sidsKey(origin));
            }
            meta.put(record, trialKey(origin, role));
            done(record);
          } catch (error) {
            fail(error);
          }
        };
        onSuccess(meta.get(trialKey(origin, role)), (value) => {
          rows.trial = value;
          arrived();
        });
        if (sas) {
          onSuccess(meta.get(budgetKey(origin, role)), (value) => {
            rows.budget = value;
            arrived();
          });
          onSuccess(meta.get(sidsKey(origin)), (value) => {
            rows.sids = value;
            arrived();
          });
        }
      },
    ).then((record) => {
      if (record === undefined) throw new PairingStartError("storage_failed");
      return record;
    });
  } catch (error) {
    if (error instanceof PairingStartError) throw error;
    throw new PairingStartError("storage_failed");
  }
}

function checkTrial(value: unknown): TrialRecord {
  if (!isTrial(value)) throw new PairingStartError("storage_failed");
  return value;
}
function checkBudget(value: unknown): Budget {
  if (!isBudget(value)) throw new PairingStartError("storage_failed");
  return value;
}
function checkSids(value: unknown): string[] {
  if (!isSids(value)) throw new PairingStartError("storage_failed");
  return value;
}

/**
 * Inside a readwrite transaction that includes the `meta` store: reads the trial row and calls
 * `proceed` only if the gate's generation is still the open one. The check and the writes that
 * follow share one transaction, so a close cannot come between them.
 */
export function withGate(
  tx: IDBTransaction,
  gate: TrialGate | undefined,
  fail: (error: unknown) => void,
  proceed: () => void,
): void {
  if (gate === undefined) {
    proceed();
    return;
  }
  onSuccess(tx.objectStore(STORES.meta).get(trialKey(gate.origin, gate.role)), (value) => {
    if (isTrial(value) && value.open && value.generation === gate.generation) proceed();
    else fail(new GateClosedError());
  });
}

export function loadTrial(
  source: DbSource,
  origin: string,
  role: PairingRole,
): Promise<TrialRecord | undefined> {
  return transact<TrialRecord | undefined>(
    source,
    [STORES.meta],
    "readonly",
    undefined,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.meta).get(trialKey(origin, role)), (value) => {
        if (isTrial(value)) done(value);
        else if (value !== undefined) fail(new Error("invalid pairing trial"));
      });
    },
  );
}

/** Closes the generation if it is still the current one. A newer generation is left alone. */
export function closeTrial(
  source: DbSource,
  origin: string,
  role: PairingRole,
  generation: number,
  reason: string,
): Promise<void> {
  return commit(source, [STORES.meta], (tx, fail) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess(meta.get(trialKey(origin, role)), (value) => {
      if (!isTrial(value)) {
        if (value !== undefined) fail(new Error("invalid pairing trial"));
        return;
      }
      if (value.generation === generation && value.open) {
        meta.put({ ...value, open: false, closedReason: reason }, trialKey(origin, role));
      }
    });
  });
}

/** Read-only view for tests and status lines: slots still counted in the last 24 hours. */
export function loadSasBudget(
  source: DbSource,
  origin: string,
  role: PairingRole,
): Promise<{ starts: number[]; highWater: number } | undefined> {
  return transact<Budget | undefined>(
    source,
    [STORES.meta],
    "readonly",
    undefined,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.meta).get(budgetKey(origin, role)), (value) => {
        if (isBudget(value)) done(value);
        else if (value !== undefined) fail(new Error("invalid sas budget"));
      });
    },
  );
}

export function loadUsedSids(source: DbSource, origin: string): Promise<string[]> {
  return transact<string[]>(source, [STORES.meta], "readonly", [], (tx, done, fail) => {
    onSuccess(tx.objectStore(STORES.meta).get(sidsKey(origin)), (value) => {
      if (value === undefined) done([]);
      else if (isSids(value)) done(value);
      else fail(new Error("invalid sas sid history"));
    });
  });
}

// ---- D1's start records (architecture 4.5.3) ----

/**
 * What D1 must keep, outside any handle, to clean up an enrollment whose start request may or may
 * not have reached the server. Contains no secret.
 */
export interface StartRecord {
  origin: string;
  k1: string;
  k2: string;
  accountId: string;
  generation: number;
  purpose: "user" | "signer";
  /** The op id of the start POST. */
  startOp: string;
  /** The largest HTTP signature `ts` (seconds) that may have been sent for this start. */
  lastTs: number;
  enrollmentId: string | null;
  expiresAt: number | null;
  /** From the accepted contribution. */
  pairId: string | null;
  /** True once the enrollment is known closed (cancelled, expired) or has completed. */
  resolved: boolean;
}

function startKey(origin: string, k2: string, generation: number, purpose: string): string {
  return `pairing-start:${origin}:${k2}:${String(generation).padStart(12, "0")}:${purpose}`;
}

function isStart(value: unknown): value is StartRecord {
  return (
    isObject(value) &&
    typeof value["origin"] === "string" &&
    typeof value["k1"] === "string" &&
    typeof value["k2"] === "string" &&
    typeof value["accountId"] === "string" &&
    Number.isSafeInteger(value["generation"]) &&
    (value["purpose"] === "user" || value["purpose"] === "signer") &&
    typeof value["startOp"] === "string" &&
    typeof value["lastTs"] === "number" &&
    (value["enrollmentId"] === null || typeof value["enrollmentId"] === "string") &&
    (value["expiresAt"] === null || typeof value["expiresAt"] === "number") &&
    (value["pairId"] === null || typeof value["pairId"] === "string") &&
    typeof value["resolved"] === "boolean"
  );
}

/** Writes before the first start POST is sent. An existing record is kept as it is. */
export function saveStartRecord(
  source: DbSource,
  record: StartRecord,
  gate?: TrialGate,
): Promise<void> {
  return commit(source, [STORES.meta], (tx, fail) => {
    const meta = tx.objectStore(STORES.meta);
    const key = startKey(record.origin, record.k2, record.generation, record.purpose);
    withGate(tx, gate, fail, () => {
      onSuccess(meta.get(key), (value) => {
        if (value === undefined) meta.put(record, key);
        else if (!isStart(value)) fail(new Error("invalid start record"));
      });
    });
  });
}

/** Read-modify-write one record; a missing record is an error. */
export function updateStartRecord(
  source: DbSource,
  origin: string,
  k2: string,
  generation: number,
  purpose: "user" | "signer",
  update: (record: StartRecord) => StartRecord,
): Promise<void> {
  return commit(source, [STORES.meta], (tx, fail) => {
    const meta = tx.objectStore(STORES.meta);
    const key = startKey(origin, k2, generation, purpose);
    onSuccess(meta.get(key), (value) => {
      if (!isStart(value)) {
        fail(new Error("missing start record"));
        return;
      }
      meta.put(update(value), key);
    });
  });
}

export function listStartRecords(
  source: DbSource,
  origin: string,
  k2: string,
): Promise<StartRecord[]> {
  const prefix = `pairing-start:${origin}:${k2}:`;
  return transact<StartRecord[]>(source, [STORES.meta], "readonly", [], (tx, done, fail) => {
    onSuccess(
      tx.objectStore(STORES.meta).getAll(IDBKeyRange.bound(prefix, `${prefix}￿`)),
      (values) => {
        if (values.every((value: unknown) => isStart(value))) {
          done(values.filter((value: unknown): value is StartRecord => isStart(value)));
        } else fail(new Error("invalid start record"));
      },
    );
  });
}
