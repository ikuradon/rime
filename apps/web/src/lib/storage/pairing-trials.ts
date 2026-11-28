// oxlint-disable eslint/max-lines -- trials, budget, sid history and start records share one transaction discipline
import {
  GateClosedError,
  guardedCommit,
  guardedTransact,
  type GuardedTx,
  type Writer,
} from "./gateway.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import {
  budgetKey,
  isBudget,
  isSids,
  isStart,
  isTrial,
  PairingStartError,
  planSas,
  sidsKey,
  startKey,
  trialKey,
  type BeginInput,
  type PairingRole,
  type StartRecord,
  type TrialRecord,
} from "./pairing-rows.ts";
import { STORES } from "./schema.ts";

export {
  isSid,
  PairingStartError,
  SAS_START_LIMIT,
  SAS_START_WINDOW_MS,
  type BeginInput,
  type PairingRole,
  type PairingStartCode,
  type StartRecord,
  type TrialMode,
  type TrialRecord,
} from "./pairing-rows.ts";

/**
 * Pairing trials of one browser profile and origin (architecture 4.5.2). Every row lives in the
 * `meta` store (see `pairing-rows.ts`), so no schema step is needed. Every write here goes
 * through a `Writer` of the gateway, which checks the owner (and, for a generation writer, the
 * open generation) in the same transaction.
 *
 * `beginTrial` is the one transaction that advances the generation and, for SAS, spends a slot
 * and records the sid. A spent slot is never returned on failure, cancel, expiry or success.
 */

interface BeginRows {
  trial?: unknown;
  budget?: unknown;
  sids?: unknown;
}

/** Reads the rows `beginTrial` decides from (the trial row; for SAS also the budget and sids). */
function readBeginRows(w: GuardedTx, input: BeginInput, ready: (rows: BeginRows) => void): void {
  const { origin, role } = input;
  const sas = input.mode === "sas";
  const rows: BeginRows = {};
  let pending = sas ? 3 : 1;
  const arrived = (): void => {
    pending -= 1;
    if (pending === 0) ready(rows);
  };
  const meta = w.read(STORES.meta);
  onSuccess(meta.get(trialKey(origin, role)), (value) => {
    rows.trial = value;
    arrived();
  });
  if (!sas) return;
  onSuccess(meta.get(budgetKey(origin, role)), (value) => {
    rows.budget = value;
    arrived();
  });
  onSuccess(meta.get(sidsKey(origin)), (value) => {
    rows.sids = value;
    arrived();
  });
}

/** The next generation, and for SAS the spent slot and the recorded sid, or a refusal. */
function planBegin(input: BeginInput, rows: BeginRows) {
  const last = rows.trial === undefined ? undefined : checkTrial(rows.trial);
  const sas = input.mode === "sas";
  const plan = sas
    ? planSas(
        input,
        rows.budget === undefined ? undefined : checkBudget(rows.budget),
        rows.sids === undefined ? undefined : checkSids(rows.sids),
      )
    : undefined;
  const next: TrialRecord = {
    generation: (last?.generation ?? 0) + 1,
    role: input.role,
    mode: input.mode,
    deviceKey: input.deviceKey,
    startedAt: input.now,
    sid: sas ? (input.sid ?? null) : null,
    open: true,
    closedReason: null,
  };
  return { next, plan };
}

/**
 * Advances the generation in one transaction and, for SAS, consumes one start and records the
 * sid first. Call it before generating any secret, committing, or talking to the relay. `owner`
 * must be the lease holder's writer: another tab's (or an ended owner's) call is refused inside
 * the same transaction.
 */
export async function beginTrial(owner: Writer, input: BeginInput): Promise<TrialRecord> {
  const { origin, role } = input;
  try {
    const record = await guardedTransact<TrialRecord | undefined>(
      owner,
      [STORES.meta],
      undefined,
      (w, done, fail) => {
        readBeginRows(w, input, (rows) => {
          try {
            const { next, plan } = planBegin(input, rows);
            if (plan) {
              w.write(STORES.meta, plan.budget, budgetKey(origin, role));
              w.write(STORES.meta, plan.sids, sidsKey(origin));
            }
            w.write(STORES.meta, next, trialKey(origin, role));
            done(next);
          } catch (error) {
            fail(error);
          }
        });
      },
    );
    if (record === undefined) throw new PairingStartError("storage_failed");
    return record;
  } catch (error) {
    // A refusal of the gateway (this tab no longer owns the pairing right) is reported as it is.
    if (error instanceof PairingStartError || error instanceof GateClosedError) throw error;
    throw new PairingStartError("storage_failed");
  }
}

function checkTrial(value: unknown): TrialRecord {
  if (!isTrial(value)) throw new PairingStartError("storage_failed");
  return value;
}
function checkBudget(value: unknown): { starts: number[]; highWater: number } {
  if (!isBudget(value)) throw new PairingStartError("storage_failed");
  return value;
}
function checkSids(value: unknown): string[] {
  if (!isSids(value)) throw new PairingStartError("storage_failed");
  return value;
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

/**
 * Closes the generation if it is still the current one. A newer generation is left alone. The
 * writer must be the lease holder's; a closed lease changes nothing.
 */
export function closeTrial(
  owner: Writer,
  origin: string,
  role: PairingRole,
  generation: number,
  reason: string,
): Promise<void> {
  return guardedCommit(owner, [STORES.meta], (w, fail) => {
    onSuccess(w.read(STORES.meta).get(trialKey(origin, role)), (value) => {
      if (!isTrial(value)) {
        if (value !== undefined) fail(new Error("invalid pairing trial"));
        return;
      }
      if (value.generation === generation && value.open) {
        w.write(
          STORES.meta,
          { ...value, open: false, closedReason: reason },
          trialKey(origin, role),
        );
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
  return transact<{ starts: number[]; highWater: number } | undefined>(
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
 * Writes before the first start POST is sent. An existing record is kept as it is. The writer
 * is the lease holder's (a generation writer while the generation is open).
 */
export function saveStartRecord(writer: Writer, record: StartRecord): Promise<void> {
  return guardedCommit(writer, [STORES.meta], (w, fail) => {
    const key = startKey(record.origin, record.k2, record.generation, record.purpose);
    onSuccess(w.read(STORES.meta).get(key), (value) => {
      if (value === undefined) w.write(STORES.meta, record, key);
      else if (!isStart(value)) fail(new Error("invalid start record"));
    });
  });
}

/**
 * Read-modify-write one record; a missing record is an error. A start that was sent before its
 * generation closed may still learn its ticket after: the owner writer allows that while the
 * lease is held, and only for the record of its own generation (named by the key).
 */
export function updateStartRecord(
  writer: Writer,
  origin: string,
  k2: string,
  generation: number,
  purpose: "user" | "signer",
  update: (record: StartRecord) => StartRecord,
): Promise<void> {
  return guardedCommit(writer, [STORES.meta], (w, fail) => {
    const key = startKey(origin, k2, generation, purpose);
    onSuccess(w.read(STORES.meta).get(key), (value) => {
      if (!isStart(value)) {
        fail(new Error("missing start record"));
        return;
      }
      w.write(STORES.meta, update(value), key);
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
      tx.objectStore(STORES.meta).getAll(IDBKeyRange.bound(prefix, `${prefix}\uFFFF`)),
      (values) => {
        if (values.every((value: unknown) => isStart(value))) {
          done(values.filter((value: unknown): value is StartRecord => isStart(value)));
        } else fail(new Error("invalid start record"));
      },
    );
  });
}
