import { assertBytes, assertHex32, copyBytes, sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { storageKey } from "./recovery-state.ts";
import { RESERVATION } from "./ownership-rows.ts";
import {
  parseRegistrationProgress,
  storeInitialProgress,
  type RegistrationProgress,
} from "./registration-progress.ts";
import { writerState, type WriterState } from "./writer-source.ts";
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

function reserveDeviceKey(
  meta: IDBObjectStore,
  writer: WriterState,
  publicKey: string,
  progress?: RegistrationProgress,
): void {
  meta.put(publicKey, META_KEYS.currentDeviceKey);
  meta.put(
    {
      v: 5,
      kind: writer.kind,
      origin: writer.origin,
      key: publicKey,
      ...(progress !== undefined && { accountOp: progress.ops.account }),
    },
    RESERVATION,
  );
  if (progress !== undefined) {
    if (writer.kind !== "account") throw new TypeError("account Writer required");
    storeInitialProgress(meta, writer.origin, publicKey, progress);
  }
  if (writer.kind === "recover")
    meta.put(
      { deviceKey: publicKey },
      storageKey({ kind: "recovery-browser", origin: writer.origin }),
    );
}

/**
 * Stores a device key before any account exists, and makes it this browser's
 * current key (only when it is new: saving a key that is already stored again
 * never moves the current pointer). The row is keyed by the **public key**; the account comes later
 * as a separate row (`bindDeviceKeyToAccount`). Saving the same key again is a
 * no-op; a different secret under the same public key is rejected.
 * A recovery slot reserves an empty browser and records the new key atomically.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- The reservation, key bytes and pointer are one update.
export async function saveDeviceKey(
  source: DbSource,
  publicKeyHex: string,
  exported: Uint8Array,
  progress?: RegistrationProgress,
): Promise<void> {
  assertHex32(publicKeyHex, "device public key");
  assertBytes(exported, "device key bytes");
  if (progress !== undefined) {
    const parsed = parseRegistrationProgress(progress);
    if (parsed === undefined) throw new TypeError("invalid registration progress");
    progress = parsed;
  }
  const own = copyBytes(exported);
  try {
    await commit(source, "device-key", (tx, fail, advance, current) => {
      const writer = writerState(source);
      if (
        current === undefined ||
        writer === undefined ||
        writer.replacement === publicKeyHex ||
        (current.key !== null && current.key !== publicKeyHex && current.key !== writer.replacement)
      ) {
        fail(new DeviceKeyConflictError());
        return;
      }
      const keys = tx.objectStore(STORES.deviceKeys);
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(keys.get(publicKeyHex), (value) => {
        const existing = row(value, isDeviceKeyRecord, "device key");
        if (
          existing !== undefined &&
          (existing.publicKey !== publicKeyHex || !sameBytes(existing.bytes, own))
        ) {
          fail(new DeviceKeyConflictError());
          return;
        }
        if (current.key === publicKeyHex) {
          if (existing === undefined) fail(new DeviceKeyConflictError());
          return;
        }
        if (existing !== undefined && current.key === writer.replacement) {
          fail(new DeviceKeyConflictError());
          return;
        }
        if (existing === undefined) {
          const record: DeviceKeyRecord = {
            publicKey: publicKeyHex,
            bytes: own,
            createdAt: Date.now(),
          };
          keys.add(record, publicKeyHex);
        }
        reserveDeviceKey(meta, writer, publicKeyHex, progress);
        advance(publicKeyHex);
      });
    });
  } finally {
    own.fill(0);
  }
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
  const writer = writerState(source);
  if (writer?.replacement !== undefined && writer.current.key === writer.replacement) return null;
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
  await commit(source, "device-account", (tx, fail, advance, current) => {
    if (current?.key !== publicKeyHex) {
      fail(new DeviceKeyConflictError());
      return;
    }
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
            advance(publicKeyHex);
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
