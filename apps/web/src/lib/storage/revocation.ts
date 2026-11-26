import type { RevocationNotice } from "@rime/api-types";

import { assertHex32 } from "./bytes.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { isDeviceAccountRecord, row } from "./records.ts";
import { META_KEYS, STORES } from "./schema.ts";

export type RevocationOutcome =
  | { applied: false; reason: "not-current-device-key" | "notice-mismatch" }
  | { applied: true; deleted: string[] };

const NOT_CURRENT: RevocationOutcome = { applied: false, reason: "not-current-device-key" };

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
            const shares = tx.objectStore(STORES.shares);
            for (const pair of pairs) {
              shares.delete(pair);
            }
            done({ applied: true, deleted: pairs });
          } catch (error) {
            fail(error);
          }
        });
      });
    },
  );
  return outcome;
}
