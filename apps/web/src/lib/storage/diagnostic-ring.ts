// oxlint-disable eslint/max-lines -- one queue owns the rows from their first try to the page's last turn
/**
 * B1 (t442 option 1): the diagnostics ring lives in its own database.
 *
 * WebKit runs one readwrite at a time per database across all clients, never times one out, and does not free a
 * queued one on `abort()`. The ring was the busiest cross-process readwrite of the main database (a read-modify-write
 * of up to 128 rows per row, from the page and from every SW global), so one frozen client in the middle of a ring
 * write could block every later readwrite of the main database, the decision included. In `rime-diagnostics` a stuck
 * ring write can only stall diagnostics.
 *
 * Rows are batched: one ring transaction carries every row buffered so far.
 * - SW (`worker` mode): rows stay in memory until the event scope persists them at the end of the event, inside its
 *   `waitUntil` (`lib/worker/event-scope.ts`). Nothing writes between events.
 * - Page: at most one write per idle tick, and none while the document is hidden, being hidden (`pagehide`) or
 *   frozen. Rows of those moments wait in memory and are written once the page is visible and idle again.
 *
 * Existing rows in the main database are not migrated (diagnostics only): the ring starts fresh, and nothing reads or
 * writes the old ring. Outside the sync-rules validation closure.
 */
import { Connection } from "./connection.ts";
import { onSuccess, transact, write } from "./db.ts";
import { STORES } from "./schema.ts";
import { addDiagnostic, DIAGNOSTIC_LIMIT, eventsFromStore, trimRows } from "./diagnostic-rows.ts";
import { trackRingWrite, type Bounded, type RingWriteResult } from "./diagnostic-failures.ts";
import type { Diagnostic } from "./diagnostics.ts";

export const DIAGNOSTICS_DB_NAME = "rime-diagnostics";

const rings = new WeakMap<Connection, Connection>();

/** The diagnostics database next to the main connection `main` (one connection per main connection). */
export function diagnosticsDatabase(main: Connection): Connection {
  let ring = rings.get(main);
  if (ring === undefined) {
    ring = new Connection({ name: DIAGNOSTICS_DB_NAME });
    rings.set(main, ring);
  }
  return ring;
}

/** Use `ring` as the diagnostics database of `main` (tests and the storage fixtures). */
export function useDiagnosticsDatabase(main: Connection, ring: Connection): void {
  rings.set(main, ring);
}

/** `dropped`: the buffer overflowed before the row could be written (it would have left the ring anyway). */
export type QueuedResult = RingWriteResult | "dropped";

interface Queued {
  entry: Diagnostic;
  settle: (result: QueuedResult) => void;
}

interface PageLifecycle {
  /** The document may not write now (hidden, being hidden or frozen). */
  hiding(): boolean;
  /** Call `wake` once the document can write again. */
  onWake(wake: () => void): void;
}

const IDLE_TIMEOUT_MS = 1000;
/**
 * Rows kept in memory before the oldest are dropped (a page hidden for long, a SW with no event). Larger than the
 * ring, because repeated rows (`lease-renew`, the confirmation samples) fold into one.
 */
const BUFFER_LIMIT = DIAGNOSTIC_LIMIT * 4;
const IDLE_FALLBACK_MS = 100;

/** One queue per diagnostics database and mode: its rows are written together. */
export class RingQueue {
  private buffer: Queued[] = [];
  private inFlight = 0;
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;
  private readonly lifecycle: PageLifecycle | undefined;

  constructor(
    private readonly ring: Connection,
    private readonly mode: "page" | "worker",
    private readonly bounded: Bounded,
  ) {
    this.lifecycle = mode === "page" ? pageLifecycle() : undefined;
  }

  add(entry: Diagnostic): Promise<QueuedResult> {
    const { promise, resolve } = Promise.withResolvers<QueuedResult>();
    this.buffer.push({ entry, settle: resolve });
    for (const dropped of this.buffer.splice(0, Math.max(0, this.buffer.length - BUFFER_LIMIT)))
      dropped.settle("dropped");
    if (this.mode === "page") this.schedule();
    return promise;
  }

  /** Rows buffered or being written. */
  pending(): number {
    return this.buffer.length + this.inFlight;
  }

  /** Wait for the writes already started. Starts none. */
  async settled(): Promise<void> {
    await this.chain;
  }

  /**
   * Write the buffered rows now in one transaction (after any write in progress), and wait for it. A page that may
   * not write keeps them for later: checked when the batch actually starts (the page may hide while an earlier batch
   * is still being written).
   */
  persist(): Promise<void> {
    this.chain = this.chain.then(() => this.nextBatch());
    return this.chain;
  }

  /**
   * The page's bound, which also starts no transaction while the page is hiding: the failure count's write (also one
   * that follows a late ring write) waits until the page is visible again.
   */
  private readonly writable: Bounded = async (work) => {
    const { lifecycle } = this;
    if (lifecycle?.hiding() === true)
      await new Promise<void>((resolve) => {
        lifecycle.onWake(resolve);
      });
    return this.bounded(work);
  };

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    idle(() => {
      this.scheduled = false;
      void this.persist();
    });
  }

  /** The next batch, unless the page is hiding by now (it may have hidden while an earlier batch was written). */
  private async nextBatch(): Promise<void> {
    if (this.lifecycle?.hiding() === true) this.wakeLater();
    else await this.writeBuffered();
  }

  private readonly wake = (): void => {
    if (this.buffer.length > 0) this.schedule();
  };

  private wakeLater(): void {
    this.lifecycle?.onWake(this.wake);
  }

  private async writeBuffered(): Promise<void> {
    const batch = this.buffer.splice(0);
    if (batch.length === 0) return;
    this.inFlight += batch.length;
    const last = batch.at(-1);
    let result: RingWriteResult = "failed";
    try {
      result = await trackRingWrite(
        this.ring,
        `${last?.entry.event}:${last?.entry.attempt}:${last?.entry.at}:${crypto.randomUUID()}`,
        last?.entry.event ?? "",
        this.writable,
        (signal) => this.write(batch, signal),
        batch.length,
      );
    } catch {
      // trackRingWrite reports failures in its result.
    } finally {
      this.inFlight -= batch.length;
      for (const queued of batch) queued.settle(result);
    }
  }

  private write(batch: readonly Queued[], signal: AbortSignal): Promise<void> {
    let tried = false;
    return write(
      this.ring,
      this.mode === "worker" ? "diagnostics" : "diagnostics-once",
      undefined,
      (tx) => {
        const store = tx.objectStore(STORES.workerDiagnostics);
        onSuccess<unknown>(store.get("events"), (value) => {
          const stored = eventsFromStore(value);
          let rows = stored;
          for (const { entry } of batch) {
            // t544: a batch that runs again may find its own rows.
            const known = ({ event, attempt, at }: Diagnostic): boolean =>
              event === entry.event && attempt === entry.attempt && at === entry.at;
            if (!tried || !stored.some((row) => known(row)))
              rows = addDiagnostic(rows, { ...entry });
          }
          tried = true;
          store.put(trimRows(rows), "events");
        });
      },
      signal,
    );
  }
}

/** The rows of the ring, oldest first. */
export function readRing(ring: Connection, signal: AbortSignal): Promise<Diagnostic[]> {
  return transact<Diagnostic[]>(
    ring,
    [STORES.workerDiagnostics],
    "readonly",
    [],
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.workerDiagnostics).get("events"), (value) => {
        done(eventsFromStore(value));
      });
    },
    signal,
  );
}

const queues = new WeakMap<Connection, Map<string, RingQueue>>();

export function ringQueue(ring: Connection, mode: "page" | "worker", bounded: Bounded): RingQueue {
  let byMode = queues.get(ring);
  if (byMode === undefined) {
    byMode = new Map();
    queues.set(ring, byMode);
  }
  let queue = byMode.get(mode);
  if (queue === undefined) {
    queue = new RingQueue(ring, mode, bounded);
    byMode.set(mode, queue);
  }
  return queue;
}

function idle(run: () => void): void {
  const scope: unknown = globalThis;
  const request =
    typeof scope === "object" && scope !== null && "requestIdleCallback" in scope
      ? scope.requestIdleCallback
      : undefined;
  if (typeof request === "function") {
    Reflect.apply(request, scope, [run, { timeout: IDLE_TIMEOUT_MS }]);
    return;
  }
  setTimeout(run, IDLE_FALLBACK_MS);
}

interface PageDocument {
  readonly visibilityState: string;
  addEventListener(type: string, listener: () => void): void;
}

function isPageDocument(value: unknown): value is PageDocument {
  return (
    typeof value === "object" &&
    value !== null &&
    "visibilityState" in value &&
    "addEventListener" in value &&
    typeof value.addEventListener === "function"
  );
}

const lifecycles = new WeakMap<object, PageLifecycle>();
const always: PageLifecycle = { hiding: () => false, onWake: () => {} };

/**
 * The page's writing state (t442 option 3). `pagehide` and `freeze` come before the process may be suspended, and
 * `visibilitychange` to hidden too: from then on the page starts no ring write. `pageshow`, `resume` and
 * `visibilitychange` to visible end it. Without a document (tests in Node, a SW realm) the page always writes.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- one state owns the listeners of the document and window
function pageLifecycle(): PageLifecycle {
  // Not `document`: the SW build has no DOM types, and a SW realm has no document.
  const doc: unknown = Reflect.get(globalThis, "document");
  if (!isPageDocument(doc)) return always;
  const known = lifecycles.get(doc);
  if (known !== undefined) return known;
  let leaving = false;
  const waiting = new Set<() => void>();
  const hidden = (): boolean => doc.visibilityState === "hidden";
  const wake = (): void => {
    if (leaving || hidden()) return;
    for (const run of waiting) {
      waiting.delete(run);
      run();
    }
  };
  const back = (): void => {
    leaving = false;
    wake();
  };
  const leave = (): void => {
    leaving = true;
  };
  doc.addEventListener("visibilitychange", () => {
    if (!hidden()) leaving = false;
    wake();
  });
  doc.addEventListener("freeze", leave);
  doc.addEventListener("resume", back);
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("pagehide", leave);
    globalThis.addEventListener("pageshow", back);
  }
  const state: PageLifecycle = {
    hiding: () => leaving || hidden(),
    onWake(run) {
      waiting.add(run);
    },
  };
  lifecycles.set(doc, state);
  return state;
}
