// Minimal promise wrapper over IndexedDB, usable from a page and a Service Worker.

import { isRecord } from "./guards.ts";
import type { ProbeResult } from "./types.ts";

const DB_NAME = "rime-ios-probe";
const DB_VERSION = 1;
const KV_STORE = "kv";
const RESULT_STORE = "results";

/** A result the SW or page produced, plus whether the server has it yet. */
export interface StoredResult {
  readonly key: string;
  readonly result: ProbeResult;
  readonly sent: boolean;
}

function isStoredResult(v: unknown): v is StoredResult {
  return (
    isRecord(v) &&
    typeof v["key"] === "string" &&
    typeof v["sent"] === "boolean" &&
    isRecord(v["result"])
  );
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.addEventListener("success", () => {
      resolve(req.result);
    });
    req.addEventListener("error", () => {
      reject(req.error ?? new Error("IndexedDB request failed"));
    });
  });
}

export function openProbeDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.addEventListener("upgradeneeded", () => {
      const db = req.result;
      db.createObjectStore(KV_STORE);
      db.createObjectStore(RESULT_STORE, { keyPath: "key" });
    });
    req.addEventListener("success", () => {
      resolve(req.result);
    });
    req.addEventListener("error", () => {
      reject(req.error ?? new Error("indexedDB.open failed"));
    });
    req.addEventListener("blocked", () => {
      reject(new Error("indexedDB.open blocked"));
    });
  });
}

export function kvGet(db: IDBDatabase, key: string): Promise<unknown> {
  return request(db.transaction(KV_STORE, "readonly").objectStore(KV_STORE).get(key));
}

export async function kvPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  await request(db.transaction(KV_STORE, "readwrite").objectStore(KV_STORE).put(value, key));
}

export async function resultPut(db: IDBDatabase, value: StoredResult): Promise<void> {
  await request(db.transaction(RESULT_STORE, "readwrite").objectStore(RESULT_STORE).put(value));
}

export async function resultList(db: IDBDatabase): Promise<StoredResult[]> {
  const all: unknown[] = await request(
    db.transaction(RESULT_STORE, "readonly").objectStore(RESULT_STORE).getAll(),
  );
  return all.filter((item): item is StoredResult => isStoredResult(item));
}

export async function clearAll(db: IDBDatabase): Promise<void> {
  const tx = db.transaction([KV_STORE, RESULT_STORE], "readwrite");
  await Promise.all([
    request(tx.objectStore(KV_STORE).clear()),
    request(tx.objectStore(RESULT_STORE).clear()),
  ]);
}
