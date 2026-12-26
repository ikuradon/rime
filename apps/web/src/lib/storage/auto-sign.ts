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
 * `limit`: ten were noted in the last minute, or the table is far ahead of the request. `none`: nothing was noted, for
 * any other reason (the write was not stored, the device or the job is not this worker's any more, the time is
 * unknown). It says nothing about the limit.
 */
type Reserved = "reserved" | "limit" | "none";

/**
 * How far the table may be ahead of a request, in seconds. The request takes its time before the write, which can wait
 * for as long as the work of a push may last (12 s), and the clocks of workers differ by a second or two. Further ahead,
 * a clock was wrong: nobody knows which places are free, so that is the limit until the time has caught up.
 */
const LATE_SECONDS = 15;

/**
 * Workers side by side have clocks of their own, and one can wait for its turn while another one notes a later second.
 * So the time of the table never goes back. A request counts everything since a minute before its own time, later
 * entries too: a clock that is ahead frees no place for the others.
 */
function admit(
  { lastSeen, entries }: Window,
  request: Omit<Reservation, "reservedAt">,
  now: number,
): { reserved: boolean; next: Window } {
  const at = Math.max(now, lastSeen);
  // The others may still count what this request does not.
  const kept = entries.filter((entry) => inSigningWindow(entry, at - LATE_SECONDS));
  const counted = kept.filter((entry) => inSigningWindow(entry, now));
  if (counted.some(({ job }) => job === request.job))
    return { reserved: true, next: { lastSeen: at, entries: kept } };
  const { client, eventKind } = request;
  const used = counted.map((entry) => ({
    client: entry.client,
    eventKind: entry.eventKind,
    reservedAt: at,
  }));
  const reserved = at - now <= LATE_SECONDS && canReserveSignature(used, client, eventKind, at);
  if (reserved) kept.push({ ...request, reservedAt: at });
  return { reserved, next: { lastSeen: at, entries: kept } };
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
              const { reserved, next } = admit(saved ?? { lastSeen: 0, entries: [] }, request, now);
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
