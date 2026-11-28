import type { FreeStoreName, StoreName } from "./schema.ts";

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
export function transact<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: "readonly",
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T>;
/** A readwrite transaction is only for the stores of `FreeStoreName`; the others use the gateway. */
export function transact<T>(
  source: DbSource,
  stores: readonly FreeStoreName[],
  mode: "readwrite",
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T>;
export function transact<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  return run(source, stores, mode, initial, body, signal);
}

/**
 * A readwrite transaction on any store. Only `gateway.ts` may use it (an ESLint rule enforces
 * that): it is what lets the gateway check the owner and the generation in the same transaction.
 */
export function transactGuarded<T>(
  source: DbSource,
  stores: readonly StoreName[],
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  return run(source, stores, "readwrite", initial, body, signal);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Transaction, cancellation and completion must share one lifetime.
async function run<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  const db = await open(source, signal);
  signal?.throwIfAborted();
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

async function open(source: DbSource, signal?: AbortSignal): Promise<IDBDatabase> {
  if (signal === undefined) return source.db();
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = (): void => {
    cancelled.reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([source.db(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** `transact` for a body that returns nothing: resolves after the commit. */
export async function commit(
  source: DbSource,
  stores: readonly FreeStoreName[],
  body: (tx: IDBTransaction, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<void> {
  await transact<null>(
    source,
    stores,
    "readwrite",
    null,
    (tx, _done, fail) => {
      body(tx, fail);
    },
    signal,
  );
}

/** Attaches a success callback; a failed request aborts the transaction. */
export function onSuccess<T>(request: IDBRequest<T>, callback: (value: T) => void): void {
  request.addEventListener("success", () => {
    callback(request.result);
  });
}
