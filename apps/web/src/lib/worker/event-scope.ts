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
 *   (`WorkerDiagnostics.persist`), with the `sw-event-start`/`sw-event-end` rows of the device check. While an event is
 *   not over after `PERSIST_MS`, the rows so far are also written every `PERSIST_MS` (the diagnostics database only),
 *   so an SW that iOS ends while it holds an event leaves them (a message event's start row is then due as well).
 * - The end row carries the main database's open transactions (`pending`, and `txs`: up to five of them, oldest first,
 *   each with its mode, store names and age); if the event then has to wait for them, `sw-event-released` follows once
 *   they have settled.
 * - A hold is a main-database transaction of this realm that has been stuck for `HOLD_MS` (see
 *   `TransactionCensus.heldSince`); a momentary wait is not one. Each hold has one `sw-event-held` row, rewritten
 *   while it lasts (`pending` > 0, `durationMs` = age of the hold) and when it ends (`pending` 0). Events that open
 *   during a hold write no start/end rows (a push writes both once it is released), and a row that repeats an event
 *   and job already written during the hold is only counted (`count` of the held row), so a long hold does not push
 *   the rows that started it out of the ring. The released row counts the events that opened during the hold.
 */
import { pendingField, type TransactionCensus } from "../storage/index.ts";
import type { WorkerDiagnostics } from "./diagnostics.ts";
import { HoldTracker, type Hold, type SwEventType } from "./event-hold.ts";

export type { SwEventType } from "./event-hold.ts";

/** How long a scope waits for adopted work after the event's own promises have settled. */
export const DRAIN_MS = 20_000;
/** While an event is not over, its rows so far are written this often. */
export const PERSIST_MS = 3_000;
/** A message event gets `sw-event` rows only when it was this slow or left something open. */
const SLOW_MESSAGE_MS = 2_000;

export interface EventScope {
  /** Like `event.waitUntil`, and the scope waits for it before it ends. */
  waitUntil(promise: Promise<unknown>): void;
  /** No more work will be registered by the listener: end the event once all of it has settled. */
  close(): void;
}

interface EventScopesOptions {
  run: string;
  diagnostics: Pick<WorkerDiagnostics<"worker">, "local" | "persist"> &
    Partial<Pick<WorkerDiagnostics<"worker">, "keepWhen">>;
  census?: TransactionCensus | undefined;
  /** The main database (the one whose open transactions the rows report). */
  database: string;
  drainMs?: number;
  persistMs?: number;
  holdMs?: number;
}

const ignore = (): void => {};

interface Closing {
  type: SwEventType;
  attempt: string;
  at: number;
  /** Settled transactions of the realm when the event opened. */
  before: number;
  /** Opened during a hold: no start/end rows while it lasts. */
  quiet: boolean;
  /** Its start row is written. */
  started: boolean;
  /** The latest hold seen while the event was ending (its released row counts that hold's events). */
  hold?: Hold | undefined;
}

export class EventScopes {
  private active = 0;
  private readonly adopted = new Set<Promise<void>>();
  /** Events whose end is not over, oldest first. */
  private readonly ending = new Set<Closing>();
  /** Writes the rows periodically while an event is ending. */
  private ticker: ReturnType<typeof setInterval> | undefined;
  private readonly holds: HoldTracker;

  constructor(private readonly options: EventScopesOptions) {
    this.holds = new HoldTracker(options, {
      oldest: () => this.ending.values().next().value?.type,
      started: (hold) => {
        for (const closing of this.ending) closing.hold = hold;
      },
    });
    options.diagnostics.keepWhen?.((row) => this.holds.keeps(row));
  }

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
    const hold = this.holds.observe(type);
    const closing: Closing = {
      type,
      attempt: crypto.randomUUID(),
      at: Date.now(),
      before: census?.settled() ?? 0,
      quiet: hold !== undefined,
      started: false,
    };
    this.active += 1;
    if (hold !== undefined) {
      hold.folded += 1;
      // At once: the SW may be ended at any time during a hold.
      void diagnostics.persist();
    } else if (type !== "message") {
      diagnostics.local("sw-event-start", {
        attempt: closing.attempt,
        at: closing.at,
        run,
        swEvent: type,
      });
      closing.started = true;
    }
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
   * main database: the event is not released while a transaction of this realm is open or queued there. Meanwhile the
   * rows so far are written periodically.
   */
  private async finish(pending: Promise<unknown>[], closing: Closing): Promise<void> {
    this.ending.add(closing);
    closing.hold = this.holds.current;
    this.ticker ??= setInterval(() => {
      this.tick();
    }, this.options.persistMs ?? PERSIST_MS);
    try {
      await this.end(pending, closing);
    } finally {
      this.ending.delete(closing);
      if (this.ending.size === 0) {
        clearInterval(this.ticker);
        this.ticker = undefined;
      }
    }
  }

  private async end(pending: Promise<unknown>[], closing: Closing): Promise<void> {
    const { diagnostics, census, database } = this.options;
    const { type, quiet, at } = closing;
    await settleAll(pending);
    const drained = await this.drainAdopted();
    const open = census?.open(database) ?? 0;
    this.holds.observe(type);
    const notable = !drained || open > 0 || Date.now() - at >= SLOW_MESSAGE_MS;
    if (!quiet && (type !== "message" || notable || closing.started))
      this.endRows(closing, drained, open);
    // From here on this event starts no storage work but its own rows.
    this.active -= 1;
    await diagnostics.persist();
    let waited = open > 0;
    if (census !== undefined) {
      // No bound (t443 rework 2): read the census again after every wait, also after the write of the rows.
      while (census.open(database) > 0) {
        waited = true;
        // oxlint-disable-next-line eslint/no-await-in-loop -- a new transaction may open while we wait
        await census.idle(database);
      }
    }
    this.holds.observe(type);
    if (quiet) {
      // The ticks of a hold leave nothing; a push that arrived during it is accounted for once it is released.
      if (type === "push") this.endRows(closing, drained, census?.open(database) ?? 0);
    } else if (waited) {
      diagnostics.local("sw-event-released", {
        attempt: closing.attempt,
        run: this.options.run,
        swEvent: type,
        durationMs: Math.max(0, Date.now() - at),
        count: closing.hold?.folded ?? 0,
      });
    }
    await diagnostics.persist();
  }

  /** The end row, after the start row if it is not written yet. */
  private endRows(closing: Closing, drained: boolean, open: number): void {
    const { run, diagnostics, census, database } = this.options;
    const { type, attempt, at, before } = closing;
    this.startRow(closing);
    diagnostics.local("sw-event-end", {
      attempt,
      run,
      swEvent: type,
      durationMs: Math.max(0, Date.now() - at),
      count: Math.max(0, (census?.settled() ?? 0) - before),
      pending: open,
      // t480: which main-database transactions the event leaves open.
      ...pendingField(census, database, open),
      result: drained ? "ok" : "timeout",
    });
  }

  private startRow(closing: Closing): void {
    if (closing.started) return;
    closing.started = true;
    const { attempt, at, type } = closing;
    this.options.diagnostics.local("sw-event-start", {
      attempt,
      at,
      run: this.options.run,
      swEvent: type,
    });
  }

  /** Some event is not over after a while: put what is known so far on disk (the diagnostics database only). */
  private tick(): void {
    for (const closing of this.ending) {
      this.holds.observe(closing.type);
      if (!closing.quiet && Date.now() - closing.at >= SLOW_MESSAGE_MS) this.startRow(closing);
    }
    this.holds.refresh();
    void this.options.diagnostics.persist();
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
