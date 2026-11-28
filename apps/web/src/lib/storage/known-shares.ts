import { assertHex32, assertHex33 } from "./bytes.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { guardedCommit, type Writer } from "./gateway.ts";
import { STORES, type KnownShareRecord } from "./schema.ts";

/**
 * Appends a device verifying share D1 has seen for this account. Append only:
 * there is no way to change or remove an entry, and adding one again is a
 * no-op that keeps the first `recordedAt`.
 */
export async function appendKnownShare(
  writer: Writer,
  accountId: string,
  verifyingShare: string,
): Promise<void> {
  assertHex32(accountId, "account id");
  assertHex33(verifyingShare, "verifying share");
  await guardedCommit(writer, [STORES.knownShares], (w) => {
    onSuccess(w.read(STORES.knownShares).count([accountId, verifyingShare]), (count) => {
      if (count === 0) {
        const record: KnownShareRecord = { accountId, verifyingShare, recordedAt: Date.now() };
        w.write(STORES.knownShares, record);
      }
    });
  });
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
