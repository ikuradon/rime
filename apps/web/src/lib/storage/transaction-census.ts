/**
 * B1 device check (t442 section 8): how many IndexedDB transactions this realm started, settled, and still has open.
 * The SW writes the numbers into its `sw-event-end` and `push-done` rows, so a stall on the device names the global
 * that held a transaction when its event ended.
 *
 * It wraps `IDBDatabase.prototype.transaction` once per realm and only listens: it never changes a transaction, and
 * a failure of its own bookkeeping never reaches the caller. Outside the sync-rules validation closure (the
 * transaction layer itself is unchanged).
 *
 * t480: for each open transaction it also keeps what the `transaction()` call said: the mode and the object store
 * names (never a key, id or value). `pending` lists them with their age, oldest first, so a hold names the scope that
 * is stuck. When the caller named the operation (`db.ts` passes its `write()` operation name through
 * `runTransaction`), the entry has that label too; a transaction nobody named is unlabelled. The label only travels:
 * `labelled` sets it for the one synchronous `transaction()` call and the census reads it there.
 */
/** One transaction of this realm that is still open, as the `transaction()` call described it. */
export interface PendingTransaction {
  /** The storage operation that started it (a code name), when its caller named one. */
  label?: string;
  mode: IDBTransactionMode;
  /** The object store names the call asked for, in the order it gave them. */
  stores: readonly string[];
  /** Milliseconds since the transaction was started (not since its last progress). */
  ageMs: number;
}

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
  /**
   * The open transactions of this realm in `name`, oldest first, at most `limit` of them; `rest` counts the others.
   * Bookkeeping that failed for a transaction leaves it with an empty `stores` list, never out of the count.
   */
  pending(name: string, limit: number): { transactions: PendingTransaction[]; rest: number };
}

/** A row names at most this many open transactions; the others are only counted. */
export const PENDING_LIST_LIMIT = 5;

/** `{ txs }` for a row that reports `open` > 0 transactions, else nothing (`describePending`). */
export function pendingField(
  census: TransactionCensus | undefined,
  name: string,
  open: number,
): { txs?: string } {
  const txs = open > 0 ? describePending(census, name) : undefined;
  return txs === undefined ? {} : { txs };
}

/**
 * The open transactions of `name` as one bounded row value (t480), oldest first:
 * `<label>:rw|ro:<stores joined by +>:<ageMs>` entries joined by `,`, and `rest=<n>` last when more are open than
 * listed. `-` stands for an unnamed operation (unlabelled) and for store names that could not be read. `undefined` when none is open or the census cannot say. Code names and numbers only.
 */
export function describePending(
  census: TransactionCensus | undefined,
  name: string,
): string | undefined {
  try {
    const { transactions, rest } = census?.pending(name, PENDING_LIST_LIMIT) ?? {
      transactions: [],
      rest: 0,
    };
    if (transactions.length === 0) return undefined;
    return [
      ...transactions.map(
        ({ label, mode, stores, ageMs }) =>
          `${label ?? "-"}:${mode === "readwrite" ? "rw" : "ro"}:${stores.length === 0 ? "-" : stores.join("+")}:${Math.round(ageMs)}`,
      ),
      ...(rest > 0 ? [`rest=${rest}`] : []),
    ].join(",");
  } catch {
    // Diagnostics only.
    return undefined;
  }
}

const marker = Symbol.for("rime.transaction-census");

interface State extends TransactionCensus {
  started: (database: IDBDatabase, transaction: IDBTransaction, args: readonly unknown[]) => void;
}

interface Entry {
  label?: string;
  since: number;
  progress: number;
  mode: IDBTransactionMode;
  stores: readonly string[];
}

/** The label of the `transaction()` call that is being made right now (set and cleared around that one call). */
let calling: string | undefined;

/**
 * Runs `start` (a call of `db.transaction`) with `label` as the operation name the census records for it. Only the
 * census's own bookkeeping reads the label: `start`'s result, its errors and its timing are those of `start`.
 */
export function labelled<T>(label: string | undefined, start: () => T): T {
  calling = label;
  try {
    return start();
  } finally {
    calling = undefined;
  }
}

const givenUp = new WeakMap<IDBTransaction, (() => void)[]>();

/** t544: run `end` when the storage layer stops waiting for this transaction, whose abort may never be answered. */
export function onGivenUp(transaction: IDBTransaction, end: () => void): void {
  givenUp.set(transaction, [...(givenUp.get(transaction) ?? []), end]);
}

/** t544: the transaction was told to abort and its connection is closed: it holds nothing any more. */
export function giveUp(transaction: IDBTransaction): void {
  for (const end of givenUp.get(transaction) ?? []) end();
}

/** The store names a `transaction()` call asked for: one name, or a list of them. */
function storeNames(argument: unknown): readonly string[] {
  if (typeof argument === "string") return [argument];
  if (typeof argument !== "object" || argument === null || !(Symbol.iterator in argument))
    return [];
  const names: string[] = [];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked for an iterator above
  for (const name of argument as Iterable<unknown>) names.push(String(name));
  return names;
}

/** The entries (kept in the order they were started in) as `TransactionCensus.pending` reports them. */
function listPending(
  entries: Iterable<Entry>,
  limit: number,
): ReturnType<TransactionCensus["pending"]> {
  const now = Date.now();
  const all = [...entries];
  const transactions = all.slice(0, Math.max(0, limit)).map((entry) => {
    const { label, since, mode, stores } = entry;
    const pending: PendingTransaction = { mode, stores, ageMs: Math.max(0, now - since) };
    if (label !== undefined) pending.label = label;
    return pending;
  });
  return { transactions, rest: all.length - transactions.length };
}

function newEntry(args: readonly unknown[]): Entry {
  const now = Date.now();
  return {
    since: now,
    progress: now,
    mode: args[1] === "readwrite" ? "readwrite" : "readonly",
    stores: [],
  };
}

/**
 * Add what the call said about the transaction: its operation name and the store names it asked for. Called last,
 * after the entry's end is listened for, so that a failure here (the caller's `started` catches it) can never leave
 * the entry open. The entry then lacks the names.
 */
function describeEntry(entry: Entry, args: readonly unknown[], label: string | undefined): void {
  if (label !== undefined) entry.label = label;
  entry.stores = storeNames(args[0]);
}

function oldestStuck(entries: Iterable<Entry>, ms: number): number | undefined {
  const now = Date.now();
  let oldest: number | undefined;
  for (const { since, progress } of entries)
    if (now - progress >= ms && (oldest === undefined || since < oldest)) oldest = since;
  return oldest;
}

function createState(): State {
  let settled = 0;
  /** The transactions still open (or queued), by database: their start, and when they last made progress. */
  const open = new Map<string, Set<Entry>>();
  const waiters = new Map<string, (() => void)[]>();
  return {
    settled: () => settled,
    open: (name) => open.get(name)?.size ?? 0,
    heldSince: (name, ms) => oldestStuck(open.get(name) ?? [], ms),
    pending: (name, limit) => listPending(open.get(name) ?? [], limit),
    idle(name) {
      if ((open.get(name)?.size ?? 0) === 0) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.set(name, [...(waiters.get(name) ?? []), resolve]);
      return promise;
    },
    started(database, transaction, args) {
      const { name } = database;
      const entry = newEntry(args);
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
      onGivenUp(transaction, end);
      // A request's success reaches its transaction only in the capture phase.
      if (transaction.mode === "readonly")
        transaction.addEventListener(
          "success",
          () => {
            entry.progress = Date.now();
          },
          true,
        );
      // Last: the entry is already listened for, so nothing here can leave it open.
      describeEntry(entry, args, calling);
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
        state.started(this, transaction, args);
      } catch {
        // Diagnostics only.
      }
      return transaction;
    },
  });
  Reflect.set(globalThis, marker, state);
  return state;
}
