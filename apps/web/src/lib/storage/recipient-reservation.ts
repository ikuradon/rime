import { onSuccess, transact, type DbSource } from "./db.ts";
import { parseReservation, readCurrent, RESERVATION } from "./ownership-rows.ts";
import { storageKey } from "./recovery-state.ts";
import { STORES } from "./schema.ts";

export interface RecipientReservation {
  kind: "join" | "recover";
  key: string;
}

export function recoveryBrowserKey(origin: string): string {
  return storageKey({ kind: "recovery-browser", origin });
}

export function readRecoveryBrowser(
  meta: IDBObjectStore,
  origin: string,
  key: string,
  visit: (matches: boolean) => void,
): void {
  onSuccess<unknown>(meta.get(recoveryBrowserKey(origin)), (value) => {
    // This marker has one field. A different or unknown row must survive cancellation.
    visit(
      typeof value === "object" &&
        value !== null &&
        Object.keys(value).length === 1 &&
        "deviceKey" in value &&
        value.deviceKey === key,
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
    [STORES.meta],
    "readonly",
    null,
    (tx, done) => {
      const meta = tx.objectStore(STORES.meta);
      readCurrent(meta, (current) => {
        onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
          const reservation = parseReservation(saved);
          if (reservation?.origin !== origin || reservation.key !== current.key) return;
          if (reservation.kind === "join") done({ kind: "join", key: reservation.key });
          if (reservation.kind === "recover")
            readRecoveryBrowser(meta, origin, reservation.key, (matches) => {
              if (matches) done({ kind: "recover", key: reservation.key });
            });
        });
      });
    },
  );
}
