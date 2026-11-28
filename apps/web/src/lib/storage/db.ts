import { STORES, type StoreName } from "./schema.ts";

import type { Connection } from "./connection.ts";
import { connectionState } from "./connection-state.ts";

export type DbSource = Connection;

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
// oxlint-disable-next-line eslint/max-lines-per-function -- Transaction, cancellation and completion must share one lifetime.
async function runTransaction<T>(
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
  const { open: acquire } = connectionState(source);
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

/** Read-only transactions are private to storage. */
export function transact<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: "readonly",
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (mode !== "readonly") throw new TypeError("read-only storage mode required");
  return runTransaction(source, stores, mode, initial, body, signal);
}

const revocationStores = [STORES.meta, STORES.deviceAccounts, STORES.shares] as const;
const storesByOperation = {
  "device-key": [STORES.deviceKeys, STORES.meta],
  "device-account": [STORES.deviceKeys, STORES.deviceAccounts],
  enrollment: [STORES.enrollments],
  "known-share": [STORES.knownShares],
  operation: [STORES.ops],
  pairing: [STORES.meta],
  "recovery-state": [STORES.meta],
  share: [STORES.shares],
  quarantine: [STORES.shares, STORES.quarantine],
  revocation: revocationStores,
  "worker-revocation": [...revocationStores, STORES.permissionLog, STORES.approvalMailbox],
  "permission-log": [STORES.permissionLog],
  approval: [STORES.approvalMailbox],
  "approval-with-revocation-check": [STORES.approvalMailbox, STORES.permissionLog],
  diagnostics: [STORES.workerDiagnostics],
} as const satisfies Record<string, readonly StoreName[]>;

type WriteOperation = keyof typeof storesByOperation;

/** The operation determines the write transaction's scope. */
export function write<T>(
  source: DbSource,
  operation: WriteOperation,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!Object.hasOwn(storesByOperation, operation))
    throw new TypeError("unknown storage operation");
  return runTransaction(source, storesByOperation[operation], "readwrite", initial, body, signal);
}

export function commit(
  source: DbSource,
  operation: WriteOperation,
  body: (tx: IDBTransaction, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<void> {
  return write(
    source,
    operation,
    undefined,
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
