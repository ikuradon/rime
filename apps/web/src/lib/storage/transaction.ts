import type { Connection } from "./connection.ts";
import { connectionState } from "./connection-state.ts";
import type { StoreName } from "./schema.ts";
import {
  isTimeout,
  settleOp,
  StorageStalledError,
  trackTransaction,
  type StallOp,
} from "./stall.ts";
import { backingConnection, writerState, type Writer } from "./writer-source.ts";

type Body<T> = (
  tx: IDBTransaction,
  done: (value: T) => void,
  fail: (error: unknown) => void,
) => void;

function asError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(fallback);
}

/**
 * Runs `body` inside one transaction and resolves when the transaction has
 * **committed** (`complete`), with the last value `body` passed to `done`
 * (`initial` if it never did).
 *
 * `body` must be synchronous and may only chain IndexedDB requests through
 * their callbacks: awaiting anything else would let the transaction
 * auto-commit between a read and the write that depends on it. `fail` aborts
 * the transaction (nothing is written) and rejects with the given error.
 * A quota error at commit surfaces as the transaction's own
 * `QuotaExceededError` rejection. Readwrite transactions ask for strict
 * durability.
 *
 * B1: by default the promise settles only on the transaction's own events, so a signal only asks for
 * `tx.abort()`. With a signal marked by `interactiveSignal` (and a source that is not a Writer), the promise
 * also settles when the signal aborts: on a timeout it rejects at once with `StorageStalledError` and the
 * cached connection is dropped. A readwrite settled this way may still commit later.
 */
// oxlint-disable-next-line eslint/max-lines-per-function, eslint/max-statements -- Transaction, cancellation and completion must share one lifetime.
export async function runTransaction<T>(
  source: Connection | Writer,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  // Writer-owned work keeps its ordering and revision checks: it never settles before its transaction.
  const op = writerState(source) === undefined ? settleOp(signal) : undefined;
  let db: IDBDatabase;
  try {
    db = await open(source, signal);
    signal?.throwIfAborted();
  } catch (error) {
    throw op === undefined ? error : stalled(source, op, mode, error);
  }
  // oxlint-disable-next-line eslint/max-lines-per-function -- One executor owns the listeners of the transaction.
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx =
        mode === "readwrite"
          ? db.transaction([...stores], mode, { durability: "strict" })
          : db.transaction([...stores], mode);
    } catch (error) {
      reject(asError(error, "could not start a transaction"));
      return;
    }
    const tracked = trackTransaction(stores, mode, op);
    let result = initial;
    let failure: Error | undefined;
    const fail = (error: unknown): void => {
      failure ??= asError(error, "storage failure");
      try {
        tx.abort();
      } catch {
        // already finished
      }
    };
    const abort = (): void => {
      tracked.aborting();
      fail(signal?.reason);
      // The engine may never fire `abort` (B1): settle now. A late `complete` or `abort` changes nothing.
      if (op !== undefined) reject(stalled(source, op, mode, signal?.reason));
    };
    signal?.addEventListener("abort", abort, { once: true });
    tx.addEventListener("complete", () => {
      tracked.settled("complete");
      signal?.removeEventListener("abort", abort);
      resolve(result);
    });
    tx.addEventListener("abort", () => {
      tracked.settled("abort");
      signal?.removeEventListener("abort", abort);
      reject(failure ?? tx.error ?? new DOMException("aborted", "AbortError"));
    });
    try {
      body(
        tx,
        (value) => {
          result = value;
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}

/** A timeout of a marked call becomes `StorageStalledError` and drops the cached connection. */
function stalled(
  source: Connection | Writer,
  op: StallOp,
  mode: IDBTransactionMode,
  reason: unknown,
): Error {
  if (!isTimeout(reason)) return asError(reason, "storage call aborted");
  connectionState(backingConnection(source)).forget();
  return new StorageStalledError(op, mode, { cause: reason });
}

async function open(source: Connection | Writer, signal?: AbortSignal): Promise<IDBDatabase> {
  const { open: acquire } = connectionState(backingConnection(source));
  if (signal === undefined) return acquire();
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = (): void => {
    cancelled.reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([acquire(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
