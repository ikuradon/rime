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
}

const marker = Symbol.for("rime.transaction-census");

interface State extends TransactionCensus {
  started: (database: IDBDatabase, transaction: IDBTransaction) => void;
}

function createState(): State {
  let settled = 0;
  const open = new Map<string, number>();
  const waiters = new Map<string, (() => void)[]>();
  return {
    settled: () => settled,
    open: (name) => open.get(name) ?? 0,
    idle(name) {
      if ((open.get(name) ?? 0) === 0) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.set(name, [...(waiters.get(name) ?? []), resolve]);
      return promise;
    },
    started(database, transaction) {
      const { name } = database;
      open.set(name, (open.get(name) ?? 0) + 1);
      let done = false;
      const end = (): void => {
        if (done) return;
        done = true;
        settled += 1;
        const left = Math.max(0, (open.get(name) ?? 1) - 1);
        open.set(name, left);
        if (left > 0) return;
        for (const resolve of waiters.get(name) ?? []) resolve();
        waiters.delete(name);
      };
      transaction.addEventListener("complete", end);
      transaction.addEventListener("abort", end);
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
