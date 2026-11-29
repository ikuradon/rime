import { vi } from "vite-plus/test";
// oxlint-disable-next-line import/no-unassigned-import -- installs the IndexedDB globals
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";

import { Connection, type ConnectionOptions } from "./connection.ts";
import { DB_NAME, META_KEYS, SCHEMA_VERSION, STORES } from "./schema.ts";
import { connect, connectionState, installConnection } from "./connection-state.ts";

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
