/**
 * B1: an IndexedDB transaction that never settles (no `complete`, `error` or `abort`, even after
 * `tx.abort()`), as in the installed iOS PWA. Two tools live here:
 *
 * - An opt-in mark on an `AbortSignal` (`interactiveSignal`). A transaction run with a marked signal settles
 *   when the signal aborts: on its timeout it rejects at once with `StorageStalledError` (it still calls
 *   `tx.abort()`), and the cached connection is dropped. Only the page's interactive paths mark their signal
 *   (the confirmation's mailbox submit/read, the approval watcher's reads, the page's diagnostics). A Writer
 *   (registration) source never settles early, whatever its signal.
 * - A count of open transactions in this realm, and an optional journal of the transactions still unsettled
 *   `STALL_JOURNAL_MS` after they started. The page journals into localStorage (another backend), so a stall
 *   can be shown and copied into the ring later.
 *
 * A readwrite that settled early has an **unknown** outcome: the engine may still commit it. Callers must say
 * that saving could not be confirmed, never that nothing was saved.
 */
import type { StoreName } from "./schema.ts";

/** The interactive paths that may settle on their timeout. Names are code constants, safe for diagnostics. */
export const STALL_OPS = [
  "mailbox-submit",
  "mailbox-read",
  "mailbox-list",
  "diagnostics-read",
  "diagnostics-write",
] as const;
export type StallOp = (typeof STALL_OPS)[number];

/** The timeout of one interactive storage call (unchanged from the timeouts these paths used before). */
export const INTERACTIVE_STORAGE_MS = 2000;
/** A transaction still unsettled this long after it started goes into the journal. */
export const STALL_JOURNAL_MS = 3000;

/** A marked storage call did not settle within its timeout. For a readwrite the outcome is unknown. */
export class StorageStalledError extends Error {
  override readonly name = "StorageStalledError";
  constructor(
    readonly op: StallOp,
    readonly mode: IDBTransactionMode,
    options?: ErrorOptions,
  ) {
    super(`storage did not settle in time (${op}, ${mode})`, options);
  }
}

export function isStorageStalled(error: unknown): error is StorageStalledError {
  return error instanceof StorageStalledError;
}

const marks = new WeakMap<AbortSignal, StallOp>();

/**
 * A signal that aborts after `ms` (reason `TimeoutError`) or when `owner` aborts (its reason), marked so that
 * the storage calls given it settle when it aborts. Built without `AbortSignal.any`, which older Safari lacks.
 */
export function interactiveSignal(
  op: StallOp,
  owner?: AbortSignal,
  ms = INTERACTIVE_STORAGE_MS,
): AbortSignal {
  const control = new AbortController();
  const follow = (): void => {
    clearTimeout(timer);
    control.abort(owner?.reason);
  };
  const timer = setTimeout(() => {
    owner?.removeEventListener("abort", follow);
    control.abort(new DOMException("storage timed out", "TimeoutError"));
  }, ms);
  if (owner?.aborted === true) follow();
  else owner?.addEventListener("abort", follow, { once: true });
  marks.set(control.signal, op);
  return control.signal;
}

/** The op a signal was marked with, if any. */
export function settleOp(signal: AbortSignal | undefined): StallOp | undefined {
  return signal === undefined ? undefined : marks.get(signal);
}

/** Keep the mark of `from` on a signal derived from it (`to` aborts whenever `from` does). */
export function carrySettle(from: AbortSignal, to: AbortSignal): AbortSignal {
  const op = marks.get(from);
  if (op !== undefined) marks.set(to, op);
  return to;
}

export function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

export interface StallRecord {
  /** Random ID of this record. */
  id: string;
  op: StallOp | "other";
  stores: StoreName[];
  mode: IDBTransactionMode;
  startedAt: number;
  /** When the signal asked the transaction to abort. */
  abortAt?: number;
  /** When the transaction finally fired `complete` or `abort`. */
  settledAt?: number;
  result?: "complete" | "abort";
}

export interface StallSink {
  /** The transaction is still unsettled `STALL_JOURNAL_MS` after it started. */
  unsettled(record: StallRecord): void;
  /** A transaction given to `unsettled` settled after all. */
  settled(record: StallRecord): void;
}

let sink: StallSink | undefined;
let open = 0;

/** Journal unsettled transactions of this realm into `next` (or stop without it). */
export function watchStalls(next?: StallSink): void {
  sink = next;
}

/** Transactions of this realm that were created and have not fired `complete` or `abort` yet. */
export function openTransactions(): number {
  return open;
}

export interface TrackedTransaction {
  aborting(): void;
  settled(result: "complete" | "abort"): void;
}

export function trackTransaction(
  stores: readonly StoreName[],
  mode: IDBTransactionMode,
  op: StallOp | undefined,
): TrackedTransaction {
  open += 1;
  const watching = sink;
  const startedAt = Date.now();
  let abortAt: number | undefined;
  let reported: StallRecord | undefined;
  let done = false;
  const timer =
    watching === undefined
      ? undefined
      : setTimeout(() => {
          if (done) return;
          const record: StallRecord = {
            id: crypto.randomUUID(),
            op: op ?? "other",
            stores: [...stores],
            mode,
            startedAt,
            ...(abortAt !== undefined && { abortAt }),
          };
          reported = record;
          report(() => {
            watching.unsettled({ ...record });
          });
        }, STALL_JOURNAL_MS);
  return {
    aborting() {
      abortAt ??= Date.now();
    },
    settled(result) {
      if (done) return;
      done = true;
      open -= 1;
      clearTimeout(timer);
      if (reported === undefined) return;
      const record = { ...reported, ...(abortAt !== undefined && { abortAt }) };
      report(() => {
        watching?.settled({ ...record, settledAt: Date.now(), result });
      });
    },
  };
}

/** Diagnostics only: a failing sink never changes the transaction. */
function report(write: () => void): void {
  try {
    write();
  } catch {
    // ignored
  }
}
