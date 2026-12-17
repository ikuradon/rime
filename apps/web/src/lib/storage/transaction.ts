import type { Connection } from "./connection.ts";
import { connectionState } from "./connection-state.ts";
import type { StoreName } from "./schema.ts";
import { labelled } from "./transaction-census.ts";
import { backingConnection, type Writer } from "./writer-source.ts";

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
 * `label` is the caller's name for the operation (a code name). It changes nothing here: the transaction census
 * (`transaction-census.ts`) reads it while the transaction is started, to name the transaction in its diagnostics.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Transaction, cancellation and completion must share one lifetime.
export async function runTransaction<T>(
  source: Connection | Writer,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
  label?: string,
): Promise<T> {
  const db = await open(source, signal);
  signal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = labelled(label, () =>
        mode === "readwrite"
          ? db.transaction([...stores], mode, { durability: "strict" })
          : db.transaction([...stores], mode),
      );
    } catch (error) {
      reject(asError(error, "could not start a transaction"));
      return;
    }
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
      fail(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    tx.addEventListener("complete", () => {
      signal?.removeEventListener("abort", abort);
      resolve(result);
    });
    tx.addEventListener("abort", () => {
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
