/**
 * B1 (t442 option 5, t443 rework): no decision is offered before a readwrite of the main database is known to run.
 *
 * WebKit runs one readwrite at a time per database, from every client, and never times one out. When a frozen client
 * holds one, a decision's save waits forever while reads still work and the page looks healthy. Every decision
 * surface (the shared confirmation, the inline approval in the connect sheet, the API 1 confirmation) therefore keeps
 * its decision controls disabled until a tiny probe (`probeMainDatabase`) has committed:
 *
 * - `pending`: the first probe has not answered. Disabled, with no claim in the copy.
 * - `stalled`: the probe did not settle in about 2 s. Disabled, with the #182 notice (`READ_STALLED_NOTICE`).
 * - `rechecking`: a later probe committed. Still disabled and still the notice, until a read of the current state
 *   that started after the recovery has succeeded (`read()`/`confirmed()`), so a form read before the stall never
 *   becomes actionable.
 * - `ok`: decisions may be saved.
 *
 * A probe runs only while the page is visible (a hidden or freezing page starts no readwrite). After a timed-out probe
 * the guard never gives up while the page stays open: the next probe starts once the previous one has settled and a
 * pause has passed since it started, 2 s at first and doubling up to 30 s, so a holder that outlasts any fixed budget
 * still enables the decisions once it releases. The schedule starts again from 2 s when the page becomes visible
 * again. A stalled probe ends with its timeout (t544: the storage layer waits for no event of a transaction that never
 * answered, and closes the connection), so after a release the next probe of the schedule finds the database, not
 * the stalled one. A probe that fails outright is not a stall: the save itself then reports its failure.
 *
 * Diagnostics rows only mark the changes of state, never each probe: the first probe's result (and, if it timed out,
 * its own end with the same `attempt`), and the probe that ended the stall with the number of probes (`count`).
 *
 * Residual: a probe (or a decision's save) already queued when the page freezes cannot be withdrawn until the page
 * runs again.
 */
import {
  probeMainDatabase,
  type Connection,
  type MainDbProbe,
  type WorkerDiagnostics,
} from "../storage/index.ts";

export type DecisionGuardState = "pending" | "stalled" | "rechecking" | "ok";

/** The pause from the start of a timed-out probe to the start of the next one: the first, and the longest. */
export const FIRST_PAUSE_MS = 2000;
export const MAX_PAUSE_MS = 30_000;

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

/**
 * Settles after `ms`, or early when `doc` becomes visible again after it was hidden, or when `signal` aborts. Resolves
 * whether the page was hidden at some point meanwhile (the schedule then starts again).
 */
function pause(doc: Lifecycle, signal: AbortSignal, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let hidden = doc.visibilityState !== "visible";
    const finish = (): void => {
      clearTimeout(timer);
      doc.removeEventListener("visibilitychange", changed);
      signal.removeEventListener("abort", finish);
      resolve(hidden);
    };
    const changed = (): void => {
      if (doc.visibilityState !== "visible") hidden = true;
      else if (hidden) finish();
    };
    const timer = setTimeout(finish, ms);
    doc.addEventListener("visibilitychange", changed);
    signal.addEventListener("abort", finish);
    if (signal.aborted) finish();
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
    let wait = FIRST_PAUSE_MS;
    for (let probes = 1; ; probes += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one probe at a time, each only while visible
      if (await this.hidden(doc, signal)) wait = FIRST_PAUSE_MS;
      if (signal.aborted) return;
      const started = Date.now();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the next probe waits for this one
      const probe = await probeMainDatabase(this.db);
      if (signal.aborted) return;
      if (probe.result !== "timeout") {
        this.answered(probe, probes);
        return;
      }
      if (this.state === "pending") this.stalledBy(probe);
      this.state = "stalled";
      // oxlint-disable-next-line eslint/no-await-in-loop -- never a second probe queued behind the first
      await probe.settled;
      if (signal.aborted) return;
      const rest = Math.max(0, wait - (Date.now() - started));
      // oxlint-disable-next-line eslint/no-await-in-loop -- the backoff between probes
      wait = (await pause(doc, signal, rest)) ? FIRST_PAUSE_MS : Math.min(wait * 2, MAX_PAUSE_MS);
    }
  }

  /** Wait until the page is visible; resolves whether it had to wait. */
  private async hidden(doc: Lifecycle, signal: AbortSignal): Promise<boolean> {
    if (doc.visibilityState === "visible") return false;
    await visible(doc, signal);
    return true;
  }

  /** A probe committed (or failed outright): the first enables the decisions, a later one ends the stall. */
  private answered(probe: MainDbProbe, probes: number): void {
    const row = {
      attempt: crypto.randomUUID(),
      op: "main-db-probe" as const,
      result: probe.result,
    };
    if (this.state === "pending") {
      this.diagnostics?.local("main-db-probe", { ...row, durationMs: probe.durationMs });
      this.state = "ok";
      return;
    }
    this.diagnostics?.local("main-db-probe", {
      ...row,
      durationMs: probe.durationMs,
      count: probes,
    });
    this.state = "rechecking";
    this.#okFrom = this.#reads + 1;
    this.reread?.();
  }

  /** The first probe timed out: its row now, and its own outcome once it settles. */
  private stalledBy(probe: MainDbProbe): void {
    const attempt = crypto.randomUUID();
    this.diagnostics?.local("main-db-probe", {
      attempt,
      op: "main-db-probe" as const,
      result: probe.result,
      durationMs: probe.durationMs,
    });
    void (async () => {
      const late = await probe.settled;
      this.diagnostics?.local("main-db-probe", { attempt, op: "main-db-probe", ...late });
    })();
  }
}
