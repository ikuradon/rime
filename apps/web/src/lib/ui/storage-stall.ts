/**
 * B1: what the page does when this device's IndexedDB does not answer (a transaction that never settles in the
 * installed iOS PWA). Restarting the app cleared it on the device; reloading the page is not enough, because a
 * new connection behaves the same until the process that holds the stuck transaction ends.
 */
import {
  probeMainDatabase,
  StorageStalledError,
  type Connection,
  type MainDbProbe,
  type WorkerDiagnostics,
} from "../storage/index.ts";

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

/**
 * How long the connect sheet waits for the permission-log read behind the result of a completed job before it
 * states only the server-confirmed completion (the unknown result). The same bound as the outcome fetch.
 */
export const COMPLETED_RESULT_MS = 4000;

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

/**
 * B1 (t442 option 5): one probe of the main database's readwrite (`probeMainDatabase`, at most about 2 s). It leaves a
 * `main-db-probe` row with its result and time; a probe that timed out leaves a second row with the same `attempt`
 * when it finally settles (`settled`, which never rejects).
 */
export async function probeWithRows(
  db: Connection,
  diagnostics?: Pick<WorkerDiagnostics, "local">,
): Promise<MainDbProbe> {
  const attempt = crypto.randomUUID();
  const probe = await probeMainDatabase(db);
  diagnostics?.local("main-db-probe", {
    attempt,
    op: "main-db-probe",
    result: probe.result,
    durationMs: probe.durationMs,
  });
  if (probe.result !== "timeout") return probe;
  const settled = (async () => {
    const late = await probe.settled;
    diagnostics?.local("main-db-probe", { attempt, op: "main-db-probe", ...late });
    return late;
  })();
  return { ...probe, settled };
}

/** How long 「URI を作る」 waits for the bunker URI before it asks whether the main database still answers. */
export const BUNKER_URI_MS = 4000;
