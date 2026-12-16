/**
 * B1 (t442 option 2): no IndexedDB work of this SW outlives its event, or is left queued when the event ends.
 *
 * WebKit runs one readwrite at a time per database and never times one out, and `abort()` does not free a queued
 * one. iOS may freeze a SW global as soon as its last event has ended. A transaction that global still has open or
 * queued then blocks every later readwrite of the database, from every client, until the process dies (t442 3a, 3b).
 *
 * - Every event that touches storage runs in a scope. The scope waits for the event's own promises without a bound
 *   (`event.waitUntil` holds the event for them anyway), and `live()` stays true meanwhile.
 * - Then it waits for the promises handed over with `adopt`: the work a race helper stopped waiting for (a
 *   notification journal call past its 100 ms, the loser of `within`, a job past its cutoff, a display that has not
 *   settled, a fence release), at most `DRAIN_MS`. Adopted work still unsettled then is dropped from the set, so later
 *   events do not each wait for it again. Only this wait is bounded (`result: "timeout"` in the end row).
 * - Last comes the main database, with no bound: as long as a transaction this realm opened there is still open or
 *   queued (the transaction census, read again after every wait), the event is not released. The browser then ends
 *   the SW for running too long rather than freezing a global with a queued main-database write. That ending the SW
 *   releases its connection (and so its queued transaction) is an assumption the device check has to confirm.
 * - `live()` is false once no event is in flight. Journal work that resumes then starts no new transaction (the next
 *   scan recovers it, as `cleanup()` does). The notification sweep timer never closes a job notice (whose close
 *   resumes the job): the next event's sweep does. Diagnostics rows are kept in memory and written by the next event.
 * - The scope writes the event's diagnostics rows in one transaction of the diagnostics database
 *   (`WorkerDiagnostics.persist`), with the `sw-event-start`/`sw-event-end` rows of the device check. The end row
 *   carries the main database's open transactions; if the event then has to wait for them, `sw-event-released`
 *   follows once they have settled. Events that open while an earlier one is held write no start/end rows: the first
 *   of them writes one `sw-event-held` row, and the released row counts them, so a long hold does not push the rows
 *   that started it out of the ring.
 */
import type { TransactionCensus } from "../storage/index.ts";
import type { WorkerDiagnostics } from "./diagnostics.ts";

/** How long a scope waits for adopted work after the event's own promises have settled. */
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

interface Closing {
  type: SwEventType;
  attempt: string;
  at: number;
  /** Settled transactions of the realm when the event opened. */
  before: number;
  /** Opened while an earlier event of this global was held for the main database: no start/end rows. */
  quiet: boolean;
}

export class EventScopes {
  private active = 0;
  private readonly adopted = new Set<Promise<void>>();
  /** Events now waiting for the main database's open transactions (after their end row). */
  private holding = 0;
  /** Events opened during the current hold (their rows are folded into one `sw-event-held` row). */
  private folded = 0;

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

  open(event: Pick<ExtendableEvent, "waitUntil">, type: SwEventType): EventScope {
    const { run, diagnostics, census } = this.options;
    const closing: Closing = {
      type,
      attempt: crypto.randomUUID(),
      at: Date.now(),
      before: census?.settled() ?? 0,
      quiet: this.holding > 0,
    };
    this.active += 1;
    if (closing.quiet) {
      // A held global keeps getting events (a page's tick every 5 s): one row for all of them, so the ring keeps the
      // rows of the event that started the hold.
      if (this.folded === 0)
        diagnostics.local("sw-event-held", {
          attempt: closing.attempt,
          at: closing.at,
          run,
          swEvent: type,
        });
      this.folded += 1;
    } else if (type !== "message")
      diagnostics.local("sw-event-start", {
        attempt: closing.attempt,
        at: closing.at,
        run,
        swEvent: type,
      });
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
        event.waitUntil(this.finish(pending, closing));
      },
    };
  }

  /**
   * The end of an event: its own work (no bound: `event.waitUntil` holds the event for it anyway, and `live()` stays
   * true meanwhile), then the adopted work (at most `DRAIN_MS`), the end row and the write of the rows, and last the
   * main database: the event is not released while a transaction of this realm is open or queued there.
   */
  private async finish(pending: Promise<unknown>[], closing: Closing): Promise<void> {
    const { run, diagnostics, census, database } = this.options;
    const { type, attempt, at, before, quiet } = closing;
    await settleAll(pending);
    const drained = await this.drainAdopted();
    const open = census?.open(database) ?? 0;
    const durationMs = Math.max(0, Date.now() - at);
    const notable = !drained || open > 0 || durationMs >= SLOW_MESSAGE_MS;
    if (!quiet && (type !== "message" || notable)) {
      if (type === "message")
        diagnostics.local("sw-event-start", { attempt, at, run, swEvent: type });
      diagnostics.local("sw-event-end", {
        attempt,
        run,
        swEvent: type,
        durationMs,
        count: Math.max(0, (census?.settled() ?? 0) - before),
        pending: open,
        result: drained ? "ok" : "timeout",
      });
    }
    // From here on this event starts no storage work but its own rows.
    this.active -= 1;
    await diagnostics.persist();
    if (census === undefined || census.open(database) === 0) return;
    // No bound (t443 rework 2): read the census again after every wait, also after the write of the rows.
    this.holding += 1;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a new transaction may open while we wait
      while (census.open(database) > 0) await census.idle(database);
    } finally {
      this.holding -= 1;
    }
    // The events folded into the `sw-event-held` row during this hold; the last held event ends the hold.
    const folded = this.folded;
    if (this.holding === 0) this.folded = 0;
    if (quiet) return;
    diagnostics.local("sw-event-released", {
      attempt,
      run,
      swEvent: type,
      durationMs: Math.max(0, Date.now() - at),
      count: folded,
    });
    await diagnostics.persist();
  }

  /**
   * Wait for the adopted work (also what it adopts meanwhile), at most the bound. False if the bound ran out first;
   * the adopted work waited for is then dropped (a main-database transaction of it is still waited for by the census).
   */
  private async drainAdopted(): Promise<boolean> {
    if (this.adopted.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, this.options.drainMs ?? DRAIN_MS);
    });
    try {
      while (this.adopted.size > 0) {
        const adopted = [...this.adopted];
        // oxlint-disable-next-line eslint/no-await-in-loop -- wait again for what the settled work adopted
        const settled = await Promise.race([Promise.allSettled(adopted).then(() => true), expired]);
        if (!settled) {
          for (const stale of adopted) this.adopted.delete(stale);
          return false;
        }
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Wait for every promise in `pending`, also those registered while waiting. Never rejects. */
async function settleAll(pending: Promise<unknown>[]): Promise<void> {
  for (let seen = -1; seen !== pending.length;) {
    seen = pending.length;
    // oxlint-disable-next-line eslint/no-await-in-loop -- wait again for what the settled work registered
    await Promise.allSettled(pending);
  }
}
