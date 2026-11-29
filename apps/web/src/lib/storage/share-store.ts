import { assertBytes, assertHex32, copyBytes, sameBytes } from "./bytes.ts";
import { revokedPairKey } from "./current-device.ts";
import { checkQrShare, type QrScope } from "./qr-trials.ts";
import type { KeyPurpose } from "@rime/api-types";
import type { Writer } from "./writer-source.ts";
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { isQuarantineRecord, isShareRecord, row } from "./records.ts";
import {
  STORES,
  type QuarantineReason,
  type QuarantineRecord,
  type ShareRecord,
} from "./schema.ts";

/** The store rime-wasm's `storeAndRespond` drives (docs/architecture.md 2.3). */
export interface JsShareStore {
  /** Writes the slot; resolves with `undefined` only after the write committed. */
  write(pairIdHex: string, bytes: Uint8Array): Promise<void>;
  /** The committed bytes, or `null` for an empty slot. */
  read(pairIdHex: string): Promise<Uint8Array | null>;
}

/** The slot already holds a different value. Nothing was written. */
export class ShareSlotOccupiedError extends Error {
  constructor() {
    super("the share slot already holds a different value");
    this.name = "ShareSlotOccupiedError";
  }
}

/**
 * Reads the slot in a fresh read-only transaction. Nothing is cached, so this
 * sees only what has committed (what `storeAndRespond` needs to prove).
 */
export async function readShare(source: DbSource, pairIdHex: string): Promise<Uint8Array | null> {
  assertHex32(pairIdHex, "pairId");
  const found = await transact<Uint8Array | null>(
    source,
    [STORES.shares],
    "readonly",
    null,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.shares).get(pairIdHex), (value) => {
        try {
          done(row(value, isShareRecord, "share")?.bytes ?? null);
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return found === null ? null : copyBytes(found);
}

/**
 * Writes the slot **only if it is empty or already holds exactly these bytes**
 * (a retry of the same pair). Read, compare and put share one readwrite
 * transaction with no other await between them. A different value is never
 * overwritten: the promise rejects with `ShareSlotOccupiedError`.
 * Resolves with `undefined` after the transaction committed.
 */
export async function writeShare(
  source: DbSource,
  pairIdHex: string,
  bytes: Uint8Array,
): Promise<void> {
  await writeShareSlot(source, pairIdHex, bytes);
}

async function writeShareSlot(
  source: DbSource,
  pairIdHex: string,
  bytes: Uint8Array,
  authorize?: (tx: IDBTransaction, put: () => void) => void,
): Promise<void> {
  assertHex32(pairIdHex, "pairId");
  assertBytes(bytes, "share bytes");
  const own = copyBytes(bytes);
  await commit(source, "share", (tx, fail) => {
    const store = tx.objectStore(STORES.shares);
    const put = () => {
      onSuccess(tx.objectStore(STORES.meta).count(revokedPairKey(pairIdHex)), (count) => {
        if (count !== 0) {
          fail(new Error("share pair revoked"));
          return;
        }
        onSuccess(store.get(pairIdHex), (value) => {
          try {
            const existing = row(value, isShareRecord, "share");
            if (existing === undefined) {
              const record: ShareRecord = { pairId: pairIdHex, bytes: own, writtenAt: Date.now() };
              store.put(record, pairIdHex);
            } else if (!sameBytes(existing.bytes, own)) {
              fail(new ShareSlotOccupiedError());
            }
            // Same bytes: an idempotent retry; the commit still has to happen.
          } catch (error) {
            fail(error);
          }
        });
      });
    };
    if (authorize === undefined) put();
    else authorize(tx, put);
  });
}

export function createQrShareStore(
  writer: Writer,
  scope: QrScope,
  expected: { id: string; purpose: KeyPurpose; pair: string },
): JsShareStore {
  return {
    write: async (pair, bytes) => {
      if (pair !== expected.pair) throw new TypeError("unexpected QR share");
      await writeShareSlot(writer, pair, bytes, (tx, accept) => {
        checkQrShare(tx, writer, scope, expected, accept);
      });
    },
    read: (pair) => {
      if (pair !== expected.pair) return Promise.reject(new TypeError("unexpected QR share"));
      return readShare(writer, pair);
    },
  };
}

/** The `JsShareStore` over IndexedDB, for `storeAndRespond`. */
export function createShareStore(source: DbSource): JsShareStore {
  return {
    write: (pairIdHex, bytes) => writeShare(source, pairIdHex, bytes),
    read: (pairIdHex) => readShare(source, pairIdHex),
  };
}

/**
 * Compare-and-delete for a leftover (for example the slot of an enrollment that
 * never got its storage check): removes the slot only if it still holds
 * `inspected`, the bytes the caller examined. Returns whether it deleted.
 *
 * This is not for valid shares: only a revocation removes those
 * (`applyRevocationNotice`).
 */
export async function deleteRemnantIfUnchanged(
  source: DbSource,
  pairIdHex: string,
  inspected: Uint8Array,
): Promise<boolean> {
  assertHex32(pairIdHex, "pairId");
  assertBytes(inspected, "inspected bytes");
  const expected = copyBytes(inspected);
  const outcome = await write<boolean>(source, "share", false, (tx, done, fail) => {
    const store = tx.objectStore(STORES.shares);
    onSuccess(store.get(pairIdHex), (value) => {
      try {
        const existing = row(value, isShareRecord, "share");
        if (existing !== undefined && sameBytes(existing.bytes, expected)) {
          store.delete(pairIdHex);
          done(true);
        }
      } catch (error) {
        fail(error);
      }
    });
  });
  return outcome;
}

/**
 * Moves a slot that may still be recoverable (a value that does not open, or
 * does not match the expected group) to the quarantine store instead of
 * deleting it. Compare-and-move in one transaction: only if the slot still
 * holds `inspected`. Returns whether it moved the slot.
 */
export async function quarantineShare(
  source: DbSource,
  pairIdHex: string,
  inspected: Uint8Array,
  reason: QuarantineReason,
): Promise<boolean> {
  assertHex32(pairIdHex, "pairId");
  assertBytes(inspected, "inspected bytes");
  const expected = copyBytes(inspected);
  const outcome = await write<boolean>(source, "quarantine", false, (tx, done, fail) => {
    const shares = tx.objectStore(STORES.shares);
    onSuccess(shares.get(pairIdHex), (value) => {
      try {
        const existing = row(value, isShareRecord, "share");
        if (existing === undefined || !sameBytes(existing.bytes, expected)) {
          return;
        }
        const entry: QuarantineRecord = {
          pairId: pairIdHex,
          bytes: copyBytes(existing.bytes),
          reason,
          quarantinedAt: Date.now(),
        };
        // Both requests are in this transaction: either both commit or neither.
        tx.objectStore(STORES.quarantine).add(entry);
        shares.delete(pairIdHex);
        done(true);
      } catch (error) {
        fail(error);
      }
    });
  });
  return outcome;
}

/** What is in quarantine, oldest first. The app never deletes these. */
export async function listQuarantine(source: DbSource): Promise<QuarantineRecord[]> {
  const outcome = await transact<QuarantineRecord[]>(
    source,
    [STORES.quarantine],
    "readonly",
    [],
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.quarantine).getAll(), (values) => {
        try {
          done(
            values.map((value: unknown) => {
              const entry = row(value, isQuarantineRecord, "quarantine entry");
              if (entry === undefined) {
                throw new TypeError("empty quarantine row");
              }
              return entry;
            }),
          );
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return outcome;
}
