import { STORES } from "./schema.ts";
import type { DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { canReserveSignature, inSigningWindow } from "../sync/sign-window.ts";
import { sameActiveDevice } from "./current-device.ts";
import { jobDevice, jobSignal, sameJob, type JobWriter } from "./job-writer.ts";

type Reservation = { client: string; eventKind: number; reservedAt: number; job: string };

type Window = { lastSeen: number; entries: Reservation[] };

/**
 * `limit`: ten were noted in the last minute. `none`: nothing was noted, for any other reason (the write was not stored,
 * the device or the job is not this worker's any more, the time is unknown). It says nothing about the limit.
 */
type Reserved = "reserved" | "limit" | "none";

/**
 * A strict transaction serializes every SW for this origin, account and device. Workers side by side have clocks of
 * their own, and one can wait for its turn while another one notes a later second. So the time of the table never goes
 * back: a request is judged and noted at the newest time that any of them has seen.
 */
export async function reserveLocalSignature(
  db: DbSource,
  partition: readonly [origin: string, account: string, device: string],
  request: Omit<Reservation, "reservedAt">,
  now: number,
  writer?: JobWriter,
): Promise<Reserved> {
  if (!u64(now) || !hex(partition[2]) || writer === undefined) return "none";
  try {
    const ref = jobDevice(writer);
    if (
      !ref ||
      ref.origin !== partition[0] ||
      ref.account !== partition[1] ||
      ref.key !== partition[2]
    )
      return "none";
    return await write<Reserved>(
      db,
      "permission-log",
      "none",
      (tx, done) => {
        const store = tx.objectStore(STORES.permissionLog);
        const key = [...partition, "auto-sign"];
        sameActiveDevice(tx, db, ref, () => {
          sameJob(tx, writer, ref, request.job, () => {
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- this key is only written by this transaction
            const read: IDBRequest<Window | undefined> = store.get(key);
            onSuccess(read, (saved) => {
              const at = Math.max(now, saved?.lastSeen ?? 0);
              const entries = (saved?.entries ?? []).filter((entry) => inSigningWindow(entry, at));
              const exists = entries.some(({ job }) => job === request.job);
              const allowed =
                exists || canReserveSignature(entries, request.client, request.eventKind, at);
              if (allowed && !exists) entries.push({ ...request, reservedAt: at });
              store.put({ lastSeen: at, entries } satisfies Window, key);
              done(allowed ? "reserved" : "limit");
            });
          });
        });
      },
      jobSignal(writer),
    );
  } catch {
    return "none";
  }
}
