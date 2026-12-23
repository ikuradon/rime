// oxlint-disable eslint/max-lines -- every write of the storage layer goes through the one table of operations here
import { STORES, type StoreName } from "./schema.ts";

import type { Connection } from "./connection.ts";
import { runTransaction } from "./transaction.ts";

import {
  advanceCurrent,
  incrementRevision,
  OWNER,
  parseOwner,
  readCurrent,
} from "./ownership-rows.ts";
import {
  checkWriter,
  writerState,
  type Current,
  type RegistrationKind,
  type Writer,
  type WriterState,
} from "./writer-source.ts";

export type DbSource = Connection | Writer;

type AdvanceCurrent = (key: string | null) => void;
/** Read-only transactions are private to storage. */
export function transact<T>(
  source: DbSource,
  stores: readonly StoreName[],
  mode: "readonly",
  initial: T,
  body: (tx: IDBTransaction, done: (value: T) => void, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (mode !== "readonly") throw new TypeError("read-only storage mode required");
  const state = writerState(source);
  if (state === undefined) return runTransaction(source, stores, mode, initial, body, signal);
  checkWriter(state);
  const lifetime = signal === undefined ? state.signal : AbortSignal.any([state.signal, signal]);
  return runTransaction(source, stores, mode, initial, body, lifetime).then((result) => {
    checkWriter(state);
    return result;
  });
}

const currentScope = [STORES.meta, STORES.deviceAccounts, STORES.deviceKeys] as const;
const storesByOperation = {
  "device-key": [STORES.deviceKeys, STORES.meta],
  "device-account": [STORES.deviceKeys, STORES.deviceAccounts],
  "registration-claim": [STORES.meta],
  "registration-owner": [STORES.meta],
  "registration-progress": [STORES.meta],
  "registration-cancel": [STORES.meta, STORES.deviceKeys, STORES.deviceAccounts, STORES.ops],
  enrollment: [STORES.enrollments],
  "reshare-finish": [STORES.enrollments, STORES.ops],
  "known-share": [...currentScope, STORES.knownShares, STORES.permissionLog],
  "registration-known-share": [STORES.knownShares],
  operation: [STORES.ops],
  "outbound-result": [...currentScope, STORES.permissionLog, STORES.ops],
  pairing: [STORES.meta],
  "qr-record": [STORES.meta],
  "sas-start": [STORES.meta],
  "qr-pairing": [STORES.meta, STORES.ops, STORES.shares],
  "qr-cleanup": [STORES.meta, STORES.enrollments, STORES.ops, STORES.shares],
  "recovery-state": [STORES.meta],
  share: [STORES.shares],
  quarantine: [STORES.shares, STORES.quarantine],
  revocation: [...currentScope, STORES.shares, STORES.permissionLog, STORES.approvalMailbox],
  "permission-log": [...currentScope, STORES.permissionLog],
  "job-fence": [...currentScope, STORES.permissionLog],
  "recovery-log": [STORES.permissionLog],
  approval: [STORES.approvalMailbox],
  "approval-with-revocation-check": [...currentScope, STORES.approvalMailbox, STORES.permissionLog],
  "notification-settings": [...currentScope, STORES.permissionLog],
  diagnostics: [STORES.workerDiagnostics],
  "diagnostics-once": [STORES.workerDiagnostics],
} as const satisfies Record<string, readonly StoreName[]>;

type WriteOperation = keyof typeof storesByOperation;

/**
 * t544: writes that do not run again after the browser ended their transaction (`runTransaction`). Every other body
 * compares before it writes, or puts the same row again, so a second run also ends right if the first one was stored
 * after all. A claim of the registration takes it from whoever holds it, so a second run could take it from a process
 * that claimed after the first one. A SAS start spends one of a limited number of tries, and a second run could spend
 * another. The count of lost diagnostics rows only adds, and a page that is hiding must start no other write of its
 * rows.
 */
const runsOnce: ReadonlySet<WriteOperation> = new Set([
  "registration-claim",
  "sas-start",
  "diagnostics-once",
]);

const receivers = ["account", "join", "recover"] as const;
const suppliers = ["offer", "recover", "kit-offer"] as const;
const registrationOperations: Partial<Record<WriteOperation, readonly RegistrationKind[]>> = {
  "device-key": receivers,
  "registration-progress": ["account"],
  "registration-cancel": ["account", "join", "recover"],
  "device-account": receivers,
  pairing: receivers,
  "qr-record": ["offer", "join"],
  "sas-start": ["offer", "join"],
  "qr-pairing": ["join"],
  "qr-cleanup": ["offer", "join"],
  share: receivers,
  quarantine: receivers,
  enrollment: suppliers,
  "reshare-finish": ["offer"],
  "recovery-state": ["recover", "kit-offer"],
  "recovery-log": ["recover"],
  operation: [...receivers, ...suppliers, "kit-receive"],
  "registration-known-share": [...receivers, ...suppliers],
};

type OwnedBody<T> = (
  tx: IDBTransaction,
  done: (value: T) => void,
  fail: (error: unknown) => void,
  advance: AdvanceCurrent,
  current?: Current,
) => void;

const lastWrite = new WeakMap<WriterState, Promise<unknown>>();

function checkOwner(
  tx: IDBTransaction,
  state: WriterState,
  visit: (current: Current) => void,
): void {
  const meta = tx.objectStore(STORES.meta);
  onSuccess<unknown>(meta.get(OWNER), (value) => {
    const owner = parseOwner(value);
    if (
      owner?.id !== state.owner ||
      !owner.held ||
      owner.generation !== state.generation ||
      owner.kind !== state.kind ||
      owner.origin !== state.origin ||
      owner.cleanup !== state.cleanup
    )
      throw new Error("registration ownership changed");
    readCurrent(meta, (current) => {
      checkWriter(state);
      if (current.revision !== state.current.revision || current.key !== state.current.key)
        throw new Error("current device changed");
      visit(current);
    });
  });
}

function pendingWrite<T>(state: WriterState, work: () => Promise<T>): Promise<T> {
  checkWriter(state);
  const previous = lastWrite.get(state);
  const promise = Promise.resolve(previous?.catch(() => {})).then(work);
  lastWrite.set(state, promise);
  state.pending.add(promise);
  const settled = (): void => {
    state.pending.delete(promise);
  };
  void promise.then(settled, settled);
  return promise;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Ownership, revision and writes share one transaction.
function writeOwned<T>(
  source: DbSource,
  operation: WriteOperation,
  state: WriterState,
  initial: T,
  body: OwnedBody<T>,
  extra?: AbortSignal,
): Promise<T> {
  const signal = extra === undefined ? state.signal : AbortSignal.any([state.signal, extra]);
  const stores = [...new Set([STORES.meta, ...storesByOperation[operation]])];
  const changesCurrent =
    operation === "device-key" ||
    operation === "device-account" ||
    operation === "pairing" ||
    operation === "qr-pairing" ||
    operation === "registration-cancel";
  return pendingWrite(state, async () => {
    checkWriter(state);
    let next = state.current;
    const result = await runTransaction(
      source,
      stores,
      "readwrite",
      initial,
      (tx, done, fail) => {
        // A repeated run starts from the same state as the first one.
        next = state.current;
        tx.addEventListener(
          "success",
          () => {
            try {
              checkWriter(state);
            } catch (error) {
              fail(error);
            }
          },
          { capture: true },
        );
        checkOwner(tx, state, (current) => {
          body(
            tx,
            done,
            fail,
            (key) => {
              checkWriter(state);
              if (!changesCurrent || next !== state.current)
                throw new TypeError("invalid key revision change");
              advanceCurrent(tx.objectStore(STORES.meta), current);
              next = { key, revision: incrementRevision(current.revision) };
            },
            current,
          );
        });
      },
      signal,
      operation,
      !runsOnce.has(operation),
    );
    state.current = next;
    checkWriter(state);
    return result;
  });
}

export async function checkRegistration(source: Writer): Promise<void> {
  const state = writerState(source);
  if (state === undefined) throw new TypeError("registration Writer required");
  await pendingWrite(state, () =>
    runTransaction(
      source,
      [STORES.meta],
      "readonly",
      undefined,
      (tx) => {
        checkOwner(tx, state, () => {});
      },
      state.signal,
    ),
  );
  checkWriter(state);
}

function disallowCurrentChange(): never {
  throw new TypeError("invalid key revision change");
}

/** The operation determines the scope and whether a live registration is required. */
export function write<T>(
  source: DbSource,
  operation: WriteOperation,
  initial: T,
  body: OwnedBody<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!Object.hasOwn(storesByOperation, operation))
    throw new TypeError("unknown storage operation");
  const required = registrationOperations[operation];
  const state = writerState(source);
  if (required !== undefined && (state === undefined || !required.includes(state.kind))) {
    return Promise.reject(new TypeError("registration Writer required"));
  }
  if (state !== undefined) {
    if (state.cleanup && operation !== "qr-cleanup")
      throw new TypeError("QR cleanup Writer required a cleanup operation");
    if (operation === "registration-owner" || operation === "registration-claim")
      throw new TypeError("registration owner operation is internal");
    return writeOwned(source, operation, state, initial, body, signal);
  }
  return runTransaction(
    source,
    storesByOperation[operation],
    "readwrite",
    initial,
    (tx, done, fail) => {
      body(tx, done, fail, disallowCurrentChange);
    },
    signal,
    operation,
    !runsOnce.has(operation),
  );
}

export function commit(
  source: DbSource,
  operation: WriteOperation,
  body: (
    tx: IDBTransaction,
    fail: (error: unknown) => void,
    advance: AdvanceCurrent,
    current?: Current,
  ) => void,
  signal?: AbortSignal,
): Promise<void> {
  return write(
    source,
    operation,
    undefined,
    (tx, _done, fail, advance, current) => {
      body(tx, fail, advance, current);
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
