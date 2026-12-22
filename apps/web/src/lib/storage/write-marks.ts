/**
 * t511 (M1): who holds the main database. WebKit runs one readwrite at a time per database and never times one out, so
 * after a stall and a force-quit the only question is which context had a readwrite that **started** and never ended.
 *
 * Every context (page, service worker) marks its main-database readwrites in `rime-write-marks`:
 * - `started`: as soon as the transaction's first request succeeds (a queued one does not count). The mark is one
 *   `put` in a relaxed transaction that is committed at once, so it is on its way before the context can be frozen. The
 *   end of the transaction (`complete` or `abort`) deletes it.
 * - `waiting`: a readwrite that has not started `WAITING_MS` after it was asked for. It tells that something was
 *   blocked, also when no context has a started one.
 * While a context has a mark, it rewrites `aliveAt` every `ALIVE_MS`: a running holder keeps doing so, a frozen one
 * does not. A normal write ends long before that, so it costs one `put` and one `delete`.
 *
 * A mark whose context died without ending it stays. A later write of another context on the same stores proves that it
 * no longer holds: each context records one such proof with its first started write, and after a write that waited. The
 * reader applies the proofs (`write-mark-records.ts`). No transaction here waits for its context between two steps, so
 * a frozen context cannot hold the marks' database.
 *
 * What it cannot see: a context frozen before its mark was committed (in WebKit a transaction's requests go out after
 * a round trip of the context's event loop); a queued transaction the database started for a context that was already
 * frozen (it stays `waiting` with an old `aliveAt`); anything while the marks' database itself does not answer.
 *
 * It only listens to `IDBDatabase.prototype.transaction` (outside the census): it writes nothing to the main database,
 * makes no caller wait and swallows its own failures. Values are code names, store names, times and random IDs.
 * Outside the sync-rules validation closure.
 */
import { buildId } from "./build-id.ts";
import { connectionState } from "./connection-state.ts";
import type { Connection } from "./connection.ts";
import { DB_NAME, STORES } from "./schema.ts";
import { transactionCensus, type TransactionCensus } from "./transaction-census.ts";
import {
  markFrom,
  proofFrom,
  WAITING_MS,
  WRITE_MARK_PREFIX,
  WRITE_PROOF_PREFIX,
  writeMarkRange,
  writeMarksDatabase,
  writeProofRange,
  type WriteMark,
  type WriteProof,
} from "./write-mark-records.ts";

/** How often the marks of a context are marked alive while it has any. */
export const ALIVE_MS = 3000;
/** Records of other contexts kept at most (of each kind), and for how long. */
const KEPT_RECORDS = 32;
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;

export type MarkContext = WriteMark["context"];

function storeList(argument: string | Iterable<string>): string {
  return typeof argument === "string" ? argument : [...argument].join("+");
}

type Change = (store: IDBObjectStore) => void;

/** One transaction whose requests are all asked for at once, then committed without waiting for this context. */
function relaxedWrite(target: IDBDatabase, change: Change, done: (() => void) | undefined): void {
  const tx = target.transaction([STORES.workerDiagnostics], "readwrite", { durability: "relaxed" });
  if (done !== undefined) {
    tx.addEventListener("complete", done);
    tx.addEventListener("abort", done);
  }
  change(tx.objectStore(STORES.workerDiagnostics));
  // Without this the commit waits for the context's event loop, which a freeze takes away.
  tx.commit?.();
}

/** Writes to the marks' database, at once when it is open; every failure is silent. */
function markStore(marks: Connection) {
  let database: IDBDatabase | undefined;
  const drop = (): void => {
    database = undefined;
  };
  const opening = async (): Promise<IDBDatabase> => {
    const opened = await connectionState(marks).open();
    if (database !== opened) {
      database = opened;
      opened.addEventListener("close", drop);
      opened.addEventListener("versionchange", drop);
    }
    return opened;
  };
  opening().catch(() => {});
  return (change: Change, done?: () => void): void => {
    const run = (target: IDBDatabase): void => {
      try {
        relaxedWrite(target, change, done);
      } catch {
        drop();
        done?.();
      }
    };
    if (database === undefined) void writeOnceOpen(opening(), run, done);
    else run(database);
  };
}

async function writeOnceOpen(
  opening: Promise<IDBDatabase>,
  run: (target: IDBDatabase) => void,
  done: (() => void) | undefined,
): Promise<void> {
  try {
    run(await opening);
  } catch {
    done?.();
  }
}

/** The keys to drop: records of other contexts that are too old or too many, and unreadable ones. */
function expired(
  keys: readonly IDBValidKey[],
  values: readonly unknown[],
  read: (value: unknown) => { instance: string; at: number } | undefined,
  instance: string,
): IDBValidKey[] {
  const now = Date.now();
  return keys
    .map((key, index) => ({ key, record: read(values[index]) }))
    .filter(({ record }) => record?.instance !== instance)
    .toSorted((a, b) => (b.record?.at ?? 0) - (a.record?.at ?? 0))
    .filter(
      ({ record }, index) =>
        record === undefined || index >= KEPT_RECORDS || now - record.at > KEPT_MS,
    )
    .map(({ key }) => key);
}

function markAt(value: unknown): { instance: string; at: number } | undefined {
  const mark = markFrom(value);
  return mark === undefined ? undefined : { instance: mark.instance, at: mark.since };
}

/** Once per context: drop old records. The read and the deletes are two transactions, neither held open between. */
function prune(change: (change: Change) => void, instance: string): void {
  change((store) => {
    const kinds = [
      { range: writeMarkRange(), read: markAt },
      { range: writeProofRange(), read: proofFrom },
    ];
    for (const { range, read } of kinds) {
      const keys = store.getAllKeys(range);
      const values = store.getAll(range);
      values.addEventListener("success", () => {
        const drop = expired(keys.result, values.result as unknown[], read, instance);
        if (drop.length === 0) return;
        change((later) => {
          for (const key of drop) later.delete(key);
        });
      });
    }
  });
}

/** Rewrite every live mark with the time of this sign of life. */
function markAlive(store: IDBObjectStore, live: ReadonlyMap<string, WriteMark>): void {
  const now = Date.now();
  for (const [key, mark] of live) {
    mark.aliveAt = now;
    store.put(mark, key);
  }
}

/** The marks of this context that are in the database now, and their heartbeat. */
function liveMarks(database: Connection) {
  const change = markStore(database);
  const live = new Map<string, WriteMark>();
  let beat: ReturnType<typeof setInterval> | undefined;
  let beating = false;
  const alive = (): void => {
    // A diagnostics database that does not answer gets no pile of beats.
    if (beating) return;
    beating = true;
    change(
      (store) => {
        markAlive(store, live);
      },
      () => {
        beating = false;
      },
    );
  };
  return {
    change,
    has: (key: string): boolean => live.has(key),
    put(key: string, mark: WriteMark): void {
      live.set(key, mark);
      change((store) => {
        store.put(mark, key);
      });
      beat ??= setInterval(alive, ALIVE_MS);
    },
    remove(key: string): void {
      if (!live.delete(key)) return;
      change((store) => {
        store.delete(key);
      });
      if (live.size > 0) return;
      clearInterval(beat);
      beat = undefined;
    },
  };
}

/** What a context's marks share: who it is and which build it runs. */
function identity(context: MarkContext, instance: string) {
  const version = buildId();
  return { context, instance, ...(version !== undefined && { build: version }) };
}

/** Marks the readwrites given to it: `waiting` if they do not start in time, `started` once they do. */
function marker(database: Connection, context: MarkContext, instance: string) {
  const marks = liveMarks(database);
  const owner = identity(context, instance);
  let sequence = 0;
  let proven = false;

  return (transaction: IDBTransaction, stores: string, label: string | undefined): void => {
    sequence += 1;
    const key = `${WRITE_MARK_PREFIX}${instance}:${sequence}`;
    const asked = Date.now();

    const record = (state: WriteMark["state"], since: number): void => {
      const times = { since, aliveAt: Date.now() };
      marks.put(key, { ...owner, stores, state, ...times, ...(label !== undefined && { label }) });
    };
    /** The first started write of this context, and each that had waited, shows that older ones have ended. */
    const prove = (waited: boolean): void => {
      if (proven && !waited) return;
      const proof: WriteProof = { instance, stores, at: Date.now() };
      marks.change((store) => {
        store.put(proof, `${WRITE_PROOF_PREFIX}${instance}`);
      });
      if (!proven) prune(marks.change, instance);
      proven = true;
    };
    const waiting = setTimeout(() => {
      record("waiting", asked);
    }, WAITING_MS);

    const start = (): void => {
      transaction.removeEventListener("success", start, true);
      clearTimeout(waiting);
      const waited = marks.has(key);
      record("started", Date.now());
      prove(waited);
    };
    const end = (): void => {
      clearTimeout(waiting);
      transaction.removeEventListener("success", start, true);
      marks.remove(key);
    };
    // A request's success reaches its transaction only in the capture phase.
    transaction.addEventListener("success", start, true);
    transaction.addEventListener("complete", end);
    transaction.addEventListener("abort", end);
  };
}

/** The label the census just recorded for the newest open transaction of the main database. */
function newestLabel(census: TransactionCensus | undefined): string | undefined {
  return census?.pending(DB_NAME, Number.MAX_SAFE_INTEGER).transactions.at(-1)?.label;
}

const installed = Symbol.for("rime.write-marks");

/**
 * Mark the main-database readwrites of this realm (once). `instance` is the random ID of this document or SW global,
 * the one its diagnostics rows carry (`doc`, `run`). The marks go to the marks' database next to `main`.
 */
export function startWriteMarks(main: Connection, context: MarkContext, instance: string): void {
  try {
    if (typeof IDBDatabase === "undefined" || Reflect.get(globalThis, installed) === true) return;
    // First, so that this wrapper is outside it and can read the label it recorded.
    const census = transactionCensus();
    const watch = marker(writeMarksDatabase(main), context, instance);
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
  } catch {
    // Diagnostics only.
  }
}
