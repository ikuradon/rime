/**
 * B1 device check (t442 section 8): how many IndexedDB transactions this realm started, settled, and still has open.
 * The SW writes the numbers into its `sw-event-end` and `push-done` rows, so a stall on the device names the global
 * that held a transaction when its event ended.
 *
 * It wraps `IDBDatabase.prototype.transaction` once per realm and only listens: it never changes a transaction, and
 * a failure of its own bookkeeping never reaches the caller. Outside the sync-rules validation closure (the
 * transaction layer itself is unchanged).
 */
export interface TransactionCensus {
  /** Transactions of this realm that completed or aborted so far. */
  settled(): number;
  /** Transactions of this realm still open (also still queued) in the database `name`. */
  open(name: string): number;
  /** Settles once no transaction of this realm is open in the database `name` (at once if none is). */
  idle(name: string): Promise<void>;
  /**
   * Since when (ms since the epoch) the oldest transaction of this realm in `name` has been stuck for at least `ms`:
   * a readwrite counted from its start, a readonly from its last request's success (a readonly that progresses is
   * not stuck). `undefined` when none is.
   */
  heldSince(name: string, ms: number): number | undefined;
}

const marker = Symbol.for("rime.transaction-census");

interface State extends TransactionCensus {
  started: (database: IDBDatabase, transaction: IDBTransaction) => void;
}

function createState(): State {
  let settled = 0;
  /** The transactions still open (or queued), by database: their start, and when they last made progress. */
  const open = new Map<string, Set<{ since: number; progress: number }>>();
  const waiters = new Map<string, (() => void)[]>();
  return {
    settled: () => settled,
    open: (name) => open.get(name)?.size ?? 0,
    heldSince(name, ms) {
      const now = Date.now();
      let oldest: number | undefined;
      for (const { since, progress } of open.get(name) ?? [])
        if (now - progress >= ms && (oldest === undefined || since < oldest)) oldest = since;
      return oldest;
    },
    idle(name) {
      if ((open.get(name)?.size ?? 0) === 0) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.set(name, [...(waiters.get(name) ?? []), resolve]);
      return promise;
    },
    started(database, transaction) {
      const { name } = database;
      const now = Date.now();
      const entry = { since: now, progress: now };
      const entries = open.get(name) ?? new Set();
      open.set(name, entries.add(entry));
      const end = (): void => {
        if (!entries.delete(entry)) return;
        settled += 1;
        if (entries.size > 0) return;
        for (const resolve of waiters.get(name) ?? []) resolve();
        waiters.delete(name);
      };
      transaction.addEventListener("complete", end);
      transaction.addEventListener("abort", end);
      // A request's success reaches its transaction only in the capture phase.
      if (transaction.mode === "readonly")
        transaction.addEventListener(
          "success",
          () => {
            entry.progress = Date.now();
          },
          true,
        );
    },
  };
}

function isState(value: unknown): value is State {
  return typeof value === "object" && value !== null && "started" in value && "idle" in value;
}

/** The census of this realm (installed on first use). `undefined` where there is no IndexedDB. */
export function transactionCensus(): TransactionCensus | undefined {
  const known: unknown = Reflect.get(globalThis, marker);
  if (isState(known)) return known;
  if (typeof IDBDatabase === "undefined") return undefined;
  const state = createState();
  // oxlint-disable-next-line typescript/unbound-method -- rebound to each database below
  const original = IDBDatabase.prototype.transaction;
  Object.defineProperty(IDBDatabase.prototype, "transaction", {
    configurable: true,
    writable: true,
    value(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
      const transaction = original.apply(this, args);
      try {
        state.started(this, transaction);
      } catch {
        // Diagnostics only.
      }
      return transaction;
    },
  });
  Reflect.set(globalThis, marker, state);
  return state;
}
