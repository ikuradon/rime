// oxlint-disable-next-line import/no-unassigned-import -- installs the IndexedDB globals
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";

import { Connection } from "./connection.ts";
import type { DbSource } from "./db.ts";
import { standaloneWriter, type Writer } from "./gateway.ts";

/** A fresh, empty IndexedDB; each connection from it is one "tab". */
export function freshFactory(): IDBFactory {
  return new IDBFactory();
}

export function tab(factory: IDBFactory, version?: number): Connection {
  return new Connection(version === undefined ? { factory } : { factory, version });
}

/** A writer that needs no pairing lease, for the tests that exercise a store directly. */
export function testWriter(db: DbSource): Writer {
  return standaloneWriter(db, "test");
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

/** Reads and writes a row behind the module's back (to simulate another writer). */
export async function rawPut(
  connection: Connection,
  store: string,
  key: IDBValidKey,
  value: unknown,
): Promise<void> {
  const db = await connection.db();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.addEventListener("error", () => {
      reject(tx.error ?? new Error("raw put failed"));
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
