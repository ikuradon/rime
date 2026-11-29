import { onSuccess, transact, type DbSource } from "./db.ts";
import { parseReservation, readCurrent, RESERVATION, type Reservation } from "./ownership-rows.ts";
import { pairingKey } from "./pairing.ts";
import { isDeviceKeyRecord, row } from "./records.ts";
import { PROGRESS } from "./registration-progress.ts";
import { storageKey } from "./recovery-state.ts";
import { STORES } from "./schema.ts";
import type { Current } from "./writer-source.ts";

export interface RecipientReservation {
  kind: "join" | "recover";
  key: string;
}

export function recoveryBrowserKey(origin: string): string {
  return storageKey({ kind: "recovery-browser", origin });
}

export function readRecoveryReservation(
  tx: IDBTransaction,
  origin: string,
  { key, revision }: Current,
  reservation: Reservation | undefined,
  visit: (proof: "reserved" | "migrated" | null) => void,
): void {
  const reserved = reservation !== undefined;
  if (
    key === null ||
    (reserved
      ? reservation.origin !== origin || reservation.key !== key || reservation.kind !== "recover"
      : revision !== 0)
  ) {
    visit(null);
    return;
  }
  const meta = tx.objectStore(STORES.meta);
  onSuccess<unknown>(meta.get(recoveryBrowserKey(origin)), (value) => {
    if (
      typeof value !== "object" ||
      value === null ||
      Object.keys(value).length !== 1 ||
      !("deviceKey" in value) ||
      value.deviceKey !== key
    ) {
      visit(null);
    } else if (reserved) {
      visit("reserved");
    } else {
      readMigratedKey(tx, origin, key, visit);
    }
  });
}

function readMigratedKey(
  tx: IDBTransaction,
  origin: string,
  key: string,
  visit: (proof: "migrated" | null) => void,
): void {
  // v4 kept the marker after recovery as well. Only an unbound key can use the pre-supply path.
  const meta = tx.objectStore(STORES.meta);
  const requests = [
    meta.count(PROGRESS),
    meta.count(pairingKey(origin, key)),
    tx.objectStore(STORES.deviceAccounts).count(key),
  ];
  onSuccess<unknown>(tx.objectStore(STORES.deviceKeys).get(key), (value) => {
    const stored = row(value, isDeviceKeyRecord, "device key");
    visit(
      stored?.publicKey === key && requests.every((request) => request.result === 0)
        ? "migrated"
        : null,
    );
  });
}

/** Read a visible, cancellable recipient reservation for the selected device and origin. */
export function loadRecipientReservation(
  source: DbSource,
  origin: string,
): Promise<RecipientReservation | null> {
  return transact<RecipientReservation | null>(
    source,
    [STORES.meta, STORES.deviceKeys, STORES.deviceAccounts],
    "readonly",
    null,
    (tx, done) => {
      const meta = tx.objectStore(STORES.meta);
      readCurrent(meta, (current) => {
        onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
          const reservation = parseReservation(saved);
          if (
            reservation?.kind === "join" &&
            reservation.origin === origin &&
            reservation.key === current.key
          ) {
            done({ kind: "join", key: reservation.key });
          } else {
            readRecoveryReservation(tx, origin, current, reservation, (proof) => {
              if (proof !== null && current.key !== null)
                done({ kind: "recover", key: current.key });
            });
          }
        });
      });
    },
  );
}
