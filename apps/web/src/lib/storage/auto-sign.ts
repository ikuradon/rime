import { STORES } from "./schema.ts";
import type { DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { canReserveSignature, inSigningWindow } from "../sync/sign-window.ts";
import { sameActiveDevice } from "./current-device.ts";
import { jobDevice, jobSignal, sameJob, type JobWriter } from "./job-writer.ts";

type Reservation = { client: string; eventKind: number; reservedAt: number; job: string };

type Window = { lastSeen: number; entries: Reservation[] };

/** A strict transaction serializes every SW for this origin, account and device. */
export async function reserveLocalSignature(
  db: DbSource,
  partition: readonly [origin: string, account: string, device: string],
  request: Omit<Reservation, "reservedAt">,
  now: number,
  writer?: JobWriter,
): Promise<boolean> {
  if (!u64(now) || !hex(partition[2]) || writer === undefined) return false;
  try {
    const ref = jobDevice(writer);
    if (
      !ref ||
      ref.origin !== partition[0] ||
      ref.account !== partition[1] ||
      ref.key !== partition[2]
    )
      return false;
    return await write(
      db,
      "permission-log",
      false,
      (tx, done) => {
        const store = tx.objectStore(STORES.permissionLog);
        const key = [...partition, "auto-sign"];
        sameActiveDevice(tx, db, ref, () => {
          sameJob(tx, writer, ref, request.job, () => {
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
      },
      jobSignal(writer),
    );
  } catch {
    return false;
  }
}
