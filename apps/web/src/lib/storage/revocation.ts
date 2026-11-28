import type { RevocationNotice } from "@rime/api-types";

import { assertHex32, sameBytes } from "./bytes.ts";
import { onSuccess, type DbSource } from "./db.ts";
import { guardedTransact, type GuardedTx, type Writer } from "./gateway.ts";
import { isDeviceAccountRecord, isShareRecord, row } from "./records.ts";
import { META_KEYS, STORES, type FreeStoreName, type ShareRecord } from "./schema.ts";
import { readShare } from "./share-store.ts";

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
  w: GuardedTx,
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
    onSuccess(w.read(STORES.shares).get(pair), (slot) => {
      const expected = verified.get(pair);
      let found: ShareRecord | undefined;
      let readable = true;
      try {
        found = row(slot, isShareRecord, "share");
      } catch {
        readable = false;
      }
      if (found !== undefined && expected !== undefined && sameBytes(found.bytes, expected)) {
        w.remove(STORES.shares, pair);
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
  writer: Writer,
  pushDeviceKey: string,
  notice: RevocationNotice,
  verify: VerifySlot,
  /**
   * Extra writes that must commit with the deletion or not at all (the SW forgets the permission log here).
   * Called inside the same readwrite transaction, only when the notice is applied. Its store must be listed.
   */
  also?: { stores: readonly FreeStoreName[]; write(tx: IDBTransaction): void },
): Promise<RevocationOutcome> {
  const pairs = checkedPairs(pushDeviceKey, notice);
  const verified = await verifyCandidates(writer, pairs, verify);
  return guardedTransact<RevocationOutcome>(
    writer,
    [STORES.meta, STORES.deviceAccounts, STORES.shares, ...(also?.stores ?? [])],
    NOT_CURRENT,
    (w, done, fail) => {
      onSuccess(w.read(STORES.meta).get(META_KEYS.currentDeviceKey), (current) => {
        if (current !== pushDeviceKey || notice.device_key !== pushDeviceKey) {
          return;
        }
        onSuccess(w.read(STORES.deviceAccounts).get(pushDeviceKey), (value) => {
          try {
            const account = row(value, isDeviceAccountRecord, "device account");
            if (account !== undefined && account.accountId !== notice.account_id) {
              done({ applied: false, reason: "notice-mismatch" });
              return;
            }
            const finish = (deleted: string[], kept: string[]): void => {
              try {
                also?.write(w.alongside());
                done({ applied: true, deleted, kept });
              } catch (error) {
                fail(error);
              }
            };
            deleteVerifiedSlots(w, pairs, verified, finish);
          } catch (error) {
            fail(error);
          }
        });
      });
    },
  );
}
