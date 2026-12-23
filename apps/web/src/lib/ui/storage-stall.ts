/**
 * B1: what the page does when this device's IndexedDB does not answer (a transaction that never settles in the
 * installed iOS PWA). Restarting the app cleared it on the device; reloading the page is not enough, because a
 * new connection behaves the same until the process that holds the stuck transaction ends.
 */
import { Connection, probeMainDatabase, StorageStalledError } from "../storage/index.ts";
import { sleep } from "./time.ts";

/**
 * The UI watchdog over the confirmation's mailbox submit. The submit is two transactions (the current-device read
 * and the readwrite) that share one 2 s interactive signal, so with the settling transactions it ends by about
 * 2 s. Three times that bound never fires in a working build, and it still frees the buttons and shows the notice
 * if a stall escapes the transaction layer (the investigation proposed about 6 s).
 */
export const SUBMIT_WATCHDOG_MS = 6000;

/** The outcome of the decision is unknown: the readwrite may still commit. Never say that it was not saved. */
export const SAVE_STALLED_NOTICE =
  "この端末の保存が応答しません。判断を保存できたかは確認できていません。アプリを終了して開き直してください。";
export const READ_STALLED_NOTICE =
  "この端末の保存が応答しません。アプリを終了して開き直してください。";

/** Beside a list that was read before the storage stopped answering. */
export const OLD_BELOW = "下の表示は、今の状態と違うことがあります。";

/**
 * How long the confirmation waits for the signature-expiry classification of a completed job (a read of the local
 * ledger) before it shows the server-confirmed 「処理済み」 instead. The same bound as the outcome fetch.
 */
export const EXPIRY_CLASSIFY_MS = 4000;

/** Settle with `work`, or with `fallback` after `ms` (or if `work` fails). `work` keeps running either way. */
export function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      resolve(fallback);
    }, ms);
    work
      .then(resolve, () => {
        resolve(fallback);
      })
      .finally(() => {
        clearTimeout(timer);
      });
  });
}

/** Settle with `work`, or reject with `StorageStalledError` after `ms`. `work` keeps running either way. */
export function storageWatchdog<T>(work: Promise<T>, ms = SUBMIT_WATCHDOG_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StorageStalledError("mailbox-submit", "readwrite"));
    }, ms);
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
    });
  });
}

/** How often a wait that includes local writes asks whether the main database still answers. */
export const WAIT_CHECK_MS = 15_000;

/**
 * Wait for `work` while the main database answers. It is asked again after every `WAIT_CHECK_MS`, and one that does not
 * answer ends the wait with `StorageStalledError`; `work` keeps running. The elapsed time alone proves nothing: when an
 * app returns from the background, its old timers are due at once.
 */
export async function whileAnswering<T>(
  work: Promise<T>,
  answers: () => Promise<boolean>,
): Promise<T> {
  const done = work.then((value) => ({ value }));
  /* oxlint-disable eslint/no-await-in-loop -- one question at a time */
  for (;;) {
    const timer = new AbortController();
    const outcome = await Promise.race([done, sleep(WAIT_CHECK_MS, timer.signal)]).finally(() => {
      timer.abort();
    });
    if (outcome !== undefined) return outcome.value;
    if (!(await answers())) throw new StorageStalledError("main-db-probe", "readwrite");
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

/** How long 「URI を作る」 waits for the bunker URI before it asks whether the main database still answers. */
export const BUNKER_URI_MS = 4000;

/** How long a page waits for what it shows before it asks whether the main database still answers (`tellStall`). */
export const PAGE_READ_MS = 4000;

/**
 * Settles with `work`, which this never stops. While `work` runs, `show` is told whether the main database answers: a
 * page that stands at 「読み込んでいます…」 then says why. The wait alone proves nothing, because `work` may wait for the
 * server. The question goes through a connection of its own, so that ending it ends nothing of the page, and only while
 * the page is visible (a hidden or freezing page starts no readwrite). One without an answer waits on until
 * the storage answers, `work` ends or the page is hidden: ending it at its timeout would close the connection (t544),
 * and the next one would follow every few seconds. Unlike `DecisionGuard`, it is not replaced after a pause.
 */
export function tellStall<T>(work: Promise<T>, show: (stalled: boolean) => void): Promise<T> {
  const over = new AbortController();
  void ask(over.signal, show);
  return work.finally(() => {
    over.abort();
    show(false);
  });
}

async function ask(over: AbortSignal, show: (stalled: boolean) => void): Promise<void> {
  let db: Connection | undefined;
  /* oxlint-disable eslint/no-await-in-loop -- never a second question behind an unanswered one */
  for (;;) {
    await sleep(PAGE_READ_MS, over);
    if (over.aborted) break;
    if (document.visibilityState !== "visible") continue;
    const until = new AbortController();
    const withdraw = (): void => {
      if (over.aborted || document.visibilityState !== "visible") until.abort();
    };
    over.addEventListener("abort", withdraw, { once: true });
    document.addEventListener("visibilitychange", withdraw);
    const probe = await probeMainDatabase((db ??= new Connection()), until.signal);
    // A withdrawn question says nothing about the storage.
    if (!until.signal.aborted) show(probe.result === "timeout");
    await Promise.race([probe.settled, aborted(over)]);
    over.removeEventListener("abort", withdraw);
    document.removeEventListener("visibilitychange", withdraw);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  db?.close();
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener("abort", () => {
        resolve();
      });
  });
}
