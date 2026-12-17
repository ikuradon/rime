/**
 * B1 (t450): the main-database hold of one SW global, as its diagnostics rows see it.
 *
 * A hold is a transaction of this realm in the main database that has been stuck for `HOLD_MS`
 * (`TransactionCensus.heldSince`); a momentary wait is not one. Each hold has one `sw-event-held` row, rewritten
 * while it lasts (`pending` > 0 and `txs`, the open transactions by mode, store names and age; `durationMs` = age of
 * the hold) and when it ends (`pending` 0). A row that repeats
 * an event and job already written during the hold is only counted (`count` of the held row). Writing the rows is the
 * event scope's part (`event-scope.ts`).
 */
import { pendingField, type TransactionCensus } from "../storage/index.ts";
import type { Diagnostic, WorkerDiagnostics } from "./diagnostics.ts";

export type SwEventType = "push" | "notificationclick" | "message" | "activate";

/** A main-database transaction stuck this long is a hold. */
export const HOLD_MS = 3_000;

/** Rows never left out: the event rows of the scope, and each push's and tap's own. */
const UNFOLDED: ReadonlySet<Diagnostic["event"]> = new Set([
  "sw-event-start",
  "sw-event-end",
  "sw-event-released",
  "sw-event-held",
  "push",
  "push-received",
  "push-unrecognized",
  "push-done",
  "click",
  "notification-tapped",
]);

export interface Hold {
  attempt: string;
  /** When the oldest stuck transaction started. */
  since: number;
  /** The oldest event ending when the hold was seen (else the event that saw it). */
  swEvent: SwEventType;
  /** Events that opened during the hold. */
  folded: number;
  /** Rows left out as repeats of one (event and job) already written during the hold. */
  repeated: number;
  seen: Set<string>;
}

interface HoldOptions {
  run: string;
  diagnostics: Pick<WorkerDiagnostics<"worker">, "local" | "persist">;
  census?: TransactionCensus | undefined;
  database: string;
  holdMs?: number;
}

interface HoldListener {
  /** The oldest event whose end is not over. */
  oldest(): SwEventType | undefined;
  started(hold: Hold): void;
}

export class HoldTracker {
  current: Hold | undefined;

  constructor(
    private readonly options: HoldOptions,
    private readonly listener: HoldListener,
  ) {}

  /**
   * The hold as of now: starts one when a main-database transaction is stuck, ends it when none is. Its row is
   * rewritten on both changes; a new hold is also written to disk at once.
   */
  observe(detectedBy: SwEventType): Hold | undefined {
    const { census, database, diagnostics, holdMs } = this.options;
    const since = census?.heldSince(database, holdMs ?? HOLD_MS);
    if (this.current !== undefined) {
      if (since === undefined) {
        this.row(this.current, 0);
        this.current = undefined;
      }
    } else if (since !== undefined) {
      this.current = {
        attempt: crypto.randomUUID(),
        since,
        swEvent: this.listener.oldest() ?? detectedBy,
        folded: 0,
        repeated: 0,
        seen: new Set(),
      };
      this.listener.started(this.current);
      this.refresh();
      void diagnostics.persist();
    }
    return this.current;
  }

  /** Rewrite the row of the hold that lasts. */
  refresh(): void {
    const { census, database } = this.options;
    if (this.current !== undefined) this.row(this.current, census?.open(database) ?? 0);
  }

  /** Whether the row is to be written: during a hold, a repeat of a row (same event and job) is only counted. */
  keeps({ event, job }: Diagnostic): boolean {
    const hold = this.current;
    if (hold === undefined || UNFOLDED.has(event)) return true;
    const key = `${event} ${job ?? ""}`;
    if (!hold.seen.has(key)) {
      hold.seen.add(key);
      return true;
    }
    hold.repeated += 1;
    return false;
  }

  private row(hold: Hold, open: number): void {
    this.options.diagnostics.local("sw-event-held", {
      attempt: hold.attempt,
      at: hold.since,
      run: this.options.run,
      swEvent: hold.swEvent,
      count: hold.repeated,
      pending: open,
      // t480: which transactions are stuck (none once the hold has ended).
      ...pendingField(this.options.census, this.options.database, open),
      durationMs: Math.max(0, Date.now() - hold.since),
    });
  }
}
