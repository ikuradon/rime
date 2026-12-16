/**
 * B1 (t442 option 2): no IndexedDB work of this SW outlives its event, or is left queued when the event ends.
 *
 * WebKit runs one readwrite at a time per database and never times one out, and `abort()` does not free a queued
 * one. iOS may freeze a SW global as soon as its last event has ended. A transaction that global still has open or
 * queued then blocks every later readwrite of the database, from every client, until the process dies (t442 3a, 3b).
 *
 * - Every event that touches storage runs in a scope. The scope keeps the event alive until the promises it was
 *   given have settled, and also every promise handed over with `adopt`: the work a race helper stopped waiting for
 *   (a notification journal call past its 100 ms, the loser of `within`, a job past its cutoff, a display that has not
 *   settled, a fence release). The scope waits for them at most `DRAIN_MS` more. Adopted work still unsettled then is
 *   dropped from the set, so later events do not each wait for it again.
 * - The bound does not cover the main database: as long as a transaction this realm opened there is still open or
 *   queued (the transaction census), the event is not released, however long that takes. The browser then ends the
 *   SW for running too long rather than freezing a global with a queued main-database write. That ending the SW
 *   releases its connection (and so its queued transaction) is an assumption the device check has to confirm.
 * - `live()` is false once no event is in flight. Journal work that resumes then starts no new transaction (the next
 *   scan recovers it, as `cleanup()` does), and the notification cleanup timer leaves the resume of a job to the
 *   next event. Diagnostics rows are kept in memory and written by the next event.
 * - Last, the scope writes the event's diagnostics rows in one transaction of the diagnostics database
 *   (`WorkerDiagnostics.persist`), with the `sw-event-start`/`sw-event-end` rows of the device check. The end row
 *   carries the main database's open transactions; when that is not zero, a `sw-event-released` row follows once they
 *   have settled.
 */
import type { TransactionCensus } from "../storage/index.ts";
import type { WorkerDiagnostics } from "./diagnostics.ts";

/** How long a scope waits for adopted work after its own promises have settled. */
export const DRAIN_MS = 20_000;
/** A message event gets `sw-event` rows only when it was this slow or left something open. */
const SLOW_MESSAGE_MS = 2_000;

export type SwEventType = "push" | "notificationclick" | "message" | "activate";

export interface EventScope {
  /** Like `event.waitUntil`, and the scope waits for it before it ends. */
  waitUntil(promise: Promise<unknown>): void;
  /** No more work will be registered by the listener: end the event once all of it has settled. */
  close(): void;
}

interface EventScopesOptions {
  run: string;
  diagnostics: Pick<WorkerDiagnostics<"worker">, "local" | "persist">;
  census?: TransactionCensus | undefined;
  /** The main database (the one whose open transactions the rows report). */
  database: string;
  drainMs?: number;
}

const ignore = (): void => {};

export class EventScopes {
  private active = 0;
  private readonly adopted = new Set<Promise<void>>();

  constructor(private readonly options: EventScopesOptions) {}

  /** Whether an event of this SW global is in flight (new storage work may start). */
  readonly live = (): boolean => this.active > 0;

  /** Keep `pending` inside every event in flight, and the next one if none is. Never rejects. */
  readonly adopt = (pending: Promise<unknown>): void => {
    const settled = pending.then(ignore, ignore);
    this.adopted.add(settled);
    void settled.then(() => this.adopted.delete(settled));
  };

  /** Adopted work that has not settled yet. */
  outstanding(): number {
    return this.adopted.size;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one event's lifetime: start row, waits, end row, write
  open(event: Pick<ExtendableEvent, "waitUntil">, type: SwEventType): EventScope {
    const { run, diagnostics, census, database } = this.options;
    const attempt = crypto.randomUUID();
    const at = Date.now();
    const before = census?.settled() ?? 0;
    const rows = type !== "message";
    this.active += 1;
    if (rows) diagnostics.local("sw-event-start", { attempt, at, run, swEvent: type });
    const pending: Promise<unknown>[] = [];
    let closed = false;
    return {
      waitUntil(promise) {
        pending.push(promise);
        event.waitUntil(promise);
      },
      close: () => {
        if (closed) return;
        closed = true;
        event.waitUntil(
          (async () => {
            const drained = await this.drain(pending);
            const open = census?.open(database) ?? 0;
            const durationMs = Math.max(0, Date.now() - at);
            const notable = !drained || open > 0 || durationMs >= SLOW_MESSAGE_MS;
            if (!rows && notable)
              diagnostics.local("sw-event-start", { attempt, at, run, swEvent: type });
            if (rows || notable)
              diagnostics.local("sw-event-end", {
                attempt,
                run,
                swEvent: type,
                durationMs,
                count: Math.max(0, (census?.settled() ?? 0) - before),
                pending: open,
                result: drained ? "ok" : "timeout",
              });
            // From here on this event starts no storage work but its own rows.
            this.active -= 1;
            await diagnostics.persist();
            if (open === 0 || census === undefined) return;
            // No bound here (t443 rework): the event holds the SW while the main database has its transaction.
            await census.idle(database);
            diagnostics.local("sw-event-released", {
              attempt,
              run,
              swEvent: type,
              durationMs: Math.max(0, Date.now() - at),
            });
            await diagnostics.persist();
          })(),
        );
      },
    };
  }

  /**
   * Wait for `pending` and the adopted work (also what they adopt meanwhile). False if the bound ran out first; the
   * adopted work waited for is then dropped (a main-database transaction of it is still waited for by the census).
   */
  private async drain(pending: Promise<unknown>[]): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, this.options.drainMs ?? DRAIN_MS);
    });
    try {
      for (;;) {
        const registered = pending.length;
        const adopted = [...this.adopted];
        const waiting = [...pending, ...adopted];
        // oxlint-disable-next-line eslint/no-await-in-loop -- wait again for what the settled work registered
        const settled = await Promise.race([Promise.allSettled(waiting).then(() => true), expired]);
        if (!settled) {
          for (const stale of adopted) this.adopted.delete(stale);
          return false;
        }
        if (pending.length === registered && this.adopted.size === 0) return true;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
