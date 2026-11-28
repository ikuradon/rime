import { assertBytes, assertHex32, copyBytes, sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import {
  isRecoveryBrowserStateKey,
  storageKey,
  type RecoveryBrowserStateKey,
} from "./recovery-state.ts";
import { isDeviceAccountRecord, isDeviceKeyRecord, row } from "./records.ts";
import { META_KEYS, STORES, type DeviceAccountRecord, type DeviceKeyRecord } from "./schema.ts";

export class DeviceKeyConflictError extends Error {
  constructor() {
    super("a different device key is already stored under this public key");
    this.name = "DeviceKeyConflictError";
  }
}

export interface StoredDeviceKey {
  publicKey: string;
  /** For `DeviceKey.open`. */
  bytes: Uint8Array;
}

function reserveRecoveryKey(
  tx: IDBTransaction,
  record: DeviceKeyRecord,
  recovery: string,
  fail: (error: unknown) => void,
): void {
  const meta = tx.objectStore(STORES.meta);
  onSuccess(meta.count(META_KEYS.currentDeviceKey), (count) => {
    if (count !== 0) {
      fail(new DeviceKeyConflictError());
      return;
    }
    tx.objectStore(STORES.deviceKeys).add(record, record.publicKey);
    meta.put(record.publicKey, META_KEYS.currentDeviceKey);
    meta.put({ deviceKey: record.publicKey }, recovery);
  });
}

/**
 * Stores a device key before any account exists, and makes it this browser's
 * current key (only when it is new: saving a key that is already stored again
 * never moves the current pointer). The row is keyed by the **public key**; the account comes later
 * as a separate row (`bindDeviceKeyToAccount`). Saving the same key again is a
 * no-op; a different secret under the same public key is rejected.
 * A recovery slot reserves an empty browser and records the new key atomically.
 */
export async function saveDeviceKey(
  source: DbSource,
  publicKeyHex: string,
  exported: Uint8Array,
  recoverySlot?: RecoveryBrowserStateKey,
): Promise<void> {
  assertHex32(publicKeyHex, "device public key");
  assertBytes(exported, "device key bytes");
  if (recoverySlot !== undefined && !isRecoveryBrowserStateKey(recoverySlot)) {
    throw new TypeError("invalid recovery browser slot");
  }
  const recovery = recoverySlot === undefined ? undefined : storageKey(recoverySlot);
  const own = copyBytes(exported);
  await commit(source, "device-key", (tx, fail) => {
    const keys = tx.objectStore(STORES.deviceKeys);
    const meta = tx.objectStore(STORES.meta);
    const record: DeviceKeyRecord = { publicKey: publicKeyHex, bytes: own, createdAt: Date.now() };
    if (recovery !== undefined) {
      reserveRecoveryKey(tx, record, recovery, fail);
      return;
    }
    onSuccess(keys.get(publicKeyHex), (value) => {
      try {
        const existing = row(value, isDeviceKeyRecord, "device key");
        if (existing === undefined) {
          keys.put(record, publicKeyHex);
          // A new key becomes the current one.
          meta.put(publicKeyHex, META_KEYS.currentDeviceKey);
        } else if (sameBytes(existing.bytes, own)) {
          // A retry of a key that is already stored must not move the pointer
          // (another tab may have saved a newer key meanwhile). It only
          // restores a missing pointer.
          onSuccess(meta.count(META_KEYS.currentDeviceKey), (count) => {
            if (count === 0) {
              meta.put(publicKeyHex, META_KEYS.currentDeviceKey);
            }
          });
        } else {
          fail(new DeviceKeyConflictError());
        }
      } catch (error) {
        fail(error);
      }
    });
  });
}

/** The key this browser currently acts as, or `null` before the first save. */
export async function loadCurrentDeviceKey(source: DbSource): Promise<StoredDeviceKey | null> {
  const found = await transact<StoredDeviceKey | null>(
    source,
    [STORES.deviceKeys, STORES.meta],
    "readonly",
    null,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.meta).get(META_KEYS.currentDeviceKey), (current) => {
        if (typeof current !== "string") {
          return;
        }
        onSuccess(tx.objectStore(STORES.deviceKeys).get(current), (value) => {
          try {
            const record = row(value, isDeviceKeyRecord, "device key");
            if (record !== undefined) {
              done({ publicKey: record.publicKey, bytes: record.bytes });
            }
          } catch (error) {
            fail(error);
          }
        });
      });
    },
  );
  return found === null ? null : { publicKey: found.publicKey, bytes: copyBytes(found.bytes) };
}

/** The current device key's public key hex, or `null`. */
export async function currentDevicePublicKey(source: DbSource): Promise<string | null> {
  const key = await loadCurrentDeviceKey(source);
  return key === null ? null : key.publicKey;
}

/**
 * Records which account this device key belongs to, once the server created
 * it. Write-once per key: the same account again is a no-op, another account
 * is rejected.
 */
export async function bindDeviceKeyToAccount(
  source: DbSource,
  publicKeyHex: string,
  accountId: string,
): Promise<void> {
  assertHex32(publicKeyHex, "device public key");
  assertHex32(accountId, "account id");
  await commit(source, "device-account", (tx, fail) => {
    onSuccess(tx.objectStore(STORES.deviceKeys).count(publicKeyHex), (count) => {
      if (count === 0) {
        fail(new Error("no such device key"));
        return;
      }
      const accounts = tx.objectStore(STORES.deviceAccounts);
      onSuccess(accounts.get(publicKeyHex), (value) => {
        try {
          const existing = row(value, isDeviceAccountRecord, "device account");
          if (existing === undefined) {
            const record: DeviceAccountRecord = {
              publicKey: publicKeyHex,
              accountId,
              boundAt: Date.now(),
            };
            accounts.put(record, publicKeyHex);
          } else if (existing.accountId !== accountId) {
            fail(new Error("this device key already belongs to another account"));
          }
        } catch (error) {
          fail(error);
        }
      });
    });
  });
}

/** The account a device key was bound to, or `null` (not bound yet). */
export async function accountOfDeviceKey(
  source: DbSource,
  publicKeyHex: string,
): Promise<string | null> {
  assertHex32(publicKeyHex, "device public key");
  const outcome = await transact<string | null>(
    source,
    [STORES.deviceAccounts],
    "readonly",
    null,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.deviceAccounts).get(publicKeyHex), (value) => {
        try {
          done(row(value, isDeviceAccountRecord, "device account")?.accountId ?? null);
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return outcome;
}
