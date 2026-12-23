/**
 * B1: an IndexedDB transaction that never settles (no `complete`, `error` or `abort`, even after
 * `tx.abort()`), as in the installed iOS PWA. `runTransaction` settles on those events, or at once when a signal
 * stops a transaction that had no answer yet (t544). One that had, or that is committing, still waits for its event.
 *
 * `settleOnStall` races one interactive storage call of the page against its timeout: the call gets the signal
 * (so the transaction is still asked to abort, as before), and the returned promise rejects at once with
 * `StorageStalledError` when the timeout fires, whether or not the engine ever answers. It is used only at the
 * page's interactive call sites (the confirmation's mailbox submit and read, the approval watcher's reads, the
 * connect sheet's mailbox reads, the page's diagnostics, the probe of the main database). Everything else settles as
 * `runTransaction` does.
 *
 * This module and its callers stay outside the sync-rules validation closure (the storage files reachable from
 * `lib/sync`): the transaction layer itself is unchanged.
 *
 * A readwrite that settled early has an **unknown** outcome: the engine may still commit it. Callers must say
 * that saving could not be confirmed, never that nothing was saved.
 *
 * A call still unsettled `STALL_JOURNAL_MS` after it started is given to the journal sink, if one is installed
 * (the page journals into localStorage), and so is one that failed earlier because of its timeout: a stopped
 * transaction without an answer now ends at once (t544). Only the calls made through `settleOnStall` are journaled.
 */
import { STORES, type StoreName } from "./schema.ts";

/**
 * The interactive calls that settle on their timeout, with the widest scope their transactions use. A call can be
 * stuck in an earlier, narrower transaction: the submit first reads the current device (readonly) and only then
 * opens its readwrite. The journal records this static scope, not the transaction that was actually waiting.
 */
const STALL_SCOPES = {
  "mailbox-submit": {
    mode: "readwrite",
    stores: [
      STORES.meta,
      STORES.deviceAccounts,
      STORES.deviceKeys,
      STORES.approvalMailbox,
      STORES.permissionLog,
    ],
  },
  "mailbox-read": { mode: "readonly", stores: [STORES.approvalMailbox] },
  "mailbox-list": { mode: "readonly", stores: [STORES.approvalMailbox] },
  "diagnostics-read": { mode: "readonly", stores: [STORES.workerDiagnostics] },
  "diagnostics-write": { mode: "readwrite", stores: [STORES.workerDiagnostics] },
  // B1 (t442 option 5): a tiny readwrite of the main database before decisions are offered (`main-db-probe.ts`).
  "main-db-probe": { mode: "readwrite", stores: [STORES.workerDiagnostics] },
} as const satisfies Record<
  string,
  { mode: "readonly" | "readwrite"; stores: readonly StoreName[] }
>;
export type StallOp = keyof typeof STALL_SCOPES;
/** Names are code constants, safe for diagnostics. */
export const STALL_OPS = [
  "mailbox-submit",
  "mailbox-read",
  "mailbox-list",
  "diagnostics-read",
  "diagnostics-write",
  "main-db-probe",
] as const satisfies readonly StallOp[];

/** The timeout of one interactive storage call (unchanged from the timeouts these paths used before). */
export const INTERACTIVE_STORAGE_MS = 2000;
/** A call still unsettled this long after it started goes into the journal. */
export const STALL_JOURNAL_MS = 3000;

/** An interactive storage call did not settle within its timeout. For a readwrite the outcome is unknown. */
export class StorageStalledError extends Error {
  override readonly name = "StorageStalledError";
  constructor(
    readonly op: StallOp,
    readonly mode: "readonly" | "readwrite",
    options?: ErrorOptions,
  ) {
    super(`storage did not settle in time (${op}, ${mode})`, options);
  }
}

export function isStorageStalled(error: unknown): error is StorageStalledError {
  return error instanceof StorageStalledError;
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new DOMException("aborted", "AbortError");
}

/**
 * Run `work` with a signal that aborts after `ms` (reason `TimeoutError`) or when `owner` aborts (its reason).
 * The result settles with `work`, or at once when that signal aborts: with `StorageStalledError` on the timeout,
 * with the owner's reason otherwise. `work` keeps running either way. Built without `AbortSignal.any`, which
 * older Safari lacks.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- one lifetime owns the timer, the owner and the race
export function settleOnStall<T>(
  op: StallOp,
  work: (signal: AbortSignal) => Promise<T>,
  owner?: AbortSignal,
  ms = INTERACTIVE_STORAGE_MS,
): Promise<T> {
  const { mode } = STALL_SCOPES[op];
  const control = new AbortController();
  const follow = (): void => {
    control.abort(owner?.reason);
  };
  const timer = setTimeout(() => {
    control.abort(new DOMException("storage timed out", "TimeoutError"));
  }, ms);
  const tracked = track(op);
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      owner?.removeEventListener("abort", follow);
      control.signal.removeEventListener("abort", aborted);
    };
    function aborted(): void {
      const reason: unknown = control.signal.reason;
      const timedOut = reason instanceof DOMException && reason.name === "TimeoutError";
      tracked.aborting(timedOut);
      stop();
      reject(timedOut ? new StorageStalledError(op, mode, { cause: reason }) : asError(reason));
    }
    control.signal.addEventListener("abort", aborted, { once: true });
    if (owner?.aborted === true) follow();
    else owner?.addEventListener("abort", follow, { once: true });
    void (async () => {
      try {
        const value = await work(control.signal);
        tracked.settled("ok");
        stop();
        resolve(value);
      } catch (error) {
        tracked.settled("failed");
        stop();
        reject(asError(error));
      }
    })();
  });
}

export interface StallRecord {
  /** Random ID of this record. */
  id: string;
  op: StallOp;
  /** The call's static scope (see `STALL_SCOPES`), not proof of which transaction was waiting. */
  stores: StoreName[];
  mode: "readonly" | "readwrite";
  startedAt: number;
  /**
   * When the wrapper's timeout (or the owner) aborted the call's signal. It does not prove that a transaction existed
   * or that `tx.abort()` ran (the call may still have been opening the database).
   */
  abortAt?: number;
  /** When the call finally settled. */
  settledAt?: number;
  result?: "ok" | "failed";
}

export interface StallSink {
  /** The call is still unsettled `STALL_JOURNAL_MS` after it started, or its timeout ended it before that. */
  unsettled(record: StallRecord): void;
  /** A call given to `unsettled` settled after all. */
  settled(record: StallRecord): void;
}

let sink: StallSink | undefined;

/** Journal the unsettled interactive calls of this realm into `next` (or stop without it). */
export function watchStalls(next?: StallSink): void {
  sink = next;
}

interface Tracked {
  /** The call's signal aborts, because of its own timeout or of the owner. */
  aborting(timedOut: boolean): void;
  settled(result: "ok" | "failed"): void;
}

function track(op: StallOp): Tracked {
  const { mode, stores } = STALL_SCOPES[op];
  const watching = sink;
  const startedAt = Date.now();
  let abortAt: number | undefined;
  let expired = false;
  let reported: StallRecord | undefined;
  let done = false;
  const unsettled = (): void => {
    const record: StallRecord = {
      id: crypto.randomUUID(),
      op,
      stores: [...stores],
      mode,
      startedAt,
      ...(abortAt !== undefined && { abortAt }),
    };
    reported = record;
    report(() => {
      watching?.unsettled({ ...record });
    });
  };
  const timer = watching === undefined ? undefined : setTimeout(unsettled, STALL_JOURNAL_MS);
  return {
    aborting(timedOut) {
      abortAt ??= Date.now();
      expired = timedOut;
    },
    settled(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // The timeout itself ended the call: it did not answer for that long, and nothing is left to wait for.
      if (reported === undefined && expired && result === "failed") unsettled();
      if (reported === undefined) return;
      const record = { ...reported, ...(abortAt !== undefined && { abortAt }) };
      report(() => {
        watching?.settled({ ...record, settledAt: Date.now(), result });
      });
    },
  };
}

/** Diagnostics only: a failing sink never changes the call. */
function report(write: () => void): void {
  try {
    write();
  } catch {
    // ignored
  }
}
