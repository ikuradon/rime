import { isRecord } from "../api/error.ts";
import { onSuccess, transact, write } from "./db.ts";
import type { Connection } from "./connection.ts";
import { STORES } from "./schema.ts";
import { isStorageStalled } from "./stall.ts";

/**
 * Failed ring writes (B1 diagnostics). The count is in rows: one ring write carries a batch of rows
 * (`diagnostic-ring.ts`), and a failed write adds each of them.
 *
 * - `write-failures` keeps the bare count that every version reads and increments (an older page or SW sharing the
 *   database during an update still adds to it and never resets it).
 * - `write-failure-details` keeps the first and last time and the last event and error name. Older versions do not
 *   write it, so after an update it can lag behind the count.
 * - A ring write that hit the page's 2 s timeout has an unknown outcome: it is `unconfirmed`, not failed. It becomes a
 *   failure only if it settles as one later; if it commits it is dropped. The same holds for the failure count's own
 *   write: a count write that timed out stays `unconfirmed` (never `unpersisted`) until it settles, so one event is
 *   counted once, also while its completion is held or lost.
 */
export interface DiagnosticFailureSummary {
  count: number;
  firstAt?: number;
  lastAt?: number;
  /** The event whose row could not be written (an allowlisted code constant). */
  event?: string;
  /** The error's name (an allowlisted DOMException or storage name), or `other`. */
  error?: string;
}

export interface DiagnosticFailureDetails {
  /** `undefined` when the stored count could not be read. */
  persisted: DiagnosticFailureSummary | undefined;
  /** Confirmed failures whose count could not be stored either (this realm only, lost on restart). */
  unpersisted: DiagnosticFailureSummary;
  /**
   * Writes that timed out and have not settled yet (this realm only): ring rows of unknown outcome, and confirmed
   * failures whose count write may already be stored. Never added to the failure count.
   */
  unconfirmed: DiagnosticFailureSummary;
}

export type RingWriteResult = "ok" | "failed" | "unconfirmed";

const COUNT_KEY = "write-failures";
const DETAILS_KEY = "write-failure-details";
const errorNames = new Set([
  "StorageStalledError",
  "TimeoutError",
  "AbortError",
  "UnknownError",
  "QuotaExceededError",
  "InvalidStateError",
  "TransactionInactiveError",
  "ConstraintError",
  "DataError",
  "NotFoundError",
  "VersionError",
]);
const eventName = /^[a-z0-9-]{1,48}$/u;

interface Pending {
  state: "unconfirmed" | "unpersisted";
  /** The rows the failed write carried (B1: one ring write carries a batch of rows). */
  rows: number;
  at: number;
  event: string | undefined;
  error: string;
}
/** Per ring write (its identity), so one write is never counted twice. */
const memory = new Map<string, Pending>();

/** How a storage call is bounded: the page settles on its timeout (`settleOnStall`), the SW does not. */
export type Bounded = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
const plain: Bounded = (work) => work(AbortSignal.timeout(2000));

export async function readDiagnosticFailures(db: Connection): Promise<number> {
  const { persisted, unpersisted } = await readDiagnosticFailureDetails(db, plain);
  return (persisted?.count ?? 0) + unpersisted.count;
}

export async function readDiagnosticFailureDetails(
  db: Connection,
  bounded: Bounded,
): Promise<DiagnosticFailureDetails> {
  let persisted: DiagnosticFailureSummary | undefined;
  try {
    persisted = await bounded((signal) =>
      transact<DiagnosticFailureSummary>(
        db,
        [STORES.workerDiagnostics],
        "readonly",
        { count: 0 },
        (tx, done) => {
          const store = tx.objectStore(STORES.workerDiagnostics);
          onSuccess<unknown>(store.get(COUNT_KEY), (count) => {
            onSuccess<unknown>(store.get(DETAILS_KEY), (details) => {
              done({ ...detailsFrom(details), count: countFrom(count) });
            });
          });
        },
        signal,
      ),
    );
  } catch {
    // Unreadable: the caller says so instead of showing 0.
  }
  return { persisted, unpersisted: summary("unpersisted"), unconfirmed: summary("unconfirmed") };
}

/**
 * Run one ring write (`write`, bounded by `bounded`) for the row `key`, and account for its outcome: a failure is
 * counted once; a timeout is held as unconfirmed until the write settles.
 */
export async function trackRingWrite(
  db: Connection,
  key: string,
  event: string,
  bounded: Bounded,
  run: (signal: AbortSignal) => Promise<void>,
  rows = 1,
): Promise<RingWriteResult> {
  let underlying: Promise<void> | undefined;
  try {
    await bounded((signal) => {
      underlying = run(signal);
      return underlying;
    });
    return "ok";
  } catch (error) {
    if (!isStorageStalled(error) || underlying === undefined) {
      await recordFailure(db, key, event, error, bounded, rows);
      return "failed";
    }
    // The row may still land: not a failure yet.
    memory.set(key, pending("unconfirmed", event, error, rows));
    void settleLate(db, key, event, underlying, bounded, rows);
    return "unconfirmed";
  }
}

/**
 * Count a confirmed failure of write `key` once (each of its `rows`), in a separate transaction (the failed write
 * cannot roll it back).
 */
async function recordFailure(
  db: Connection,
  key: string,
  event: string,
  failure: unknown,
  bounded: Bounded,
  rows: number,
): Promise<void> {
  const entry = pending("unpersisted", event, failure, rows);
  let underlying: Promise<void> | undefined;
  try {
    await bounded((signal) => {
      underlying = write(
        db,
        "diagnostics-once",
        undefined,
        (tx) => {
          const store = tx.objectStore(STORES.workerDiagnostics);
          onSuccess<unknown>(store.get(COUNT_KEY), (count) => {
            // A number, as every version reads it.
            store.put(countFrom(count) + entry.rows, COUNT_KEY);
            onSuccess<unknown>(store.get(DETAILS_KEY), (details) => {
              const previous = detailsFrom(details);
              store.put(
                {
                  firstAt: previous.firstAt ?? entry.at,
                  lastAt: entry.at,
                  ...(entry.event !== undefined && { event: entry.event }),
                  error: entry.error,
                },
                DETAILS_KEY,
              );
            });
          });
        },
        signal,
      );
      return underlying;
    });
  } catch (error) {
    if (!isStorageStalled(error) || underlying === undefined) {
      memory.set(key, entry);
      return;
    }
    // t432: the count write timed out and may have committed. It is not a definite unpersisted failure (that would
    // count it twice next to the stored count): it stays unconfirmed until its write settles.
    memory.set(key, { ...entry, state: "unconfirmed" });
    void reconcileCount(key, entry, underlying);
  }
}

/** A timed-out ring write settled: dropped if it committed, counted once if it failed. */
async function settleLate(
  db: Connection,
  key: string,
  event: string,
  underlying: Promise<void>,
  bounded: Bounded,
  rows: number,
): Promise<void> {
  try {
    await underlying;
    memory.delete(key);
  } catch (late) {
    memory.delete(key);
    await recordFailure(db, key, event, late, bounded, rows);
  }
}

/** A timed-out count write settled: committed → the stored count has it; failed → definitely unpersisted. */
async function reconcileCount(
  key: string,
  entry: Pending,
  underlying: Promise<void>,
): Promise<void> {
  try {
    await underlying;
    memory.delete(key);
  } catch {
    memory.set(key, entry);
  }
}

function pending(state: Pending["state"], event: string, error: unknown, rows: number): Pending {
  return {
    state,
    rows,
    at: Date.now(),
    event: eventName.test(event) ? event : undefined,
    error: errorName(error),
  };
}

function summary(state: Pending["state"]): DiagnosticFailureSummary {
  let result: DiagnosticFailureSummary = { count: 0 };
  for (const entry of memory.values()) {
    if (entry.state !== state) continue;
    result = {
      count: result.count + entry.rows,
      firstAt: Math.min(result.firstAt ?? entry.at, entry.at),
      lastAt: Math.max(result.lastAt ?? entry.at, entry.at),
      ...(entry.event !== undefined && { event: entry.event }),
      error: entry.error,
    };
  }
  return result;
}

const reasons: Readonly<Record<string, string>> = {
  StorageStalledError: "時間切れ",
  TimeoutError: "時間切れ",
  AbortError: "中断",
  QuotaExceededError: "容量不足",
  UnknownError: "保存の接続の失敗",
  InvalidStateError: "保存の接続の失敗",
  TransactionInactiveError: "保存の接続の失敗",
  ConstraintError: "データの不一致",
  DataError: "データの不一致",
  NotFoundError: "データの不一致",
  VersionError: "版の不一致",
};

/** The class of a failed write's error name, for the person who reads the diagnostics (t511). */
export function failureReason(error: string | undefined): string {
  return (error === undefined ? undefined : reasons[error]) ?? "その他";
}

function errorName(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : undefined;
  return name !== undefined && errorNames.has(name) ? name : "other";
}

function time(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The stored count: a number (every version), or an object written by an unreleased B1 build (its `count`). */
function countFrom(value: unknown): number {
  if (isRecord(value)) return time(value["count"]) ?? 0;
  return time(value) ?? 0;
}

function detailsFrom(value: unknown): Omit<DiagnosticFailureSummary, "count"> {
  if (!isRecord(value)) return {};
  const { firstAt, lastAt, event, error } = value;
  const first = time(firstAt);
  const last = time(lastAt);
  return {
    ...(first !== undefined && { firstAt: first }),
    ...(last !== undefined && { lastAt: last }),
    ...(typeof event === "string" && eventName.test(event) && { event }),
    ...(typeof error === "string" && (errorNames.has(error) || error === "other") && { error }),
  };
}
