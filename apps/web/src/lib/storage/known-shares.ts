import { assertHex32, assertHex33 } from "./bytes.ts";
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { sameActiveDevice, type CurrentDeviceRef } from "./current-device.ts";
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
  await commit(source, "registration-known-share", (tx) => {
    const store = tx.objectStore(STORES.knownShares);
    onSuccess(store.count([accountId, verifyingShare]), (count) => {
      if (count === 0) {
        const record: KnownShareRecord = { accountId, verifyingShare, recordedAt: Date.now() };
        store.put(record);
      }
    });
  });
}

/** Compare the whole authenticated observation against the latest local set. */
export function recordKnownShares(
  source: DbSource,
  accountId: string,
  observed: ReadonlySet<string>,
  ref?: CurrentDeviceRef,
): Promise<boolean> {
  assertHex32(accountId, "account id");
  const points = new Set(observed);
  for (const point of points) assertHex33(point, "verifying share");
  const registration = writerState(source) !== undefined;
  if (!registration && ref?.account !== accountId) return Promise.resolve(false);
  return write(
    source,
    registration ? "registration-known-share" : "known-share",
    false,
    (tx, done) => {
      const check = () => {
        const store = tx.objectStore(STORES.knownShares);
        const range = IDBKeyRange.bound([accountId, ""], [accountId, "￿"]);
        onSuccess(store.getAllKeys(range), (keys) => {
          const seen = new Set(keys.map((key) => (Array.isArray(key) ? key[1] : undefined)));
          if ([...seen].some((point) => typeof point !== "string" || !points.has(point))) return;
          for (const verifyingShare of points) {
            if (!seen.has(verifyingShare))
              store.add({
                accountId,
                verifyingShare,
                recordedAt: Date.now(),
              } satisfies KnownShareRecord);
          }
          done(true);
        });
      };
      if (registration) check();
      else if (ref !== undefined) sameActiveDevice(tx, source, ref, check);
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
