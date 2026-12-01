// oxlint-disable eslint/max-lines, import/max-dependencies -- the watcher, its R1d diagnostics and the sheet hold (held/recheck, docs/ui-sheets.md 3.4) share one lifetime
import type { JobOutcome } from "@rime/api-types";
import { Jobs } from "../signer/jobs.ts";
import { current } from "../signer/ledger.ts";
import { requestExpiredNotice } from "../signer/shared-proposal.ts";
import { historyFromOutcome } from "../sync/shared-state.ts";
import {
  SHARED_APPROVAL_CHANNEL,
  SharedMailbox,
  sharedHint,
  type SharedApprovalRow,
} from "../worker/shared-mailbox.ts";
import { WorkerDiagnostics, type DiagnosticFields } from "../worker/diagnostics.ts";
import { measureConfirmationRead, outcomeHttp } from "./confirmation-diagnostics.ts";
import {
  pageDocument,
  workerRunQuestion,
  type SurfaceHead,
  type WorkerRunQuestion,
} from "./approval-diagnostics.ts";
import { WORKER_RUN_FIELD } from "../worker/worker-run.ts";
import { confirmUrl, parseConfirmQuery } from "./confirm-contract.ts";
import type { Account } from "./account-flow.ts";

type Hint = NonNullable<ReturnType<typeof sharedHint>>;
const protectedRoutes = new Set([
  "confirm",
  "recover",
  "join",
  "devices",
  "clients",
  "diagnostics",
  "connect",
]);
const visitKey = ({ job, fence }: SharedApprovalRow) => `${job}:${fence}`;
type PageUrl = Pick<Location, "pathname" | "search">;

async function expectedWorker(): Promise<ServiceWorker | null> {
  const container = navigator.serviceWorker;
  if (container === undefined) return null;
  const origin = location.origin;
  const registration = await container.getRegistration(`${origin}/`);
  const worker = container.controller ?? registration?.active;
  return registration?.scope === `${origin}/` && worker?.scriptURL === `${origin}/service-worker.js`
    ? worker
    : null;
}

/**
 * Wake the expected worker with `hint`. A run ID question (R1d-2) only rides on this message: when no worker is
 * expected, nothing is sent at all, and when the question cannot be attached or sent, the plain hint is still sent.
 */
export async function wakeApproval(hint: Hint, question?: WorkerRunQuestion): Promise<void> {
  let worker: ServiceWorker | null;
  try {
    worker = await expectedWorker();
  } catch {
    worker = null;
  }
  if (worker === null) {
    question?.unsent();
    return;
  }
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
): Promise<JobOutcome> {
  const signal = AbortSignal.timeout(4000);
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

/** Match the encrypted history to the server's selected response before showing its failure. */
export async function signatureExpired(
  account: Account,
  outcome: JobOutcome,
  diagnostics?: WorkerDiagnostics,
): Promise<boolean> {
  if (outcome.state !== "completed" || outcome.response_event_id === undefined) return false;
  const { shared } = await (diagnostics === undefined
    ? current(account.log)
    : measureConfirmationRead(diagnostics, outcome.job_id, "ledger", () => current(account.log)));
  const saved = shared?.history.get(outcome.job_id);
  if (saved !== undefined) {
    const confirmed = historyFromOutcome(saved, outcome);
    return confirmed !== undefined && expired(confirmed);
  }
  for (const candidate of shared?.historyCandidates.values() ?? []) {
    const confirmed = historyFromOutcome(candidate, outcome);
    if (confirmed !== undefined) return expired(confirmed);
  }
  return false;
}

function expired({ record }: NonNullable<ReturnType<typeof historyFromOutcome>>): boolean {
  return (
    record.kind === "job_history" &&
    record.result !== "ok" &&
    (record.display.eventKind === 27235 || record.display.eventKind === 24242) &&
    record.display.summary === requestExpiredNotice
  );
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

export interface SharedApprovalWatchOptions {
  /**
   * True while a sheet holds automatic navigation (docs/ui-sheets.md 3.4): from the start of opening until
   * closing is settled, including a refused back that is being restacked. Read wherever a route is checked.
   */
  held?: () => boolean;
  /** The mailbox the check reads. Defaults to the account's; the sheet harness passes a fixed one. */
  mailbox?: Pick<SharedMailbox, "list" | "read">;
  /** Where the R1d-2 discovery rows go. Defaults to the account's diagnostics ring. */
  diagnostics?: Pick<WorkerDiagnostics, "local">;
}

type CheckTrigger = NonNullable<DiagnosticFields["trigger"]>;
/** The wakes that also ask the controller for its run ID (docs/r1d2-plan.md 4). */
const runQueryTriggers: ReadonlySet<CheckTrigger> = new Set([
  "start",
  "visible",
  "pageshow",
  "controllerchange",
]);

/** Only a visible page with a verified account wakes the worker or offers a confirmation. */
// oxlint-disable eslint/max-lines-per-function -- listeners, ordering and timer share the lifetime of this page
export function watchSharedApprovals(
  account: Account,
  navigate: (url: string) => void,
  updateBanner: (count: number, url: string | undefined, head?: SurfaceHead) => void,
  {
    held = () => false,
    mailbox = new SharedMailbox(account.rt.db),
    diagnostics = new WorkerDiagnostics(account.rt.db),
  }: SharedApprovalWatchOptions = {},
) {
  const { accountId, key, api } = account;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const visited = new Set<string>();
  const opening = new Set<string>();
  let running = false;
  let next = false;
  let nextTrigger: CheckTrigger | undefined;
  let retry = 5000;
  // R1d-2: the ready job/fence pairs already found in this foreground interval. A hidden page ends the interval,
  // and a read that started in an earlier interval does not count as found.
  let interval = 0;
  const found = new Set<string>();
  let runQuery: { trigger: CheckTrigger; job?: string; fence?: number } | undefined;
  const visible = () => !stopped && document.visibilityState === "visible";
  const canNavigate = () =>
    visible() && !held() && !protectedRoutes.has(location.pathname.split("/")[1] ?? "");

  function confirmationJob(url: PageUrl): string | undefined {
    if (url.pathname !== "/confirm") return undefined;
    const query = parseConfirmQuery(new URLSearchParams(url.search));
    return query?.accountId === accountId ? query.jobId : undefined;
  }

  async function recordConfirmation(url: PageUrl): Promise<void> {
    const job = confirmationJob(url);
    if (stopped || job === undefined || opening.has(job)) return;
    opening.add(job);
    try {
      const row = await mailbox.read(
        { account: accountId, device: key.publicKey, job },
        AbortSignal.timeout(2000),
      );
      if (row?.phase === "ready" && row.deadline > api.now()) visited.add(visitKey(row));
    } catch {
      // The next check can record the visit while the confirmation is open.
    } finally {
      opening.delete(job);
    }
  }

  // oxlint-disable-next-line eslint/complexity -- the R1d-2 rows share the read and its foreground checks
  async function check(wake: boolean, trigger: CheckTrigger): Promise<void> {
    clearTimeout(timer);
    if (!visible()) return;
    if (runQueryTriggers.has(trigger)) runQuery ??= { trigger };
    if (running) {
      next = true;
      nextTrigger ??= trigger;
      return;
    }
    running = true;
    let pending = false;
    const readInterval = interval;
    try {
      if (wake) {
        // The run ID question rides on this tick only: it never starts the worker on its own.
        const question =
          runQuery === undefined
            ? undefined
            : workerRunQuestion(diagnostics, { ...runQuery, trigger });
        runQuery = undefined;
        await wakeApproval({ type: "approval.tick", account: accountId }, question);
      }
      const rows = await mailbox.list(accountId, key.publicKey, AbortSignal.timeout(2000));
      const ordered = rows.toSorted(
        (a, b) => a.deadline - b.deadline || a.job.localeCompare(b.job),
      );
      const active = ordered.filter((row) => row.deadline > api.now());
      if (!visible()) return;
      const ready = active.filter((row) => row.phase === "ready");
      if (readInterval === interval)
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
        }
      const currentJob = confirmationJob(location);
      const viewed = ready.find((row) => row.job === currentJob);
      if (viewed !== undefined) visited.add(visitKey(viewed));
      const first = ready[0];
      updateBanner(
        ready.length,
        first === undefined ? undefined : confirmUrl(accountId, first.job, first.deadline),
        first === undefined
          ? undefined
          : { count: ready.length, job: first.job, fence: first.fence },
      );
      const candidate = canNavigate()
        ? ready.find((row) => !visited.has(visitKey(row)))
        : undefined;
      const probe = candidate ?? first ?? active[0];
      if (probe !== undefined) {
        const observed = await approvalOutcome(account, probe.job);
        const matches = currentForm(probe, observed, api.now());
        pending = matches || active.length > 1;
        if (matches && candidate !== undefined && canNavigate()) {
          // A newer projection or a submitted choice can arrive while the outcome is in flight.
          const latest = await mailbox.read(probe, AbortSignal.timeout(2000));
          if (
            canNavigate() &&
            latest?.phase === "ready" &&
            latest.fence === probe.fence &&
            latest.digest === probe.digest &&
            !visited.has(visitKey(probe)) &&
            !opening.has(probe.job)
          ) {
            visited.add(visitKey(probe));
            navigate(confirmUrl(accountId, probe.job, probe.deadline));
          }
        }
      }
      retry = 5000;
    } catch {
      retry = Math.min(retry + 5000, 15000);
      pending = true;
    } finally {
      running = false;
      if (visible() && (next || pending)) {
        const delay = next ? 0 : retry;
        const following = next ? (nextTrigger ?? "timer") : "timer";
        next = false;
        nextTrigger = undefined;
        timer = setTimeout(() => {
          void check(true, following);
        }, delay);
      }
    }
  }

  const onVisibility = () => {
    if (document.visibilityState !== "visible") {
      interval += 1;
      found.clear();
      runQuery = undefined;
    }
    void check(true, "visible");
  };
  const onPageShow = () => {
    void check(true, "pageshow");
  };
  const onPageHide = () => {
    interval += 1;
    found.clear();
    runQuery = undefined;
  };
  const onControllerChange = () => {
    void check(true, "controllerchange");
  };
  const stopChanges = listenForSharedChanges(account, () => {
    void check(false, "signal");
  });
  document.addEventListener("visibilitychange", onVisibility);
  globalThis.addEventListener("pageshow", onPageShow);
  globalThis.addEventListener("pagehide", onPageHide);
  navigator.serviceWorker?.addEventListener("controllerchange", onControllerChange);
  void recordConfirmation(location);
  diagnostics.local("approval-watch-started", {
    doc: pageDocument,
    state: document.visibilityState === "visible" ? "visible" : "hidden",
  });
  void check(true, "start");
  function stop(): void {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    globalThis.removeEventListener("pageshow", onPageShow);
    globalThis.removeEventListener("pagehide", onPageHide);
    navigator.serviceWorker?.removeEventListener("controllerchange", onControllerChange);
    stopChanges();
  }
  /** Run the same check as an external wake once, e.g. right after a sheet settles closing. */
  function recheck(): void {
    void check(true, "release");
  }
  return { stop, recordConfirmation, recheck };
}
