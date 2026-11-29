import { assertHex32, assertHex33 } from "./bytes.ts";
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { writerState } from "./writer-source.ts";
import { STORES, type KnownShareRecord } from "./schema.ts";

/**
 * Appends a device verifying share D1 has seen for this account. Append only:
 * there is no way to change or remove an entry, and adding one again is a
 * no-op that keeps the first `recordedAt`.
 */
export async function appendKnownShare(
  source: DbSource,
  accountId: string,
  verifyingShare: string,
): Promise<void> {
  assertHex32(accountId, "account id");
  assertHex33(verifyingShare, "verifying share");
  await commit(
    source,
    writerState(source) === undefined ? "known-share" : "registration-known-share",
    (tx) => {
      const store = tx.objectStore(STORES.knownShares);
      onSuccess(store.count([accountId, verifyingShare]), (count) => {
        if (count === 0) {
          const record: KnownShareRecord = { accountId, verifyingShare, recordedAt: Date.now() };
          store.put(record);
        }
      });
    },
  );
}

/** Every verifying share recorded for the account, in a stable (sorted) order. */
export async function listKnownShares(source: DbSource, accountId: string): Promise<string[]> {
  assertHex32(accountId, "account id");
  const outcome = await transact<string[]>(
    source,
    [STORES.knownShares],
    "readonly",
    [],
    (tx, done) => {
      const range = IDBKeyRange.bound([accountId, ""], [accountId, "￿"]);
      onSuccess(tx.objectStore(STORES.knownShares).getAllKeys(range), (keys) => {
        done(
          keys.flatMap((key) => (Array.isArray(key) && typeof key[1] === "string" ? [key[1]] : [])),
        );
      });
    },
  );
  return outcome;
}
