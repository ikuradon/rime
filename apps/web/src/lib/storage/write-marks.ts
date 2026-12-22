/**
 * t511 (M1): who holds the main database. WebKit runs one readwrite at a time per database and never times one out, so
 * after a stall the question is which context had a readwrite that **started** and never ended.
 *
 * Every context (page, service worker) marks its main-database readwrites with Web Locks (`write-mark-records.ts`):
 * - `started`: from the transaction's first success (a queued one does not count) to its `complete` or `abort`.
 * - `waiting`: a readwrite that has not started `WAITING_MS` after it was asked for, until it starts or ends. Taking
 *   this mark is also how a context sees a stall: it then records all marks (`write-snapshot.ts`).
 *
 * A mark writes nothing and no other lock request can wait for it: its name is used once.
 *
 * What it cannot see: a page that stops inside the very task of its first success (the request has not left it; a
 * wider window in Chromium, also for a service worker); a stall that no running context sees; a queued transaction the
 * database starts for a context that is already stopped (it stays `waiting`).
 *
 * It only listens to `IDBDatabase.prototype.transaction` (outside the census): it makes no caller wait and swallows its
 * own failures. Values are code names, store names, times and random IDs. Outside the sync-rules validation closure.
 */
import { buildId } from "./build-id.ts";
import type { Connection } from "./connection.ts";
import { DB_NAME } from "./schema.ts";
import { transactionCensus, type TransactionCensus } from "./transaction-census.ts";
import { markName, WAITING_MS, type WriteMark } from "./write-mark-records.ts";
import { writeSnapshot } from "./write-snapshot.ts";

export type MarkContext = WriteMark["context"];

/**
 * Hold the lock `name` from when it is granted until the returned function is called. It never throws: a listener of
 * a transaction that throws aborts the transaction.
 */
function holdLock(locks: LockManager, name: string, granted?: () => void): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  try {
    locks
      .request(name, () => {
        granted?.();
        return promise;
      })
      .catch(() => {});
  } catch {
    // Diagnostics only.
  }
  return resolve;
}

/** Marks the readwrites given to it: `waiting` if they do not start in time, `started` once they do. */
function marker(locks: LockManager, context: MarkContext, instance: string, stalled: () => void) {
  const version = buildId();
  const owner = { context, instance, ...(version !== undefined && { build: version }) };
  let sequence = 0;

  return (transaction: IDBTransaction, stores: string, label: string | undefined): void => {
    sequence += 1;
    const number = sequence;
    const asked = Date.now();
    let release: (() => void) | undefined;
    const mark = (state: WriteMark["state"], since: number, granted?: () => void): (() => void) => {
      const named = { ...owner, stores, state, since, ...(label !== undefined && { label }) };
      return holdLock(locks, markName(named, number), granted);
    };
    const waiting = setTimeout(() => {
      release = mark("waiting", asked, stalled);
    }, WAITING_MS);

    const start = (): void => {
      transaction.removeEventListener("success", start, true);
      clearTimeout(waiting);
      const queued = release;
      release = mark("started", Date.now());
      queued?.();
    };
    const end = (): void => {
      clearTimeout(waiting);
      transaction.removeEventListener("success", start, true);
      release?.();
    };
    // A request's success reaches its transaction only in the capture phase.
    transaction.addEventListener("success", start, true);
    transaction.addEventListener("complete", end);
    transaction.addEventListener("abort", end);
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
    return stalled;
  } catch {
    // Diagnostics only.
    return nothing;
  }
}
