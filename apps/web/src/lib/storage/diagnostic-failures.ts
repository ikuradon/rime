import { isRecord } from "../api/error.ts";
import { onSuccess, transact, write } from "./db.ts";
import type { Connection } from "./connection.ts";
import { STORES } from "./schema.ts";

/**
 * Failed ring writes (B1 diagnostics): how many, the first and last time, and the last event and error name.
 * Older versions stored a bare count under the same key; it reads as a count without times.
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
  /** `undefined` when the stored summary could not be read. */
  persisted: DiagnosticFailureSummary | undefined;
  /** Failures that could not be stored either (this realm only, lost on restart). */
  unpersisted: DiagnosticFailureSummary;
}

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

let unpersisted: DiagnosticFailureSummary = { count: 0 };

/** How a storage call is bounded: the page settles on its timeout (`settleOnStall`), the SW does not. */
export type Bounded = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
const plain: Bounded = (work) => work(AbortSignal.timeout(2000));

export async function readDiagnosticFailures(db: Connection): Promise<number> {
  const { persisted } = await readDiagnosticFailureDetails(db, plain);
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
          onSuccess<unknown>(
            tx.objectStore(STORES.workerDiagnostics).get("write-failures"),
            (value) => {
              done(failureSummary(value));
            },
          );
        },
        signal,
      ),
    );
  } catch {
    // Unreadable: the caller says so instead of showing 0.
  }
  return { persisted, unpersisted: { ...unpersisted } };
}

export async function recordDiagnosticFailure(
  db: Connection,
  failure: { event: string; error: unknown },
  bounded: Bounded,
): Promise<void> {
  const at = Date.now();
  const event = eventName.test(failure.event) ? failure.event : undefined;
  const error = errorName(failure.error);
  try {
    // Attempt a separate transaction so the failed ring write cannot roll back the counter.
    await bounded((signal) =>
      write(
        db,
        "diagnostics",
        undefined,
        (tx) => {
          const store = tx.objectStore(STORES.workerDiagnostics);
          onSuccess<unknown>(store.get("write-failures"), (value) => {
            store.put(add(failureSummary(value), at, event, error), "write-failures");
          });
        },
        signal,
      ),
    );
  } catch {
    unpersisted = add(unpersisted, at, event, error);
  }
}

function add(
  summary: DiagnosticFailureSummary,
  at: number,
  event: string | undefined,
  error: string,
): DiagnosticFailureSummary {
  return {
    count: summary.count + 1,
    firstAt: summary.firstAt ?? at,
    lastAt: at,
    ...(event !== undefined && { event }),
    error,
  };
}

function errorName(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : undefined;
  return name !== undefined && errorNames.has(name) ? name : "other";
}

function time(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function failureSummary(value: unknown): DiagnosticFailureSummary {
  if (typeof value === "number") return { count: time(value) ?? 0 };
  if (!isRecord(value)) return { count: 0 };
  const { count, firstAt, lastAt, event, error } = value;
  const first = time(firstAt);
  const last = time(lastAt);
  return {
    count: time(count) ?? 0,
    ...(first !== undefined && { firstAt: first }),
    ...(last !== undefined && { lastAt: last }),
    ...(typeof event === "string" && eventName.test(event) && { event }),
    ...(typeof error === "string" && (errorNames.has(error) || error === "other") && { error }),
  };
}
