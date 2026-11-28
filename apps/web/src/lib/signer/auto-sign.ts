import { STORES, transact, type DbSource } from "../storage/index.ts";
import { onSuccess } from "../storage/db.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { canReserveSignature, inSigningWindow } from "../sync/sign-window.ts";

type Reservation = { client: string; eventKind: number; reservedAt: number; job: string };

type Window = { lastSeen: number; entries: Reservation[] };

/** A strict transaction serializes every SW for this origin, account and device. */
export async function reserveLocalSignature(
  db: DbSource,
  partition: readonly [origin: string, account: string, device: string],
  request: Omit<Reservation, "reservedAt">,
  now: number,
): Promise<boolean> {
  if (!u64(now) || !hex(partition[2])) return false;
  try {
    return await transact(db, [STORES.permissionLog], "readwrite", false, (tx, done) => {
      const store = tx.objectStore(STORES.permissionLog);
      const key = [...partition, "auto-sign"];
      onSuccess(store.count([...partition, "revoked"]), (count) => {
        if (count !== 0) return;
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- this key is only written by this transaction
        const read: IDBRequest<Window | undefined> = store.get(key);
        onSuccess(read, (saved) => {
          if (saved !== undefined && now < saved.lastSeen) return;
          const entries = (saved?.entries ?? []).filter((entry) => inSigningWindow(entry, now));
          const exists = entries.some(({ job }) => job === request.job);
          const allowed =
            exists || canReserveSignature(entries, request.client, request.eventKind, now);
          if (allowed && !exists) entries.push({ ...request, reservedAt: now });
          store.put({ lastSeen: now, entries } satisfies Window, key);
          done(allowed);
        });
      });
    });
  } catch {
    return false;
  }
}
