import { onSuccess, transact, type DbSource } from "./db.ts";
import { jobDevice, jobFenceKey, sameJob, type JobWriter } from "./job-writer.ts";
import { STORES } from "./schema.ts";

/** How long the end of a run looks for another worker. After its cutoff a run has 3 s in all to release its lease. */
const FENCE_READ_MS = 1000;

/**
 * Whether another worker of this device took the job over: its fence row replaced the one of `writer`. The server gives
 * both the same lease, so a release by the older one would end the work of the other, and the app would wait for the
 * next delivery. Without a readable row the answer is no. If the other worker is dead, the lease runs out by itself.
 */
export async function jobTakenOver(
  db: DbSource,
  writer: JobWriter | undefined,
  job: string,
): Promise<boolean> {
  if (writer === undefined) return false;
  try {
    const ref = jobDevice(writer);
    if (ref?.account === undefined) return false;
    const key = jobFenceKey(ref, ref.account, job);
    return await transact<boolean>(
      db,
      [STORES.meta],
      "readonly",
      false,
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(STORES.meta).get(key), (fence) => {
          if (typeof fence !== "string") return;
          done(true);
          sameJob(tx, writer, ref, job, () => {
            done(false);
          });
        });
      },
      AbortSignal.timeout(FENCE_READ_MS),
    );
  } catch {
    return false;
  }
}
