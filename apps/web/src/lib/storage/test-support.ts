// oxlint-disable-next-line import/no-unassigned-import -- installs the IndexedDB globals
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";

import { Connection, type ConnectionOptions } from "./connection.ts";
import { DB_NAME, SCHEMA_VERSION } from "./schema.ts";
import { connect, connectionState, installConnection } from "./connection-state.ts";

/** A fresh, empty IndexedDB; each connection from it is one "tab". */
export function freshFactory(): IDBFactory {
  return new IDBFactory();
}

export function tab(
  factory: IDBFactory,
  version?: number,
  options?: ConnectionOptions,
): Connection {
  const connection = new Connection(options);
  installConnection(
    connection,
    connect(
      () => factory.open(options?.name ?? DB_NAME, version ?? SCHEMA_VERSION),
      options?.onBlocked,
    ),
  );
  return connection;
}

export function rawDb(connection: Connection): Promise<IDBDatabase> {
  return connectionState(connection).open();
}

export function mockConnection(open: () => Promise<IDBDatabase>): Connection {
  const connection = new Connection();
  installConnection(connection, { open, close: () => {} });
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
