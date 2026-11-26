import type { StoreName } from "./schema.ts";

/** Something that hands out an open database; `Connection` is the real one. */
export interface DbSource {
  db(): Promise<IDBDatabase>;
}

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
 */
export async function transact<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
): Promise<T> {
  const db = await source.db();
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
    tx.addEventListener("complete", () => {
      resolve(result);
    });
    tx.addEventListener("abort", () => {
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

/** `transact` for a body that returns nothing: resolves after the commit. */
export async function commit(
  source: DbSource,
  stores: readonly StoreName[],
  body: (tx: IDBTransaction, fail: (error: unknown) => void) => void,
): Promise<void> {
  await transact<null>(source, stores, "readwrite", null, (tx, _done, fail) => {
    body(tx, fail);
  });
}

/** Attaches a success callback; a failed request aborts the transaction. */
export function onSuccess<T>(request: IDBRequest<T>, callback: (value: T) => void): void {
  request.addEventListener("success", () => {
    callback(request.result);
  });
}
