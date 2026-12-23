/* oxlint-disable eslint/max-lines -- the shared storage fixtures, including the B1 stall stubs */
import { vi } from "vite-plus/test";
// oxlint-disable-next-line import/no-unassigned-import -- installs the IndexedDB globals
import "fake-indexeddb/auto";
import { IDBDatabase as FakeDatabase, IDBFactory } from "fake-indexeddb";

import { Connection, type ConnectionOptions } from "./connection.ts";
import { DB_NAME, META_KEYS, SCHEMA_VERSION, STORES } from "./schema.ts";
import { connect, connectionState, installConnection } from "./connection-state.ts";
import { DIAGNOSTICS_DB_NAME, useDiagnosticsDatabase } from "./diagnostic-ring.ts";

export { diagnosticsDatabase } from "./diagnostic-ring.ts";

/** A fresh, empty IndexedDB; each connection from it is one "tab". */
export function freshFactory(): IDBFactory {
  return new IDBFactory();
}

const namespaces = new WeakMap<IDBFactory, string>();

export function tab(
  factory: IDBFactory,
  version?: number,
  options?: ConnectionOptions,
): Connection {
  const connection = new Connection(options);
  const name = options?.name ?? DB_NAME;
  const lockName = namespaces.get(factory) ?? `rime:device-write:test:${crypto.randomUUID()}`;
  namespaces.set(factory, lockName);
  installConnection(connection, {
    ...connect(() => factory.open(name, version ?? SCHEMA_VERSION), options?.onBlocked),
    lockName,
  });
  // B1: the diagnostics ring of this tab lives in the diagnostics database of the same factory.
  if (name === DB_NAME) useDiagnosticsDatabase(connection, diagnosticsTab(factory));
  return connection;
}

/** A connection to the diagnostics database (`rime-diagnostics`) of `factory`. */
export function diagnosticsTab(factory: IDBFactory): Connection {
  const connection = new Connection({ name: DIAGNOSTICS_DB_NAME });
  installConnection(
    connection,
    connect(() => factory.open(DIAGNOSTICS_DB_NAME, SCHEMA_VERSION)),
  );
  return connection;
}

export function rawDb(connection: Connection): Promise<IDBDatabase> {
  return connectionState(connection).open();
}

export function mockConnection(open: () => Promise<IDBDatabase>): Connection {
  const connection = new Connection();
  installConnection(connection, {
    open,
    close: () => {},
    lifetime: () => new AbortController().signal,
    replace: () => {},
    replaced: () => false,
  });
  return connection;
}

export function hex(byte: number, length = 32): string {
  return byte.toString(16).padStart(2, "0").repeat(length);
}

export function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

/** Runs `body` with `IDBObjectStore.prototype[method]` replaced. */
export async function withPatchedStore(
  method: "put" | "add" | "delete",
  replacement: () => never,
  body: () => Promise<void>,
): Promise<void> {
  const original = IDBObjectStore.prototype[method];
  Object.defineProperty(IDBObjectStore.prototype, method, {
    value: replacement,
    configurable: true,
  });
  try {
    await body();
  } finally {
    Object.defineProperty(IDBObjectStore.prototype, method, {
      value: original,
      configurable: true,
    });
  }
}

export async function rawCommit(
  connection: Connection,
  stores: string[],
  body: (tx: IDBTransaction) => void,
): Promise<void> {
  const db = await rawDb(connection);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.addEventListener("abort", () => {
      reject(tx.error ?? new Error("raw write aborted"));
    });
    try {
      body(tx);
    } catch (error) {
      tx.abort();
      reject(error instanceof Error ? error : new Error("raw write failed"));
    }
  });
}

export function rawPut(
  connection: Connection,
  store: string,
  key: IDBValidKey,
  value: unknown,
): Promise<void> {
  return rawCommit(connection, [store], (tx) => {
    tx.objectStore(store).put(value, key);
  });
}

export async function rawGet(
  connection: Connection,
  store: string,
  key: IDBValidKey,
): Promise<unknown> {
  const db = await rawDb(connection);
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("raw read failed"));
    });
  });
}

/** Unwraps a value the test has just shown is present. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}

/** A raw connection that never lets go on `versionchange` (an old bundle). */
export function openIgnoringVersionChange(
  factory: IDBFactory,
  version: number,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("rime", version);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore("x");
    });
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("open failed"));
    });
  });
}

/** Populate unrelated, already-active v4/v5 fixture rows for storage-reader tests. */
export async function seedDevice(db: Connection, key: string, secret: Uint8Array): Promise<void> {
  await rawCommit(db, [STORES.deviceKeys, STORES.meta], (tx) => {
    tx.objectStore(STORES.deviceKeys).put({ publicKey: key, bytes: secret, createdAt: 0 }, key);
    tx.objectStore(STORES.meta).put(key, META_KEYS.currentDeviceKey);
  });
}

export function seedAccount(db: Connection, key: string, account: string): Promise<void> {
  return rawPut(db, STORES.deviceAccounts, key, { publicKey: key, accountId: account, boundAt: 0 });
}

export function seedShare(db: Connection, pair: string, material: Uint8Array): Promise<void> {
  return rawPut(db, STORES.shares, pair, { pairId: pair, bytes: material, writtenAt: 0 });
}

/** Read all stores at the same point in time, including keys of out-of-line rows. */
export async function snapshotStorage(
  connection: Connection,
): Promise<[string, IDBValidKey[], unknown[]][]> {
  const db = await rawDb(connection);
  const names = [...db.objectStoreNames];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names);
    const rows = names.map((name) => {
      const store = tx.objectStore(name);
      return { name, keys: store.getAllKeys(), values: store.getAll() };
    });
    tx.addEventListener("complete", () => {
      resolve(rows.map(({ name, keys, values }) => [name, keys.result, values.result]));
    });
    tx.addEventListener("abort", () => {
      reject(tx.error ?? new Error("fixture snapshot aborted"));
    });
  });
}

export function blockOwnerRelease() {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted object store
  const put = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    if (
      this.name === STORES.meta &&
      key === "registration-owner" &&
      typeof value === "object" &&
      value !== null &&
      "held" in value &&
      value.held === false
    )
      throw new Error("persistent release interrupted");
    return put.call(this, value, key);
  });
}

export interface TransactionStall {
  /** Transactions the stall replaced or held. */
  readonly stalled: number;
  /** `abort()` calls they ignored. */
  readonly aborts: number;
  /** "late": deliver the held `complete`/`abort` events now. */
  release(): void;
  restore(): void;
}

/**
 * B1: make the matching new transactions misbehave like the installed iOS PWA.
 * - `never`: a transaction that runs no request and never fires `complete`, `error` or `abort`, even after
 *   `abort()` (WebKit bug 315804's signature).
 * - `committing`: the same, but its commit is on the way already, so `abort()` throws and the outcome is unknown.
 * - `late`: the real transaction runs and commits, `abort()` is ignored, and its `complete`/`abort` events are
 *   held until `release()` (a commit that arrives after the caller gave up).
 *
 * `matches` gets the transaction's mode and its database's name.
 */
/**
 * B1 (t442 3a): WebKit runs one readwrite at a time per database, across every connection and store, and never times
 * one out. This models a frozen client that holds a readwrite of `database`: every later readwrite there, from any
 * connection and on any store, waits forever (and ignores `abort()`). Reads, and every other database, still run.
 */
export function holdReadwrites(
  database: string,
  kind: "never" | "committing" = "never",
): TransactionStall {
  return stallTransactions(kind, (mode, name) => mode === "readwrite" && name === database);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- one stub per kind of stall
export function stallTransactions(
  kind: "never" | "committing" | "late",
  matches: (mode: IDBTransactionMode, database: string) => boolean = (mode) => mode === "readwrite",
): TransactionStall {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = FakeDatabase.prototype.transaction;
  let stalled = 0;
  let aborts = 0;
  const held: (() => void)[] = [];
  let released = false;
  const request: object = new Proxy(
    {},
    {
      get(_target, property) {
        // Not a thenable; every other member is a no-op that returns the request.
        if (property === "then") return null;
        if (property === "addEventListener") return () => {};
        return () => request;
      },
    },
  );
  function never(mode: IDBTransactionMode): object {
    return {
      mode,
      error: null,
      objectStore: () => request,
      addEventListener: () => {},
      abort: () => {
        aborts += 1;
        if (kind === "committing") throw new DOMException("committing", "InvalidStateError");
      },
    };
  }
  function late(real: IDBTransaction): object {
    return new Proxy(real, {
      get(target, property) {
        if (property === "abort")
          return () => {
            aborts += 1;
          };
        if (property === "addEventListener")
          return (
            type: string,
            listener: (event: Event) => void,
            options?: boolean | AddEventListenerOptions,
          ) => {
            if (type !== "complete" && type !== "abort" && type !== "error") {
              target.addEventListener(type, listener, options);
              return;
            }
            target.addEventListener(type, (event) => {
              if (released) listener(event);
              else
                held.push(() => {
                  listener(event);
                });
            });
          };
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      },
    });
  }
  Object.defineProperty(FakeDatabase.prototype, "transaction", {
    configurable: true,
    writable: true,
    value(
      this: IDBDatabase,
      stores: string | string[],
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      const real = mode ?? "readonly";
      const start = (): IDBTransaction => original.call(this, stores, mode, options);
      if (!matches(real, this.name)) return start();
      stalled += 1;
      return kind === "late" ? late(start()) : never(real);
    },
  });
  return {
    get stalled() {
      return stalled;
    },
    get aborts() {
      return aborts;
    },
    release() {
      released = true;
      for (const deliver of held.splice(0)) deliver();
    },
    restore() {
      Object.defineProperty(FakeDatabase.prototype, "transaction", {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}
