/**
 * t511 (M1): who holds the main database. WebKit runs one readwrite at a time per database and never times one out, so
 * after a stall the question is which context had a readwrite that **started** and never ended.
 *
 * Every context (page, service worker) marks its main-database readwrites with Web Locks (`write-mark-records.ts`):
 * - `waiting`: from the moment the write is asked for until it starts or ends. A context that stops while its write is
 *   queued may later hold the database (the database starts it), and this mark is all it leaves.
 * - `started`: from the transaction's first success (a queued one does not count) to its `complete` or `abort`.
 * A write not started after `WAITING_MS` is how a context sees a stall: it then records all marks
 * (`write-snapshot.ts`), and later how long it had waited.
 *
 * A mark writes nothing and no other lock request can wait for it: its name is used once.
 *
 * What it cannot see: a context that stops inside the very task that asked for the write (the request has not left it);
 * a stall that no running context sees; a context that runs an older build.
 *
 * A mark says the context has not seen its write end, not that the database still runs it: a stopped context keeps the
 * mark after the database has ended the write (the commit was sent, or the engine aborted it). A holder is proven only
 * together with a waiting write.
 *
 * It only listens to `IDBDatabase.prototype.transaction` (outside the census): it makes no caller wait and swallows its
 * own failures. Values are code names, store names, times and random IDs. Outside the sync-rules validation closure.
 */
import { buildId } from "./build-id.ts";
import type { Connection } from "./connection.ts";
import { DB_NAME } from "./schema.ts";
import { onGivenUp, transactionCensus, type TransactionCensus } from "./transaction-census.ts";
import { markName, WAITING_MS, type WriteMark } from "./write-mark-records.ts";
import { writeSnapshot, type Stalled } from "./write-snapshot.ts";

export type MarkContext = WriteMark["context"];

/**
 * Hold the lock `name` from when it is granted until the returned function is called. It never throws: a listener of
 * a transaction that throws aborts the transaction.
 */
function holdLock(locks: LockManager, name: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  try {
    locks.request(name, () => promise).catch(() => {});
  } catch {
    // Diagnostics only.
  }
  return resolve;
}

/** The timer of a stall fires this long after `WAITING_MS`, so that the write it is for counts as waiting. */
const TIMER_SLACK_MS = 50;

/** After that the clock is looked at this often, until the write starts or ends. */
const LOOK_MS = 1000;
/** A timer this late did not run because its context did not: a busy context is late by less. */
const ASLEEP_MS = 5000;

/**
 * Calls `stalled` once the wait is long enough, and tells at its end how much of it the context slept (t556): timers do
 * not run in a suspended context while the clock goes on, so a sleep shows as a late timer. A clock that was set forward
 * looks the same.
 */
function watchWait(stalled: Stalled, asked: number): (started: boolean) => void {
  let waited: ReturnType<Stalled> | undefined;
  let asleep = 0;
  let due = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const count = (): void => {
    const late = Date.now() - due;
    if (late >= ASLEEP_MS) asleep += late;
  };
  const next = (ms: number): void => {
    due = Date.now() + ms;
    timer = setTimeout(() => {
      count();
      waited ??= stalled();
      next(LOOK_MS);
    }, ms);
  };
  next(WAITING_MS + TIMER_SLACK_MS);
  return (started) => {
    clearTimeout(timer);
    // What ends the write can run before the late timer.
    count();
    waited?.(started, Date.now() - asked, asleep);
    waited = undefined;
  };
}

/** Marks the readwrites given to it: `waiting` when asked for, `started` once they start. */
function marker(locks: LockManager, context: MarkContext, instance: string, stalled: Stalled) {
  const version = buildId();
  const owner = { context, instance, ...(version !== undefined && { build: version }) };
  let sequence = 0;

  return (transaction: IDBTransaction, stores: string, label: string | undefined): void => {
    sequence += 1;
    const number = sequence;
    const asked = Date.now();
    const mark = (state: WriteMark["state"], since: number): (() => void) => {
      const named = { ...owner, stores, state, since, ...(label !== undefined && { label }) };
      return holdLock(locks, markName(named, number));
    };
    let release = mark("waiting", asked);
    /** The write is no longer queued: it started, or it ended without having started. */
    const over = watchWait(stalled, asked);

    const start = (): void => {
      transaction.removeEventListener("success", start, true);
      const queued = release;
      release = mark("started", Date.now());
      queued();
      over(true);
    };
    const end = (event?: Event): void => {
      transaction.removeEventListener("success", start, true);
      release();
      over(event?.type === "complete");
    };
    // A request's success reaches its transaction only in the capture phase.
    transaction.addEventListener("success", start, true);
    transaction.addEventListener("complete", end);
    transaction.addEventListener("abort", end);
    onGivenUp(transaction, end);
  };
}

function storeList(argument: string | Iterable<string>): string {
  return typeof argument === "string" ? argument : [...argument].join("+");
}

/** The label the census just recorded for the newest open transaction of the main database. */
function newestLabel(census: TransactionCensus | undefined): string | undefined {
  return census?.pending(DB_NAME, Number.MAX_SAFE_INTEGER).transactions.at(-1)?.label;
}

const installed = Symbol.for("rime.write-marks");
const nothing = (): void => {};

/**
 * Mark the main-database readwrites of this realm (once). `instance` is the random ID of this document or SW global,
 * the one its diagnostics rows carry (`doc`, `run`). Returns the function that records the marks on a stall that was
 * seen elsewhere.
 */
export function startWriteMarks(
  main: Connection,
  context: MarkContext,
  instance: string,
): () => void {
  try {
    const locks = globalThis.navigator?.locks;
    if (
      locks === undefined ||
      typeof IDBDatabase === "undefined" ||
      Reflect.get(globalThis, installed) === true
    )
      return nothing;
    // First, so that this wrapper is outside it and can read the label it recorded.
    const census = transactionCensus();
    const stalled = writeSnapshot(main, context, instance);
    const watch = marker(locks, context, instance, stalled);
    // oxlint-disable-next-line typescript/unbound-method -- rebound to each database below
    const original = IDBDatabase.prototype.transaction;
    Object.defineProperty(IDBDatabase.prototype, "transaction", {
      configurable: true,
      writable: true,
      value(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
        const transaction = original.apply(this, args);
        try {
          if (this.name === DB_NAME && transaction.mode === "readwrite")
            watch(transaction, storeList(args[0]), newestLabel(census));
        } catch {
          // Diagnostics only.
        }
        return transaction;
      },
    });
    Reflect.set(globalThis, installed, true);
    return () => {
      stalled();
    };
  } catch {
    // Diagnostics only.
    return nothing;
  }
}
