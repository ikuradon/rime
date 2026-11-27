import type { DeviceInfo } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { STORES, transact, type DbSource } from "../storage/index.ts";
import { commit, onSuccess } from "../storage/db.ts";

export class BrowserSlotsFull extends ApiFailure {
  constructor(readonly browsers: DeviceInfo[]) {
    super("conflict", 409);
  }
}

export function failure(): never {
  throw new ApiFailure("conflict");
}

export function getMeta<T>(db: DbSource, key: string): Promise<T | undefined> {
  return transact<T | undefined>(db, [STORES.meta], "readonly", undefined, (tx, done) => {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- private structured clone from putMeta
    const req: IDBRequest<T | undefined> = tx.objectStore(STORES.meta).get(key);
    onSuccess(req, done);
  });
}

export function putMeta(db: DbSource, key: string, value: object): Promise<void> {
  return commit(db, [STORES.meta], (tx) => {
    tx.objectStore(STORES.meta).put(value, key);
  });
}

export function dropMeta(db: DbSource, key: string): Promise<void> {
  return commit(db, [STORES.meta], (tx) => {
    tx.objectStore(STORES.meta).delete(key);
  });
}
