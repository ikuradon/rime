import { STORES } from "./schema.ts";
import type { DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { canReserveSignature, inSigningWindow } from "../sync/sign-window.ts";
import { sameActiveDevice } from "./current-device.ts";
import { jobDevice, jobSignal, sameJob, type JobWriter } from "./job-writer.ts";

type Reservation = { client: string; eventKind: number; reservedAt: number; job: string };

/** `since`: the table holds everything that was noted after this second. An older build does not write it. */
type Window = { lastSeen: number; entries: Reservation[]; since?: number };

/**
 * `limit`: ten others were noted in the last minute, or the table no longer holds all of that minute. `none`: nothing was
 * noted, for any other reason (the write was not stored, the device or the job is not this worker's any more, the time
 * is unknown). It says nothing about the limit.
 */
type Reserved = "reserved" | "limit" | "none";

/** The minute of the limit. An older build keeps just that. */
const MINUTE = 60;
/**
 * How long an entry is kept. A request takes its time before the write, which can wait for as long as the work of a push
 * may last (12 s), and the clocks of workers differ by a second or two. So a request may be 15 seconds behind the table.
 */
const KEPT = MINUTE + 15;

/**
 * Workers side by side have clocks of their own, and one can wait for its turn while another one notes a later second.
 * So the time of the table never goes back, and a request counts all others since a minute before its own time, later
 * ones too. If the table does not hold all of that minute, nobody knows which places are free.
 *
 * A job is noted once, at its latest check. The check right before the signature therefore counts for a whole minute,
 * however long ago the job was first noted.
 */
function admit(
  saved: Window | undefined,
  request: Omit<Reservation, "reservedAt">,
  now: number,
): { reserved: boolean; next: Window } {
  const lastSeen = Math.max(now, saved?.lastSeen ?? 0);
  const complete = saved === undefined ? 0 : (saved.since ?? saved.lastSeen - MINUTE);
  const since = Math.max(complete, lastSeen - KEPT);
  const kept = (saved?.entries ?? []).filter(({ reservedAt }) => reservedAt > since);
  const others = kept.filter(({ job }) => job !== request.job);
  const counted = others
    .filter((entry) => inSigningWindow(entry, now))
    .map(({ client, eventKind }) => ({ client, eventKind, reservedAt: lastSeen }));
  const reserved =
    now - MINUTE >= since &&
    canReserveSignature(counted, request.client, request.eventKind, lastSeen);
  const entries = reserved ? [...others, { ...request, reservedAt: lastSeen }] : kept;
  return { reserved, next: { lastSeen, entries, since } };
}

/** A strict transaction serializes every SW for this origin, account and device. */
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
              const { reserved, next } = admit(saved, request, now);
              store.put(next, key);
              done(reserved ? "reserved" : "limit");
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
