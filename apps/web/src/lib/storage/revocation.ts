// oxlint-disable import/max-dependencies -- the revocation transaction updates shares, registration, logs and both mailbox formats
import type { RevocationNotice } from "@rime/api-types";

import { assertHex32, sameBytes } from "./bytes.ts";
import { clearLegacyMailboxIn } from "./approval-mailbox.ts";
import {
  currentReservation,
  reservedDevice,
  revokedKey,
  revokedPairKey,
  revokedSince,
  sameCurrentDevice,
  type CurrentDeviceRef,
} from "./current-device.ts";
import { onSuccess, write, type DbSource } from "./db.ts";
import { closeJobFencesIn } from "./job-writer.ts";
import { advanceCurrent, OWNER, parseOwner, RESERVATION } from "./ownership-rows.ts";
import { isIdentity, pairingKey } from "./pairing.ts";
import { isShareRecord, row } from "./records.ts";
import { deleteRegistrationProgress, PROGRESS, progressRow } from "./registration-progress.ts";
import { readRecoveryReservation, recoveryBrowserKey } from "./recipient-reservation.ts";
import { STORES, type ShareRecord } from "./schema.ts";
import { readShare } from "./share-store.ts";
import { clearSharedMailboxIn } from "./shared-mailbox.ts";
import { forgetPermissionLogIn } from "./permission-store.ts";

export type RevocationOutcome =
  | { applied: false; reason: "not-current-device-key" | "notice-mismatch" }
  /** `kept`: listed slots not verified as that pair's share, or changed since (left untouched). */
  | { applied: true; deleted: string[]; kept: string[] };

const NOT_CURRENT: RevocationOutcome = { applied: false, reason: "not-current-device-key" };

/**
 * Compare-and-delete for each listed slot, inside the caller's transaction:
 * read the slot and delete it only if its bytes are exactly the bytes that
 * were verified (before this transaction) to open as that pair's share.
 * Anything else (unverified, changed since, another pair's bytes under this
 * label, a malformed row) is kept.
 */
function deleteVerifiedSlots(
  shares: IDBObjectStore,
  pairs: readonly string[],
  verified: ReadonlyMap<string, Uint8Array>,
  finish: (deleted: string[], kept: string[]) => void,
): void {
  const deleted: string[] = [];
  const kept: string[] = [];
  let remaining = pairs.length;
  const settle = (): void => {
    remaining -= 1;
    if (remaining === 0) {
      finish(deleted, kept);
    }
  };
  if (pairs.length === 0) {
    finish(deleted, kept);
  }
  for (const pair of pairs) {
    onSuccess(shares.get(pair), (slot) => {
      const expected = verified.get(pair);
      let found: ShareRecord | undefined;
      let readable = true;
      try {
        found = row(slot, isShareRecord, "share");
      } catch {
        readable = false;
      }
      if (found?.pairId === pair && expected !== undefined && sameBytes(found.bytes, expected)) {
        shares.delete(pair);
        deleted.push(pair);
      } else if (found !== undefined || !readable) {
        kept.push(pair);
      }
      settle();
    });
  }
}

/**
 * Decides whether `bytes` found in the slot of `pairId` really are that pair's
 * share. The caller opens them with rime-wasm (`DeviceShare.open(bytes,
 * purpose, groupKey)`) and compares the opened share's `pairId`. It runs
 * **before** any readwrite transaction (wasm and other awaits must not sit
 * inside one); a throw or `false` means "not verified" and the slot is kept.
 */
export type VerifySlot = (pairId: string, bytes: Uint8Array) => boolean | Promise<boolean>;

async function verifyCandidates(
  source: DbSource,
  pairs: readonly string[],
  verify: VerifySlot,
): Promise<Map<string, Uint8Array>> {
  const checked = await Promise.all(
    pairs.map(async (pair): Promise<[string, Uint8Array] | null> => {
      try {
        const bytes = await readShare(source, pair);
        return bytes !== null && (await verify(pair, bytes.slice())) ? [pair, bytes] : null;
      } catch {
        // Unreadable or unverifiable: not deleted.
        return null;
      }
    }),
  );
  const verified = new Map<string, Uint8Array>();
  for (const entry of checked) {
    if (entry !== null) {
      verified.set(entry[0], entry[1]);
    }
  }
  return verified;
}

function checkedPairs(pushDeviceKey: string, notice: RevocationNotice): string[] {
  assertHex32(pushDeviceKey, "push device key");
  assertHex32(notice.device_key, "notice device key");
  assertHex32(notice.account_id, "notice account id");
  const pairs = [...new Set(notice.revoked_pairs)];
  for (const pair of pairs) {
    assertHex32(pair, "revoked pair id");
  }
  return pairs;
}

function cleanupWorkerState(
  tx: IDBTransaction,
  source: DbSource,
  origin: string,
  notice: RevocationNotice,
): void {
  clearSharedMailboxIn(tx, notice.account_id, notice.device_key);
  clearLegacyMailboxIn(tx, notice.account_id, notice.device_key);
  forgetPermissionLogIn(
    { db: source, origin, accountId: notice.account_id, deviceKey: notice.device_key },
    tx,
  );
}

function markRevocation(tx: IDBTransaction, ref: CurrentDeviceRef, notice: RevocationNotice): void {
  const meta = tx.objectStore(STORES.meta);
  const marker = revokedKey(ref.origin, ref.key);
  onSuccess(meta.count(marker), (count) => {
    if (count !== 0) return;
    meta.put({ account: notice.account_id, at: notice.revoked_at }, marker);
    closeJobFencesIn(tx, ref, notice.account_id);
    onSuccess<unknown>(meta.get(OWNER), (value) => {
      const owner = parseOwner(value);
      if (owner?.held === true && owner.origin === ref.origin)
        meta.put({ ...owner, held: false }, OWNER);
    });
    if (reservedDevice(ref)) {
      meta.delete(RESERVATION);
      onSuccess<unknown>(meta.get(PROGRESS), (value) => {
        const progress = progressRow(value);
        if (progress?.origin === ref.origin && progress.key === ref.key)
          deleteRegistrationProgress(meta);
      });
      readRecoveryReservation(
        tx,
        ref.origin,
        { key: ref.key, revision: ref.revision },
        currentReservation(ref),
        (proof) => {
          if (proof !== null) meta.delete(recoveryBrowserKey(ref.origin));
        },
      );
    }
    const slot = pairingKey(ref.origin, ref.key);
    onSuccess<unknown>(meta.get(slot), (pin) => {
      if (isIdentity(pin) && pin.accountId === notice.account_id) meta.delete(slot);
    });
    advanceCurrent(meta, { key: ref.key, revision: ref.revision });
  });
  for (const pair of notice.revoked_pairs) {
    const pairMarker = revokedPairKey(pair);
    onSuccess(meta.count(pairMarker), (count) => {
      if (count === 0) meta.put(true, pairMarker);
    });
  }
}

/** A verified device list can confirm individual revoked slots independently of the device. */
export async function applyRevokedPairs(
  source: DbSource,
  ref: CurrentDeviceRef,
  pairs: readonly string[],
  verify: VerifySlot,
): Promise<RevocationOutcome> {
  if (ref.account === undefined || pairs.length === 0) return NOT_CURRENT;
  for (const pair of pairs) assertHex32(pair, "revoked pair id");
  const ids = [...new Set(pairs)];
  const verified = await verifyCandidates(source, ids, verify);
  return write<RevocationOutcome>(source, "revocation", NOT_CURRENT, (tx, done) => {
    sameCurrentDevice(tx, source, ref, () => {
      const meta = tx.objectStore(STORES.meta);
      for (const pair of ids) meta.put(true, revokedPairKey(pair));
      if (reservedDevice(ref)) {
        const slot = pairingKey(ref.origin, ref.key);
        onSuccess<unknown>(meta.get(slot), (pin) => {
          if (!isIdentity(pin) || pin.accountId !== ref.account || !ids.includes(pin.user.pairId))
            return;
          meta.delete(slot);
          onSuccess<unknown>(meta.get(OWNER), (value) => {
            const owner = parseOwner(value);
            if (owner?.held === true && owner.origin === ref.origin)
              meta.put({ ...owner, held: false }, OWNER);
          });
          advanceCurrent(meta, { key: ref.key, revision: ref.revision });
        });
      }
      deleteVerifiedSlots(tx.objectStore(STORES.shares), ids, verified, (deleted, kept) => {
        done({ applied: true, deleted, kept });
      });
    });
  });
}

/**
 * Applies an authenticated `RevocationNotice` (architecture 4.6). The caller
 * has already seen a push with `device_key` and fetched the notice with
 * `GET /v1/devices/self/revocation` signed by that key (U5/U7/U8 own the HTTP).
 *
 * The slots are deleted by compare-and-delete on **verified bytes**: first
 * (read-only, no write lock held) each listed slot's bytes are read and passed
 * to `verify`, which must confirm they open as that pair's share; then, in one
 * readwrite, the slot is re-read and deleted only if it still holds exactly
 * those bytes. A slot labelled with a listed pair but holding another valid
 * share, an unverifiable row, or a row changed in between is kept (`kept`).
 *
 * Only if the push's `device_key`, the notice's `device_key` and this
 * browser's **current** device key are all the same, and the notice's account
 * (when the key is bound to one) matches, the slots of `revoked_pairs` are
 * deleted, nothing else. A push for another key, or an old notice after the
 * browser enrolled again with a new key, changes nothing. Reading the current
 * key and deleting happen in one readwrite transaction, so a re-enrollment
 * cannot slip in between.
 */
export async function applyRevocationNotice(
  source: DbSource,
  ref: CurrentDeviceRef,
  notice: RevocationNotice,
  verify: VerifySlot,
): Promise<RevocationOutcome> {
  const pairs = checkedPairs(ref.key, notice);
  if (ref.key !== notice.device_key) return NOT_CURRENT;
  const account = ref.account ?? ref.revokedAccount;
  if (account === undefined ? !reservedDevice(ref) : account !== notice.account_id)
    return { applied: false, reason: "notice-mismatch" };
  const verified = await verifyCandidates(source, pairs, verify);
  let asked: RevocationOutcome | undefined;
  return write<RevocationOutcome>(source, "revocation", NOT_CURRENT, (tx, done, fail) => {
    // t544: the browser ended an earlier run, which may have been stored all the same. Then this notice is applied.
    const before = asked;
    if (before !== undefined)
      revokedSince(tx, source, ref, notice.account_id, () => {
        const markers = IDBKeyRange.bound(revokedPairKey(""), revokedPairKey("\uFFFF"));
        onSuccess(tx.objectStore(STORES.meta).getAllKeys(markers), (marked) => {
          if (!pairs.every((pair) => marked.includes(revokedPairKey(pair)))) return;
          deleteVerifiedSlots(tx.objectStore(STORES.shares), pairs, verified, () => {
            done(before);
          });
        });
      });
    sameCurrentDevice(
      tx,
      source,
      ref,
      () => {
        const finish = (deleted: string[], kept: string[]): void => {
          try {
            markRevocation(tx, ref, notice);
            cleanupWorkerState(tx, source, ref.origin, notice);
            asked = { applied: true, deleted, kept };
            done(asked);
          } catch (error) {
            fail(error);
          }
        };
        deleteVerifiedSlots(tx.objectStore(STORES.shares), pairs, verified, finish);
      },
      true,
    );
  });
}
