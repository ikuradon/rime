import type { DeviceInfo } from "@rime/api-types";
import { ApiFailure } from "../api/error.ts";
import { STORES } from "./schema.ts";
import { transact, type DbSource } from "./db.ts";
import { commit, onSuccess } from "./db.ts";

/** 復旧で加わる新しいブラウザと、作り直したキットの、端末一覧での名前。 */
export const RECOVERED_BROWSER_NAME = "復旧したブラウザ";
export const RECOVERY_KIT_NAME = "復旧キット";

export class BrowserSlotsFull extends ApiFailure {
  constructor(readonly browsers: DeviceInfo[]) {
    super("conflict", 409);
  }
}

export function failure(): never {
  throw new ApiFailure("conflict");
}

export interface RecoveryBrowserStateKey {
  kind: "recovery-browser";
  origin: string;
}

type RecoveryStateKey =
  | RecoveryBrowserStateKey
  | { kind: "replacement-kit" | "kit-recovery"; origin: string; source: string; recipient: string };

export function storageKey(key: RecoveryStateKey): string {
  switch (key.kind) {
    case "recovery-browser":
      return `recovery-browser:${key.origin}`;
    case "replacement-kit":
    case "kit-recovery":
      return `${key.kind}:${key.origin}:${key.source}:${key.recipient}`;
    default:
      throw new TypeError("unknown recovery state");
  }
}

export function isRecoveryBrowserStateKey(value: unknown): value is RecoveryBrowserStateKey {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "recovery-browser" &&
    "origin" in value &&
    typeof value.origin === "string"
  );
}

export function getRecoveryState<T>(db: DbSource, key: RecoveryStateKey): Promise<T | undefined> {
  return transact<T | undefined>(db, [STORES.meta], "readonly", undefined, (tx, done) => {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- private structured clone from saveRecoveryState
    const req: IDBRequest<T | undefined> = tx.objectStore(STORES.meta).get(storageKey(key));
    onSuccess(req, done);
  });
}

export function saveRecoveryState(
  db: DbSource,
  key: RecoveryStateKey,
  value: object,
): Promise<void> {
  return commit(db, "recovery-state", (tx) => {
    tx.objectStore(STORES.meta).put(value, storageKey(key));
  });
}

export function removeRecoveryState(db: DbSource, key: RecoveryStateKey): Promise<void> {
  return commit(db, "recovery-state", (tx) => {
    tx.objectStore(STORES.meta).delete(storageKey(key));
  });
}
