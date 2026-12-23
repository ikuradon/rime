/**
 * B1: what the page does when this device's IndexedDB does not answer (a transaction that never settles in the
 * installed iOS PWA). Restarting the app cleared it on the device; reloading the page is not enough, because a
 * new connection behaves the same until the process that holds the stuck transaction ends.
 */
import { StorageStalledError } from "../storage/index.ts";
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
