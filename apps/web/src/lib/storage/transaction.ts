// oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- transaction, cancellation and completion must share one lifetime
import type { Connection } from "./connection.ts";
import { connectionState } from "./connection-state.ts";
import type { StoreName } from "./schema.ts";
import { giveUp, labelled } from "./transaction-census.ts";
import { backingConnection, type Writer } from "./writer-source.ts";

type Body<T> = (
  tx: IDBTransaction,
  done: (value: T) => void,
  fail: (error: unknown) => void,
) => void;

/**
 * t544: how long to wait before each repeat of a step whose transaction the browser ended (about 1.1 s in all, each
 * wait varied by half so that two contexts that collided do not meet again). The caller's signal ends them earlier.
 */
const PAUSES_MS = [10, 30, 80, 160, 300, 500] as const;

/** t544, diagnostics only: names and times, never a key or a value. */
export interface BrowserAbort {
  /** `aborted`: the browser ended a transaction by itself. `resumed`/`lost`: how a step it hit, or one stopped with it, ended. */
  event: "aborted" | "resumed" | "lost";
  database: string;
  label: string | undefined;
  mode: IDBTransactionMode;
  stores: readonly StoreName[];
  /** `aborted`: the transaction's age. Otherwise the time since the step's first such end. */
  durationMs: number;
  /** Which try of the step it was, from 1. */
  tries: number;
}

let sink: ((abort: BrowserAbort) => void) | undefined;

/** Report the browser's aborts of this realm to `next` (or stop without it). */
export function watchBrowserAborts(next?: (abort: BrowserAbort) => void): void {
  sink = next;
}

function report(abort: BrowserAbort): void {
  try {
    sink?.(abort);
  } catch {
    // Diagnostics only.
  }
}

/** The errors of transactions the browser ended, or that were stopped because their connection had to go. */
const endedByBrowser = new WeakSet<Error>();
/**
 * Those of them that were stopped only because the signal of another step on the connection fired. That says nothing
 * about this step, and with a database that does not answer it happens every time such a signal fires.
 */
const endedBeside = new WeakSet<Error>();

function browserEnd(error: Error): Error {
  endedByBrowser.add(error);
  return error;
}

/** A `DOMException` is an `Error` in browsers, but not in every realm (jsdom has its own `Error`). */
function isError(error: unknown): error is Error {
  return error instanceof Error || error instanceof DOMException;
}

/**
 * Whether the browser ended the transaction, and not Rime. WebKit gives no error at all for a write it could not start,
 * and `UnknownError` for a lost storage server. An exception in a callback of `body` is an `AbortError` of the
 * transaction; a request of an ended transaction may say `AbortError` too. A full disk has its own name.
 */
function endedAlone(tx: IDBTransaction, reported: DOMException | null | undefined): boolean {
  return (
    (tx.error === null || tx.error.name === "UnknownError") &&
    (reported === null ||
      reported === undefined ||
      reported.name === "AbortError" ||
      reported.name === "UnknownError")
  );
}

/** Stops one transaction, because its connection has to go. `beside`: only the signal of another step says so. */
type Stop = (beside: boolean) => void;

/** What is open on each native connection. */
const open = new WeakMap<IDBDatabase, Set<Stop>>();

function asError(error: unknown, fallback: string): Error {
  return isError(error) ? error : new Error(fallback);
}

/**
 * Runs `body` inside one transaction and resolves when the transaction has
 * **committed** (`complete`), with the last value `body` passed to `done`
 * (`initial` if it never did).
 *
 * `body` must be synchronous and may only chain IndexedDB requests through
 * their callbacks: awaiting anything else would let the transaction
 * auto-commit between a read and the write that depends on it. `fail` aborts
 * the transaction (nothing is written) and rejects with the given error.
 * A quota error at commit surfaces as the transaction's own
 * `QuotaExceededError` rejection. Readwrite transactions ask for strict
 * durability.
 *
 * t544: WebKit can end a transaction by itself, and that connection then never serves another one (nor does any other
 * connection to the database, while this one is open). So the connection is closed in the abort event itself, before
 * any other code can start something on it, and what was open on it is stopped. The same happens when `signal` stops a
 * transaction that had no answer yet, because the browser may have ended it unheard. The caller is then told at once.
 * With `repeats` the whole `body` (its reads and checks too) then runs again on a new connection, a few times (a stop
 * by the signal of another step does not count). The browser's word is no proof that nothing was stored, so a repeated
 * `body` must also be right when its own earlier values are already there.
 *
 * `label` is the caller's name for the operation (a code name). It changes nothing here: the transaction census
 * (`transaction-census.ts`) reads it while the transaction is started, to name the transaction in its diagnostics.
 */
export async function runTransaction<T>(
  source: Connection | Writer,
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
  label?: string,
  repeats = mode === "readonly",
): Promise<T> {
  let since: number | undefined;
  let database = "";
  for (let tries = 1; ;) {
    const lifetime = connectionState(backingConnection(source)).lifetime();
    const about = { label, mode, stores, tries };
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each try replaces the one the browser ended
      const db = await openLive(source, signal);
      database = db.name;
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above
      const result = await runOnce(source, db, about, initial, body, signal);
      if (since !== undefined)
        report({ ...about, event: "resumed", database, durationMs: Date.now() - since });
      return result;
    } catch (error) {
      if (!isError(error) || !endedByBrowser.has(error)) throw error;
      // Without an end of its own the step is not used up: it goes on for as long as the others give up.
      const beside = endedBeside.has(error);
      const pause = PAUSES_MS[beside ? 0 : tries - 1];
      since ??= Date.now();
      if (!repeats || pause === undefined || signal?.aborted === true) {
        report({ ...about, event: "lost", database, durationMs: Date.now() - since });
        throw error;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above
      await rest(pause * (0.5 + Math.random()), signal);
      // Closed by its owner meanwhile: nobody would close a connection opened now.
      if (lifetime.aborted) throw error;
      if (!beside) tries += 1;
    }
  }
}

// oxlint-disable-next-line eslint/max-params -- One try gets what the whole step was given.
function runOnce<T>(
  source: Connection | Writer,
  db: IDBDatabase,
  about: Pick<BrowserAbort, "label" | "mode" | "stores" | "tries">,
  initial: T,
  body: Body<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const { label, mode, stores } = about;
  return new Promise<T>((resolve, reject) => {
    // In the turn that starts the transaction: from here on the listener below sees the signal.
    signal?.throwIfAborted();
    let tx: IDBTransaction;
    try {
      tx = labelled(label, () =>
        mode === "readwrite"
          ? db.transaction([...stores], mode, { durability: "strict" })
          : db.transaction([...stores], mode),
      );
    } catch (error) {
      reject(asError(error, "could not start a transaction"));
      return;
    }
    const started = Date.now();
    const others = open.get(db) ?? new Set();
    open.set(db, others);
    let result = initial;
    let failure: Error | undefined;
    let reported: DOMException | null | undefined;
    let stopped = false;
    let answered = false;
    /** Whether Rime ended the transaction. If not, it had ended or was committing already, and its own event tells. */
    const cancel = (): boolean => {
      try {
        if (!stopped) tx.abort();
        stopped = true;
      } catch {
        // Too late.
      }
      return stopped;
    };
    const fail = (error: unknown): void => {
      failure ??= asError(error, "storage failure");
      cancel();
    };
    /**
     * The connection has to go, now. What is open on it is stopped first: a transaction that is stopped after the close
     * can keep the connection open in WebKit, and with it every later one waiting.
     */
    const replace = (beside: boolean): void => {
      for (const stopEach of others) stopEach(beside);
      connectionState(backingConnection(source)).replace(db);
    };
    const abort = (): void => {
      fail(signal?.reason);
      // The browser may have ended a transaction without an answer already, and this realm has not heard of it yet. Its
      // event would look like Rime's own abort, and the connection would never serve anything again.
      if (stopped && !answered) replace(true);
    };
    const end = (): void => {
      signal?.removeEventListener("abort", abort);
      others.delete(stop);
    };
    /** The connection has to go. WebKit may never answer this abort, so nothing waits for its event. */
    function stop(beside: boolean): void {
      if (!cancel()) return;
      end();
      giveUp(tx);
      if (signal?.aborted === true) failure ??= asError(signal.reason, "storage failure");
      const error = failure ?? browserEnd(new DOMException("aborted", "AbortError"));
      if (beside) endedBeside.add(error);
      reject(error);
    }
    others.add(stop);
    signal?.addEventListener("abort", abort, { once: true });
    tx.addEventListener(
      "success",
      () => {
        answered = true;
      },
      { capture: true },
    );
    tx.addEventListener("error", ({ target }) => {
      if (target instanceof IDBRequest) reported ??= target.error;
    });
    tx.addEventListener("complete", () => {
      end();
      resolve(result);
    });
    tx.addEventListener("abort", () => {
      end();
      const error = failure ?? tx.error ?? new DOMException("aborted", "AbortError");
      // Not `failure`: a signal may fire between the browser's abort and this event.
      if (!stopped && endedAlone(tx, reported)) {
        if (failure === undefined) browserEnd(error);
        replace(false);
        report({
          ...about,
          event: "aborted",
          database: db.name,
          durationMs: Date.now() - started,
        });
      }
      reject(error);
    });
    try {
      body(
        tx,
        (value) => {
          result = value;
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}

/** The connection as it is in the turn that uses it: one replaced while the caller waited for it is not used. */
async function openLive(
  source: Connection | Writer,
  signal: AbortSignal | undefined,
): Promise<IDBDatabase> {
  const state = connectionState(backingConnection(source));
  let db: IDBDatabase;
  do {
    // oxlint-disable-next-line eslint/no-await-in-loop -- again only after a replacement in between
    db = await cancellable(state.open, signal);
  } while (state.replaced(db));
  return db;
}

async function cancellable(
  acquire: () => Promise<IDBDatabase>,
  signal: AbortSignal | undefined,
): Promise<IDBDatabase> {
  const opening = async (): Promise<IDBDatabase> => {
    try {
      return await acquire();
    } catch (error) {
      // Nothing was started: another storage server had the file at that moment.
      if (error instanceof DOMException && error.name === "UnknownError") browserEnd(error);
      throw error;
    }
  };
  if (signal === undefined) return opening();
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = (): void => {
    cancelled.reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([opening(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function rest(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(asError(signal?.reason, "storage failure"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
