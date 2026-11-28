import { onSuccess, transact, type DbSource } from "../storage/db.ts";
import { STORES } from "../storage/schema.ts";

const events = [
  "push",
  "resume",
  "replayed",
  "claim",
  "claim-failed",
  "ask",
  "pending",
  "decide",
  "lease-renew",
  "decided",
  "expired",
  "released",
  "held",
  "notification-failed",
  "mailbox-failed",
  "click",
  "click-invalid",
  "click-open",
  "click-focus",
  "click-focus-failed",
  "click-navigate",
  "click-navigate-failed",
  "click-message",
  "click-done",
  "click-failed",
] as const;
export type WorkerEvent = (typeof events)[number];
export type Diagnostic = { at: number; event: WorkerEvent; attempt: string; count?: number };
export const DIAGNOSTIC_LIMIT = 128;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export class WorkerDiagnostics {
  private readonly writes = new Set<Promise<void>>();

  constructor(private readonly db: DbSource) {}

  record(event: WorkerEvent, attempt: string): void {
    if (!events.includes(event) || typeof attempt !== "string" || !uuid.test(attempt)) return;
    const write = this.write({ at: Date.now(), event, attempt });
    this.writes.add(write);
    void write
      .catch(() => {})
      .finally(() => {
        this.writes.delete(write);
      });
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.writes);
  }

  read(): Promise<Diagnostic[]> {
    return transact<Diagnostic[]>(
      this.db,
      [STORES.workerDiagnostics],
      "readonly",
      [],
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(STORES.workerDiagnostics).get("events"), (value) => {
          done(eventsFromStore(value));
        });
      },
      AbortSignal.timeout(2000),
    );
  }

  private write(entry: Diagnostic): Promise<void> {
    return transact(
      this.db,
      [STORES.workerDiagnostics],
      "readwrite",
      undefined,
      (tx) => {
        const store = tx.objectStore(STORES.workerDiagnostics);
        onSuccess<unknown>(store.get("events"), (value) => {
          const rows = eventsFromStore(value);
          if (entry.event === "lease-renew") {
            const renew = rows.find(
              ({ event, attempt }) => event === entry.event && attempt === entry.attempt,
            );
            if (renew !== undefined) {
              renew.count = (renew.count ?? 1) + 1;
              store.put(rows, "events");
              return;
            }
            entry.count = 1;
          }
          store.put([...rows.slice(1 - DIAGNOSTIC_LIMIT), entry], "events");
        });
      },
      AbortSignal.timeout(2000),
    );
  }
}

function eventsFromStore(value: unknown): Diagnostic[] {
  // This store has one key, written exclusively by WorkerDiagnostics.write.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- local diagnostic row schema
  return Array.isArray(value) ? (value as Diagnostic[]) : [];
}
