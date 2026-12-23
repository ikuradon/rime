// oxlint-disable eslint/max-lines, import/max-dependencies -- the watcher, its R1d diagnostics and the sheet hold (held/recheck, docs/ui-sheets.md 3.4) share one lifetime
import type { JobOutcome } from "@rime/api-types";
import { Jobs } from "../signer/jobs.ts";
import { current } from "../signer/ledger.ts";
import { requestExpiredNotice } from "../signer/shared-proposal.ts";
import { historyFromOutcome } from "../sync/shared-state.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import {
  SHARED_APPROVAL_CHANNEL,
  SharedMailbox,
  sharedHint,
  type SharedApprovalRow,
} from "../worker/shared-mailbox.ts";
import { WorkerDiagnostics, type DiagnosticFields } from "../worker/diagnostics.ts";
import { isStorageStalled, settleOnStall } from "../storage/index.ts";
import { measureConfirmationRead, outcomeHttp } from "./confirmation-diagnostics.ts";
import {
  pageDocument,
  workerRunQuestion,
  type SurfaceHead,
  type WorkerRunQuestion,
} from "./approval-diagnostics.ts";
import { WORKER_RUN_FIELD } from "../worker/worker-run.ts";
import { replacing } from "./worker-update.ts";
import { confirmUrl, parseConfirmQuery } from "./confirm-contract.ts";
import type { Account } from "./account-flow.ts";
import { within } from "./storage-stall.ts";

type Hint = NonNullable<ReturnType<typeof sharedHint>>;
/**
 * The automatic navigation to a confirmation is offered on home only (docs/r1d2-plan.md 2). Every other screen and
 * every sheet shows the banner or the band, and the user opens the confirmation from there.
 */
const isHome = (pathname: string): boolean => pathname === "/";
/** The newest first: its app is the one that most likely still waits (30 to 60 s), and its notice is on top. */
const newestFirst = (a: SharedApprovalRow, b: SharedApprovalRow): number =>
  b.deadline - a.deadline || a.job.localeCompare(b.job);
const visitKey = ({ job, fence }: SharedApprovalRow) => `${job}:${fence}`;
type PageUrl = Pick<Location, "pathname" | "search">;

/** `settled`: none while a newer worker is about to replace it. */
async function expectedWorker(settled = false): Promise<ServiceWorker | null> {
  const container = navigator.serviceWorker;
  if (container === undefined) return null;
  const origin = location.origin;
  const registration = await container.getRegistration(`${origin}/`);
  if (settled && replacing(registration)) return null;
  const worker = container.controller ?? registration?.active;
  return registration?.scope === `${origin}/` && worker?.scriptURL === `${origin}/service-worker.js`
    ? worker
    : null;
}

/**
 * Wake the expected worker with `hint`. A run ID question (R1d-2) only rides on this message: when no worker is
 * expected, nothing is sent at all, and when the question cannot be attached or sent, the plain hint is still sent.
 * A tick does not wake a worker that is being replaced (t521): the new one gets it on `controllerchange`. A decision
 * (`approval.resume`) does not wait.
 */
export async function wakeApproval(
  hint: Hint,
  question?: WorkerRunQuestion,
  /** Checked again once the worker is known, right before sending (the page may have stopped meanwhile). */
  still: () => boolean = () => true,
): Promise<void> {
  let worker: ServiceWorker | null;
  try {
    worker = await expectedWorker(hint.type === "approval.tick");
  } catch {
    worker = null;
  }
  if (worker === null) {
    question?.unsent();
    return;
  }
  // Stopped meanwhile: nothing is sent, and the unsent question writes no row (it was never attached).
  if (!still()) return;
  const attached = question?.attach(worker);
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's own worker
    if (attached === undefined) worker.postMessage(hint);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's own worker
    else worker.postMessage({ ...hint, [WORKER_RUN_FIELD]: attached.nonce }, [attached.port]);
  } catch {
    // Opener, resume, or the next visible tick tries again.
    if (attached === undefined) return;
    question?.failed();
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's own worker
      worker.postMessage(hint);
    } catch {
      // As above.
    }
  }
}

/** These hints wake a read. The mailbox and server outcome still govern the form. */
export function listenForSharedChanges(
  account: Account,
  refresh: () => void,
  job?: string,
): () => void {
  const diagnostics = new WorkerDiagnostics(account.rt.db);
  const channel = new BroadcastChannel(SHARED_APPROVAL_CHANNEL);
  const worker = navigator.serviceWorker;
  let stopped = false;
  const receive = async (event: MessageEvent<unknown>, broadcast: boolean): Promise<void> => {
    const hint = sharedHint(event.data);
    if (
      hint?.type !== "approval.changed" ||
      hint.account !== account.accountId ||
      (job !== undefined && hint.job !== job)
    )
      return;
    // BroadcastChannel already restricts delivery to the same origin and storage partition.
    const valid =
      event.isTrusted &&
      (broadcast ||
        (event.source !== null && event.source === (await expectedWorker().catch(() => null))));
    if (stopped) return;
    const transport = broadcast ? "approval-broadcast" : "approval-message";
    diagnostics.local(`${transport}-${valid ? "received" : "ignored"}`, { job: hint.job });
    if (valid) refresh();
  };
  const message = (event: MessageEvent<unknown>) => {
    void receive(event, false);
  };
  const broadcast = (event: MessageEvent<unknown>) => {
    void receive(event, true);
  };
  worker?.addEventListener("message", message);
  channel.addEventListener("message", broadcast);
  return () => {
    stopped = true;
    worker?.removeEventListener("message", message);
    channel.close();
  };
}

export function approvalOutcome(
  account: Account,
  job: string,
  diagnostics?: WorkerDiagnostics,
  /** The watcher and the navigation keep 4 s; only a pressed decision asks for more (`submitSharedChoice`). */
  timeoutMs = 4000,
): Promise<JobOutcome> {
  const signal = AbortSignal.timeout(timeoutMs);
  const jobs = new Jobs(account.api.withSignal(signal));
  if (diagnostics === undefined) return jobs.outcome(job);
  const attempt = crypto.randomUUID();
  diagnostics.local("confirmation-outcome-started", { job, attempt });
  return jobs.outcome(job).then(
    (outcome) => {
      diagnostics.local("confirmation-outcome", {
        job,
        attempt,
        result: outcome.state,
        http: "2xx",
      });
      return outcome;
    },
    (error: unknown) => {
      diagnostics.local("confirmation-outcome", {
        job,
        attempt,
        result: signal.aborted ? "timeout" : "failed",
        http: outcomeHttp(error),
      });
      throw error;
    },
  );
}

/** How a completed request ended, as the encrypted history of the server's selected response says. */
export type EndResult =
  | "approved"
  | "denied"
  /** Rime answered by the saved permissions. Nobody was asked. */
  | "automatic"
  | "refused"
  /** A repeated request, answered with the response of the first one. That may have been a refusal. */
  | "replayed"
  | "failed"
  | "signature_expired";

/**
 * Match the encrypted history to the server's selected response. The outcome alone does not tell an approval from a
 * refusal. Undefined means this device cannot confirm it (yet).
 */
export async function endResult(
  account: Account,
  outcome: JobOutcome,
  diagnostics?: WorkerDiagnostics,
): Promise<EndResult | undefined> {
  if (outcome.state !== "completed" || outcome.response_event_id === undefined) return undefined;
  const { shared } = await (diagnostics === undefined
    ? current(account.log)
    : measureConfirmationRead(diagnostics, outcome.job_id, "ledger", () => current(account.log)));
  const saved = shared?.history.get(outcome.job_id);
  if (saved !== undefined) {
    const confirmed = historyFromOutcome(saved, outcome);
    return confirmed === undefined ? undefined : resultOf(confirmed);
  }
  for (const candidate of shared?.historyCandidates.values() ?? []) {
    const confirmed = historyFromOutcome(candidate, outcome);
    if (confirmed !== undefined) return resultOf(confirmed);
  }
  return undefined;
}

function resultOf({
  record,
}: NonNullable<ReturnType<typeof historyFromOutcome>>): EndResult | undefined {
  if (record.kind !== "job_history") return undefined;
  if (record.mode === "replay") return "replayed";
  const manual = record.mode === "manual";
  if (record.result === "ok") return manual ? "approved" : "automatic";
  if (
    (record.display.eventKind === 27235 || record.display.eventKind === 24242) &&
    record.display.summary === requestExpiredNotice
  )
    return "signature_expired";
  if (record.result !== "denied") return "failed";
  return manual ? "denied" : "refused";
}

/** The server gives a new job this long, from the moment it received the request (`JOB_LIFETIME`, rime-server). */
const JOB_LIFETIME_SEC = 120;
/** The first wait of a job records `validUntilMax` as the job's deadline plus this (`signer/shared-job.ts`). */
const FIRST_WAIT_MARGIN_SEC = 3600;
/** The longest approval lifetime the server accepts (`RIME_JOB_APPROVAL_TIMEOUT_SECONDS`, 120 to 3600). */
const MAX_APPROVAL_LIFETIME_SEC = 3600;

/**
 * When the server received the request. The first wait can be recorded well after that (a lost or stopped wake is
 * offered again after 30 s), but its `validUntilMax` is fixed from the receipt: received + 120 + 3600. A later round
 * records the approval deadline instead, which is never more than the longest approval lifetime (3600) after the
 * record was signed, so the two cannot be confused under any configured lifetime; such a record counts from its own
 * signed time. The value can be trusted because the record is signed by one of the account's devices, which computes
 * it from the deadline the server gave. It is wrong if the server's job lifetime changes without this constant.
 * The time the request spent between the app and the server is not known.
 */
export async function requestArrivedAt(account: Account, job: string): Promise<number | undefined> {
  return arrivedAt(await current(account.log), job);
}

function arrivedAt({ shared }: PermissionSnapshot, job: string): number | undefined {
  const times = [...(shared?.pendingApprovals.values() ?? [])].flatMap(({ record, createdAt }) => {
    if (record.kind !== "approval_pending" || record.jobId !== job) return [];
    const firstWait = record.validUntilMax - createdAt > MAX_APPROVAL_LIFETIME_SEC;
    return [
      firstWait ? record.validUntilMax - FIRST_WAIT_MARGIN_SEC - JOB_LIFETIME_SEC : createdAt,
    ];
  });
  return times.length === 0 ? undefined : Math.min(...times);
}

/**
 * What the confirmation page tells about one wait of a request, from a single read of the ledger. `reconnected`: the user
 * was asked before, and a connection of the app was approved between that wait and this one, so the earlier answer does
 * not count (4.4.7). It is absent while the ledger does not have this wait. A checkpoint can drop the earlier wait; then
 * the page does not know, and says nothing.
 */
export async function requestRecord(
  account: Account,
  job: string,
  fence: number,
): Promise<{ arrivedAt: number | undefined; reconnected?: boolean }> {
  const snapshot = await current(account.log);
  const waits = [...(snapshot.shared?.pendingApprovals.values() ?? [])].filter(
    ({ record }) => record.jobId === job,
  );
  const wait = waits.find(({ record }) => record.approvalFence === fence);
  const arrived = arrivedAt(snapshot, job);
  if (wait === undefined) return { arrivedAt: arrived };
  const { client } = wait.record;
  const connections = [...snapshot.pending.values()].flatMap(({ originSeq, record }) =>
    record.kind === "decision" && record.client === client && record.effect?.kind === "connect"
      ? [originSeq]
      : [],
  );
  connections.push(snapshot.connectionSeq?.(client) ?? 0);
  return {
    arrivedAt: arrived,
    reconnected: waits.some(
      ({ originSeq, record }) =>
        record.approvalFence < fence &&
        connections.some((seq) => originSeq < seq && seq < wait.originSeq),
    ),
  };
}

/** The newest other request that still waits for this device's decision, by the mailbox and the server. */
export async function nextApproval(account: Account, ended: string): Promise<string | undefined> {
  const rows = await settleOnStall("mailbox-list", (signal) =>
    new SharedMailbox(account.rt.db).list(account.accountId, account.key.publicKey, signal),
  );
  const waiting = rows
    .filter((row) => row.job !== ended && row.phase === "ready" && row.deadline > account.api.now())
    .toSorted(newestFirst);
  // A stale or unreachable row must not hide the ones after it.
  const open = await Promise.all(
    waiting.map((row) =>
      approvalOutcome(account, row.job).then(
        (outcome) => undecided(row, outcome, account.api.now()),
        () => false,
      ),
    ),
  );
  const row = waiting.find((_, index) => open[index] === true);
  return row === undefined ? undefined : confirmUrl(account.accountId, row.job, row.deadline);
}

export function matchesApproval(row: SharedApprovalRow, outcome: JobOutcome): boolean {
  return (
    outcome.job_id === row.job &&
    outcome.approval?.fence === row.fence &&
    outcome.approval.deadline === row.deadline
  );
}

export function currentForm(row: SharedApprovalRow, outcome: JobOutcome, now: number): boolean {
  return matchesApproval(row, outcome) && now < row.deadline;
}

/**
 * True only while the server waits for a decision. An approval under a running lease (`open`) is one that a device
 * already processes, so no page opens it by itself. A decision that no device has taken up yet is not visible here.
 */
function undecided(row: SharedApprovalRow, outcome: JobOutcome, now: number): boolean {
  return outcome.state === "awaiting_approval" && currentForm(row, outcome, now);
}

export interface WaitingApproval {
  job: string;
  url: string;
  /** Its confirmation was open in this document. */
  opened: boolean;
}

/** Set when the page opens a confirmation after a return to the front (t541), not by the rule of home. */
export type OpenedBy = "return" | undefined;

export interface SharedApprovalWatchOptions {
  /**
   * True while a sheet holds automatic navigation (docs/ui-sheets.md 3.4): from the start of opening until
   * closing is settled, including a refused back that is being restacked. Read wherever a route is checked.
   */
  held?: () => boolean;
  /**
   * True while leaving the page would take something from the user (unsaved input, a running operation, a guard), or
   * while an address is landing. Then the return to the front leaves the page as it is, with the line 承認待ち.
   */
  stay?: () => boolean;
  /** Every request that waits for this device, newest first, on each change (the line on the confirmation). */
  waiting?: (rows: readonly WaitingApproval[]) => void;
  /**
   * The mailbox did not answer in its time (`true`): what was shown before is taken back, because newer requests may
   * wait. `false` with the next read that succeeds.
   */
  stalled?: (now: boolean) => void;
  /** The mailbox the check reads. Defaults to the account's; the sheet harness passes a fixed one. */
  mailbox?: Pick<SharedMailbox, "list" | "read">;
  /** Where the R1d-2 discovery rows go. Defaults to the account's diagnostics ring. */
  diagnostics?: Pick<WorkerDiagnostics, "local">;
  /** The screen that may navigate on its own. Home (`/`); the sheet harness passes its own page. */
  home?: (pathname: string) => boolean;
}

type CheckTrigger = NonNullable<DiagnosticFields["trigger"]>;
/** The wakes that also ask the controller for its run ID (docs/r1d2-plan.md 4). */
const runQueryTriggers: ReadonlySet<CheckTrigger> = new Set([
  "start",
  "visible",
  "pageshow",
  "controllerchange",
]);

/**
 * R1d-2 (docs/r1d2-plan.md 1): while the page is in the foreground, the mailbox is read again on this period even
 * when it is empty, so a ready approval saved by a push whose hints never reached the page is still found.
 * A read only reads IndexedDB: it neither wakes the worker nor asks the server.
 */
export const APPROVAL_POLL_MS = 2000;
/** Waits before the next periodic read after 1, 2 and 3 or more failed reads in a row; a success returns to 2 s. */
export const APPROVAL_POLL_BACKOFF_MS = [5000, 10_000, 15_000] as const;

/**
 * t541: a tap on a notice brings Rime to the front, but iOS does not always deliver the notice's address. The page
 * waits this long for the address, then opens the newest waiting request itself, from any page (docs/ui-sheets.md 3.4).
 */
export const RETURN_WAIT_MS = 1000;
/**
 * Until then after the return, a request that shows up late can still open, and one the server gave no answer about is
 * asked about again. One that got a "no" is not, and neither is a late one that the log could not confirm (the read
 * failed, or took longer than `CHECK_STEP_MS`): it stays in the line of waiting requests.
 */
export const RETURN_WINDOW_MS = 10_000;
/** The parts of a check that have no limit of their own (the ledger, the browser's worker) get this one. */
const CHECK_STEP_MS = 4000;

/** One return to the front. */
interface Arrival {
  /** API time of the return. */
  at: number;
  /** The wait for the address is over. */
  due: boolean;
  /** The requests that already waited here at the end of that wait. */
  rows: Set<string> | undefined;
  /** The requests that got a "no": they do not open in this return, and are not asked about again. */
  refused: Set<string>;
  /** The server still waits for a decision on one of the requests asked about. */
  pending: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Only a visible page with a verified account wakes the worker or offers a confirmation.
 *
 * Two clocks share one read at a time (a trigger that arrives during a read is folded into one follow-up):
 * - the periodic read (`APPROVAL_POLL_MS`), and the read-only triggers `focus` and `resume`, list the mailbox and
 *   update the banner. A job/fence found for the first time in this foreground interval is checked against its
 *   outcome at once, like a hint from the worker (`signal`); an empty or unchanged read sends nothing.
 * - the recovery check (start, visible, pageshow, controllerchange, the sheet release, and while an approval is
 *   pending about every 5 s with a longer wait after a failure) also wakes the worker (`approval.tick`) and asks
 *   for the outcome, as before R1d-2.
 * Hidden, `pagehide` and `freeze` stop both clocks until the return, and a check that started before is not
 * shown or followed and sets no clock.
 *
 * Only home navigates on its own (`home`), and every page once after a real return to the front (`Arrival`). Both open
 * a job/fence at most once, and only after the server has confirmed that it still waits. Home does not open what
 * already waited when the user went there (`wentHome`).
 */
// oxlint-disable eslint/max-lines-per-function -- listeners, ordering and timers share the lifetime of this page
export function watchSharedApprovals(
  account: Account,
  navigate: (url: string, by?: OpenedBy) => void,
  updateBanner: (count: number, url: string | undefined, head?: SurfaceHead) => void,
  {
    held = () => false,
    stay = () => false,
    waiting = () => {},
    stalled = () => {},
    mailbox = new SharedMailbox(account.rt.db),
    diagnostics = new WorkerDiagnostics(account.rt.db),
    home = isHome,
  }: SharedApprovalWatchOptions = {},
) {
  const { accountId, key, api } = account;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const visited = new Set<string>();
  /** Waiting when the user went home. Home leaves them in the line; a return to the front can still open them. */
  const left = new Set<string>();
  const opening = new Set<string>();
  let running = false;
  let queued: { wake: boolean; probe: boolean; trigger: CheckTrigger } | undefined;
  let retry = 5000;
  let readFailures = 0;
  let shownBanner: string | undefined;
  let shownWaiting = "";
  // R1d-2: the ready job/fence pairs already found in this foreground interval. A hidden page ends the interval,
  // and a read that started in an earlier interval does not count as found.
  let interval = 0;
  const found = new Set<string>();
  let runQuery: { trigger: CheckTrigger; job?: string; fence?: number } | undefined;
  // Frozen or hidden by `pagehide` (the document may still report "visible"): no clock and no read until
  // `resume`, `pageshow` or a visible `visibilitychange`.
  let paused = false;
  // Hidden while the document stayed (another app in front). Leaving the document (`pagehide`) does not count: coming
  // back to it from the page cache is a step in the history, not a return to Rime.
  let away = document.visibilityState !== "visible";
  let arrival: Arrival | undefined;
  const visible = () => !stopped && !paused && document.visibilityState === "visible";
  // During the wait for the address, home does not open a request either.
  const canNavigate = () =>
    visible() && arrival?.due !== false && !held() && home(location.pathname);
  const canLand = (from: Arrival) => visible() && arrival === from && from.due && !stay();

  function endArrival(): void {
    clearTimeout(arrival?.timer);
    arrival = undefined;
  }

  function startArrival(): void {
    endArrival();
    const started: Arrival = {
      at: api.now(),
      due: false,
      rows: undefined,
      refused: new Set(),
      pending: false,
      timer: setTimeout(() => {
        started.due = true;
        started.timer = setTimeout(endArrival, RETURN_WINDOW_MS - RETURN_WAIT_MS);
        void check(false, "timer", false);
      }, RETURN_WAIT_MS),
    };
    arrival = started;
  }

  function confirmationJob(url: PageUrl): string | undefined {
    if (url.pathname !== "/confirm") return undefined;
    const query = parseConfirmQuery(new URLSearchParams(url.search));
    return query?.accountId === accountId ? query.jobId : undefined;
  }

  async function recordConfirmation(url: PageUrl): Promise<void> {
    const job = confirmationJob(url);
    if (stopped || job === undefined) return;
    // A confirmation is open, by the address, a link or this watcher: the return has landed.
    endArrival();
    if (opening.has(job)) return;
    opening.add(job);
    try {
      const row = await settleOnStall("mailbox-read", (signal) =>
        mailbox.read({ account: accountId, device: key.publicKey, job }, signal),
      );
      if (row?.phase === "ready" && row.deadline > api.now()) visited.add(visitKey(row));
    } catch {
      // The next check can record the visit while the confirmation is open.
    } finally {
      opening.delete(job);
    }
  }

  /** The user went home from another page, knowing (or able to know) of the requests found so far (t556). */
  function wentHome(): void {
    for (const request of found) left.add(request);
  }

  function stopClocks(): void {
    clearTimeout(timer);
    clearTimeout(pollTimer);
    timer = undefined;
    pollTimer = undefined;
  }

  function showWaiting(ready: readonly SharedApprovalRow[]): void {
    const rows = ready.map((row) => ({
      job: row.job,
      url: confirmUrl(accountId, row.job, row.deadline),
      opened: visited.has(visitKey(row)),
    }));
    const next = rows.map(({ url, opened }) => `${url} ${opened}`).join(" ");
    if (next === shownWaiting) return;
    shownWaiting = next;
    waiting(rows);
  }

  /** The newest of the `unopened` requests that was announced before `from` and still waits by the server. */
  async function landing(
    from: Arrival,
    unopened: readonly SharedApprovalRow[],
  ): Promise<SharedApprovalRow | undefined> {
    const waits = async (row: SharedApprovalRow): Promise<boolean> => {
      if (!undecided(row, await approvalOutcome(account, row.job), api.now())) return false;
      from.pending = true;
      if (from.rows?.has(visitKey(row)) === true) return true;
      // Found late: only a request from before the return can be what the user tapped. Without an answer from the
      // ledger that is not confirmed, and the line is enough.
      const arrived = await within(requestArrivedAt(account, row.job), CHECK_STEP_MS, void 0);
      return arrived !== undefined && arrived <= from.at;
    };
    // All are asked at once, and the newest that waits wins without a wait for the older ones.
    const answers = unopened.map((row) => ({ row, open: waits(row).catch(() => "unknown") }));
    let unknown = false;
    for (const { row, open: answer } of answers) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the requests run already
      const result = await answer;
      if (result === true) return row;
      if (result === false) from.refused.add(visitKey(row));
      unknown ||= result === "unknown";
    }
    // Unknown is not "over": the next read of this return tries again.
    if (unknown) throw new Error("a request could not be checked");
    return undefined;
  }

  /** Open `target` once, if the page may (`can`) and the row is still the one the server confirmed. */
  async function open(
    target: SharedApprovalRow,
    can: () => boolean,
    by?: OpenedBy,
  ): Promise<boolean> {
    // A newer projection or a submitted choice can arrive while the outcome is in flight.
    const latest = await settleOnStall("mailbox-read", (signal) => mailbox.read(target, signal));
    if (
      !can() ||
      latest?.phase !== "ready" ||
      latest.fence !== target.fence ||
      latest.digest !== target.digest ||
      // The deadline can pass while the last read waits.
      api.now() >= latest.deadline ||
      visited.has(visitKey(target)) ||
      opening.has(target.job)
    )
      return false;
    visited.add(visitKey(target));
    endArrival();
    const url = confirmUrl(accountId, target.job, target.deadline);
    if (by === undefined) navigate(url);
    else navigate(url, by);
    return true;
  }

  function showBanner(ready: readonly SharedApprovalRow[]): void {
    showWaiting(ready);
    const first = ready[0];
    const url = first === undefined ? undefined : confirmUrl(accountId, first.job, first.deadline);
    // The same read again changes nothing on screen.
    const shown = `${ready.length}:${url ?? ""}:${first?.fence ?? ""}`;
    if (shown === shownBanner) return;
    shownBanner = shown;
    updateBanner(
      ready.length,
      url,
      first === undefined ? undefined : { count: ready.length, job: first.job, fence: first.fence },
    );
  }

  /** No number and no request from an earlier read is shown as the current state. */
  function takeBack(): void {
    showBanner([]);
    // Whatever the next read finds is shown again.
    shownBanner = undefined;
    stalled(true);
  }

  /**
   * `wake`: send `approval.tick` first. `probe`: ask for the outcome (and offer the automatic navigation); a read
   * without it still probes when it finds a new job/fence.
   */
  // oxlint-disable-next-line eslint/complexity, eslint/max-statements -- the read, its R1d-2 rows and both clocks share one turn
  async function check(wake: boolean, trigger: CheckTrigger, probe = true): Promise<void> {
    if (!visible()) {
      stopClocks();
      return;
    }
    if (runQueryTriggers.has(trigger)) runQuery ??= { trigger };
    if (running) {
      // One follow-up read: it wakes and probes if any folded trigger asked for it, and is named after the
      // first trigger that wakes (or the first one).
      queued =
        queued === undefined
          ? { wake, probe, trigger }
          : {
              wake: queued.wake || wake,
              probe: queued.probe || probe,
              trigger: !queued.wake && wake ? trigger : queued.trigger,
            };
      return;
    }
    running = true;
    clearTimeout(pollTimer);
    // The page has something to keep: the line is enough, also when the work ends a moment later.
    if (arrival?.due === true && stay()) endArrival();
    let probing = probe;
    if (probing) clearTimeout(timer);
    let pending = false;
    let read = false;
    const readInterval = interval;
    try {
      if (wake) {
        // The run ID question rides on this tick only: it never starts the worker on its own.
        const question =
          runQuery === undefined
            ? undefined
            : workerRunQuestion(diagnostics, { ...runQuery, trigger });
        runQuery = undefined;
        // The lookup of the worker can settle after the page was hidden, frozen or left: no tick then.
        await within(
          wakeApproval(
            { type: "approval.tick", account: accountId },
            question,
            () => visible() && readInterval === interval,
          ),
          CHECK_STEP_MS,
          void 0,
        );
        if (!visible() || readInterval !== interval) return;
      }
      const rows = await settleOnStall("mailbox-list", (signal) =>
        mailbox.list(accountId, key.publicKey, signal),
      );
      read = true;
      // A read from before a hidden interval is not shown or followed; the return reads again.
      if (!visible() || readInterval !== interval) return;
      stalled(false);
      const ordered = rows.toSorted(newestFirst);
      const active = ordered.filter((row) => row.deadline > api.now());
      const ready = active.filter((row) => row.phase === "ready");
      for (const row of ready) {
        if (found.has(visitKey(row))) continue;
        found.add(visitKey(row));
        diagnostics.local("approval-found", {
          job: row.job,
          fence: row.fence,
          trigger,
          doc: pageDocument,
        });
        // Ask on the next wake (the pending recheck or a return) which SW global answers after this push.
        runQuery ??= { trigger, job: row.job, fence: row.fence };
        // A new job/fence is checked against its outcome now, as a hint from the worker would.
        if (!probing) {
          probing = true;
          clearTimeout(timer);
        }
      }
      const currentJob = confirmationJob(location);
      const viewed = ready.find((row) => row.job === currentJob);
      if (viewed !== undefined) visited.add(visitKey(viewed));
      showBanner(ready);
      const from = arrival;
      if (from !== undefined && canLand(from)) {
        from.rows ??= new Set(ready.map((row) => visitKey(row)));
        const unopened = ready.filter(
          (row) =>
            !visited.has(visitKey(row)) &&
            !opening.has(row.job) &&
            !from.refused.has(visitKey(row)),
        );
        if (unopened.length > 0) {
          probing = true;
          clearTimeout(timer);
          const target = await landing(from, unopened);
          pending = from.pending || active.length > 1;
          if (target !== undefined && (await open(target, () => canLand(from), "return"))) return;
          if (!canNavigate()) {
            retry = 5000;
            return;
          }
        }
      }
      if (!probing) return;
      const candidate = canNavigate()
        ? ready.find((row) => !visited.has(visitKey(row)) && !left.has(visitKey(row)))
        : undefined;
      const target = candidate ?? ready[0] ?? active[0];
      if (target !== undefined) {
        const observed = await approvalOutcome(account, target.job);
        const matches = currentForm(target, observed, api.now());
        pending = matches || active.length > 1;
        const can = (): boolean =>
          canNavigate() && readInterval === interval && !left.has(visitKey(target));
        if (candidate !== undefined && undecided(target, observed, api.now()) && can())
          await open(target, can);
      }
      retry = 5000;
    } catch (error) {
      if (!read && isStorageStalled(error) && visible() && readInterval === interval) takeBack();
      if (probing) {
        retry = Math.min(retry + 5000, 15000);
        pending = true;
      }
    } finally {
      running = false;
      // A check that outlived its foreground interval (hidden, frozen, pagehide) hands on no clock, wait or
      // failure count: the return starts its own check.
      const settled = visible() && readInterval === interval;
      if (settled) readFailures = read ? 0 : readFailures + 1;
      if (settled) {
        if (probing && pending)
          timer = setTimeout(() => {
            void check(true, "timer");
          }, retry);
        const wait =
          readFailures === 0
            ? APPROVAL_POLL_MS
            : APPROVAL_POLL_BACKOFF_MS[Math.min(readFailures, APPROVAL_POLL_BACKOFF_MS.length) - 1];
        pollTimer = setTimeout(() => {
          void check(false, "timer", false);
        }, wait);
      }
      const following = queued;
      queued = undefined;
      if (following !== undefined) void check(following.wake, following.trigger, following.probe);
    }
  }

  const leaveForeground = (): void => {
    interval += 1;
    endArrival();
    found.clear();
    runQuery = undefined;
    queued = undefined;
    stopClocks();
  };
  const pause = (): void => {
    paused = true;
    leaveForeground();
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      paused = false;
      if (away) startArrival();
      away = false;
    } else {
      away = !paused;
      leaveForeground();
    }
    void check(true, "visible");
  };
  const onPageHide = () => {
    pause();
    away = false;
  };
  const onPageShow = () => {
    paused = false;
    void check(true, "pageshow");
  };
  // Focus and resume only read the mailbox: they add no worker wake and no outcome request of their own.
  const onFocus = () => {
    void check(false, "focus", false);
  };
  const onResume = () => {
    paused = false;
    void check(false, "resume", false);
  };
  const onControllerChange = () => {
    void check(true, "controllerchange");
  };
  const stopChanges = listenForSharedChanges(account, () => {
    void check(false, "signal");
  });
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("freeze", pause);
  document.addEventListener("resume", onResume);
  globalThis.addEventListener("pageshow", onPageShow);
  globalThis.addEventListener("pagehide", onPageHide);
  // The address is on its way: it loads a document, unless the page is home already.
  globalThis.addEventListener("beforeunload", endArrival);
  globalThis.addEventListener("focus", onFocus);
  navigator.serviceWorker?.addEventListener("controllerchange", onControllerChange);
  void recordConfirmation(location);
  diagnostics.local("approval-watch-started", {
    doc: pageDocument,
    state: document.visibilityState === "visible" ? "visible" : "hidden",
  });
  void check(true, "start");
  function stop(): void {
    stopped = true;
    stopClocks();
    endArrival();
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("freeze", pause);
    document.removeEventListener("resume", onResume);
    globalThis.removeEventListener("pageshow", onPageShow);
    globalThis.removeEventListener("pagehide", onPageHide);
    globalThis.removeEventListener("beforeunload", endArrival);
    globalThis.removeEventListener("focus", onFocus);
    navigator.serviceWorker?.removeEventListener("controllerchange", onControllerChange);
    stopChanges();
  }
  /** Run the same check as an external wake once, e.g. right after a sheet settles closing. */
  function recheck(): void {
    void check(true, "release");
  }
  return { stop, recordConfirmation, wentHome, recheck };
}
