import type { RevocationNotice } from "@rime/api-types";

import { assertHex32 } from "./bytes.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { isDeviceAccountRecord, isShareRecord, row } from "./records.ts";
import { META_KEYS, STORES } from "./schema.ts";

export type RevocationOutcome =
  | { applied: false; reason: "not-current-device-key" | "notice-mismatch" }
  /** `kept`: listed slots whose row was not that pair's share (left untouched). */
  | { applied: true; deleted: string[]; kept: string[] };

const NOT_CURRENT: RevocationOutcome = { applied: false, reason: "not-current-device-key" };

/**
 * Compare-and-delete for each listed slot, inside the caller's transaction:
 * read the slot and delete it only if the row really is that pair's share.
 * Anything else (another pair's row, a malformed row) is kept.
 */
function deleteMatchingSlots(
  shares: IDBObjectStore,
  pairs: readonly string[],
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
      let mine: boolean | undefined;
      try {
        const found = row(slot, isShareRecord, "share");
        mine = found === undefined ? undefined : found.pairId === pair;
      } catch {
        mine = false;
      }
      if (mine === true) {
        shares.delete(pair);
        deleted.push(pair);
      } else if (mine === false) {
        kept.push(pair);
      }
      settle();
    });
  }
}

/**
 * Applies an authenticated `RevocationNotice` (architecture 4.6). The caller
 * has already seen a push with `device_key` and fetched the notice with
 * `GET /v1/devices/self/revocation` signed by that key (U5/U7/U8 own the HTTP).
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
  pushDeviceKey: string,
  notice: RevocationNotice,
): Promise<RevocationOutcome> {
  assertHex32(pushDeviceKey, "push device key");
  assertHex32(notice.device_key, "notice device key");
  assertHex32(notice.account_id, "notice account id");
  const pairs = [...new Set(notice.revoked_pairs)];
  for (const pair of pairs) {
    assertHex32(pair, "revoked pair id");
  }
  const outcome = await transact<RevocationOutcome>(
    source,
    [STORES.meta, STORES.deviceAccounts, STORES.shares],
    "readwrite",
    NOT_CURRENT,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.meta).get(META_KEYS.currentDeviceKey), (current) => {
        if (current !== pushDeviceKey || notice.device_key !== pushDeviceKey) {
          return;
        }
        onSuccess(tx.objectStore(STORES.deviceAccounts).get(pushDeviceKey), (value) => {
          try {
            const account = row(value, isDeviceAccountRecord, "device account");
            if (account !== undefined && account.accountId !== notice.account_id) {
              done({ applied: false, reason: "notice-mismatch" });
              return;
            }
            deleteMatchingSlots(tx.objectStore(STORES.shares), pairs, (deleted, kept) => {
              done({ applied: true, deleted, kept });
            });
          } catch (error) {
            fail(error);
          }
        });
      });
    },
  );
  return outcome;
}
