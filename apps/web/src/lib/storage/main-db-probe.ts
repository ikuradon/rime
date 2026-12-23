/**
 * B1 (t442 option 5): does the main database still run a readwrite?
 *
 * WebKit runs one readwrite at a time per database, from every client, and never times one out. When a frozen client
 * holds one, every later readwrite (a decision, a bunker secret) waits forever, while reads still work and the page
 * looks healthy. A tiny readwrite of a dedicated key (in the main database's diagnostics store, not the ring) tells
 * the page before it offers buttons that cannot save.
 *
 * The probe settles on the interactive bound (`settleOnStall`, 2 s). A stalled probe is still asked to abort, and its
 * own outcome is reported through `settled`: at once if it never had an answer (t544), later if it was committing.
 * Outside the sync-rules validation closure.
 */
import type { Connection } from "./connection.ts";
import { write } from "./db.ts";
import { STORES } from "./schema.ts";
import { isStorageStalled, settleOnStall } from "./stall.ts";

export const MAIN_DB_PROBE_KEY = "main-db-probe";

export interface MainDbProbe {
  result: "ok" | "failed" | "timeout";
  durationMs: number;
  /** The probe's own outcome, also after a timeout: when it finally committed or failed. Never rejects. */
  settled: Promise<{ result: "ok" | "failed"; durationMs: number }>;
}

export async function probeMainDatabase(db: Connection): Promise<MainDbProbe> {
  const started = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - started);
  const underlying = Promise.withResolvers<void>();
  const settled = underlying.promise.then(
    () => ({ result: "ok" as const, durationMs: elapsed() }),
    () => ({ result: "failed" as const, durationMs: elapsed() }),
  );
  try {
    await settleOnStall("main-db-probe", (signal) => {
      const work = (async () => {
        await write(
          db,
          "diagnostics",
          undefined,
          (tx) => {
            tx.objectStore(STORES.workerDiagnostics).put(started, MAIN_DB_PROBE_KEY);
          },
          signal,
        );
      })();
      work.then(underlying.resolve, underlying.reject);
      return work;
    });
    return { result: "ok", durationMs: elapsed(), settled };
  } catch (error) {
    // After a timeout the transaction may still be committing: `settled` follows it.
    return {
      result: isStorageStalled(error) ? "timeout" : "failed",
      durationMs: elapsed(),
      settled,
    };
  }
}
