/**
 * B1 (t442 option 5, t443 rework): no decision is offered before a readwrite of the main database is known to run.
 *
 * WebKit runs one readwrite at a time per database, from every client, and never times one out. When a frozen client
 * holds one, a decision's save waits forever while reads still work and the page looks healthy. Every decision
 * surface (the shared confirmation, the inline approval in the connect sheet, the API 1 confirmation) therefore keeps
 * its decision controls disabled until a tiny probe (`probeWithRows`) has committed:
 *
 * - `pending`: the first probe has not answered. Disabled, with no claim in the copy.
 * - `stalled`: the probe did not settle in about 2 s. Disabled, with the #182 notice (`READ_STALLED_NOTICE`).
 * - `rechecking`: a later probe committed. Still disabled and still the notice, until a read of the current state
 *   that started after the recovery has succeeded (`read()`/`confirmed()`), so a form read before the stall never
 *   becomes actionable.
 * - `ok`: decisions may be saved.
 *
 * A probe runs only while the page is visible (a hidden or freezing page starts no readwrite); a probe that timed out
 * is followed by the next one only once it has settled, at most `MAX_PROBES` in all. A probe that fails outright is
 * not a stall: the save itself then reports its failure.
 *
 * Residual: a probe (or a decision's save) already queued when the page freezes cannot be withdrawn; WebKit runs or
 * aborts it only when the holder releases the database.
 */
import type { Connection, WorkerDiagnostics } from "../storage/index.ts";
import { probeWithRows } from "./storage-stall.ts";

export type DecisionGuardState = "pending" | "stalled" | "rechecking" | "ok";

/** Probes per guard: the first, and one after each timed-out probe has settled. */
export const MAX_PROBES = 10;

interface Lifecycle {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** Settles once `doc` is visible (at once if it is), or when `signal` aborts. */
function visible(doc: Lifecycle, signal: AbortSignal): Promise<void> {
  if (doc.visibilityState === "visible" || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      if (doc.visibilityState !== "visible" && !signal.aborted) return;
      doc.removeEventListener("visibilitychange", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    doc.addEventListener("visibilitychange", done);
    signal.addEventListener("abort", done);
  });
}

export class DecisionGuard {
  state = $state<DecisionGuardState>("pending");
  #reads = 0;
  #okFrom = Number.POSITIVE_INFINITY;

  constructor(
    private readonly db: Connection,
    private readonly diagnostics?: Pick<WorkerDiagnostics, "local">,
    /** After a recovery: read the current state again (and call `confirmed` with that read's token). */
    private readonly reread?: () => void,
  ) {}

  /** No decision may start (and the controls are disabled). */
  get blocked(): boolean {
    return this.state !== "ok";
  }

  /** The #182 notice is due: the main database did not answer, and no read since its recovery has succeeded. */
  get stalled(): boolean {
    return this.state === "stalled" || this.state === "rechecking";
  }

  /** A read of the current state starts; pass the token to `confirmed` once it has succeeded. */
  read(): number {
    this.#reads += 1;
    return this.#reads;
  }

  /** The read `token` succeeded. After a recovery, the first read that started after it enables the decisions. */
  confirmed(token: number): void {
    if (this.state === "rechecking" && token >= this.#okFrom) this.state = "ok";
  }

  /** Start probing (visible only). Returns the stop: no probe starts after it and no state changes. */
  start(doc: Lifecycle = document): () => void {
    const stop = new AbortController();
    void this.run(doc, stop.signal);
    return () => {
      stop.abort();
    };
  }

  private async run(doc: Lifecycle, signal: AbortSignal): Promise<void> {
    for (let probes = 0; probes < MAX_PROBES; probes += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one probe at a time, each only while visible
      await visible(doc, signal);
      if (signal.aborted) return;
      // oxlint-disable-next-line eslint/no-await-in-loop -- the next probe waits for this one
      const probe = await probeWithRows(this.db, this.diagnostics);
      if (signal.aborted) return;
      if (probe.result !== "timeout") {
        if (probes === 0) this.state = "ok";
        else {
          this.state = "rechecking";
          this.#okFrom = this.#reads + 1;
          this.reread?.();
        }
        return;
      }
      this.state = "stalled";
      // oxlint-disable-next-line eslint/no-await-in-loop -- never a second probe queued behind the first
      await probe.settled;
      if (signal.aborted) return;
    }
  }
}
