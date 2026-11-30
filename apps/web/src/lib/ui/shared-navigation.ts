// oxlint-disable eslint/max-lines -- the watcher, its R1d diagnostics and the sheet hold (held/recheck, docs/ui-sheets.md 3.4) share one lifetime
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
import { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { measureConfirmationRead, outcomeHttp } from "./confirmation-diagnostics.ts";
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

export async function wakeApproval(hint: Hint): Promise<void> {
  try {
    (await expectedWorker())?.postMessage(hint);
  } catch {
    // Opener, resume, or the next visible tick tries again.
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
}

/** Only a visible page with a verified account wakes the worker or offers a confirmation. */
// oxlint-disable eslint/max-lines-per-function -- listeners, ordering and timer share the lifetime of this page
export function watchSharedApprovals(
  account: Account,
  navigate: (url: string) => void,
  updateBanner: (count: number, url: string | undefined) => void,
  {
    held = () => false,
    mailbox = new SharedMailbox(account.rt.db),
  }: SharedApprovalWatchOptions = {},
) {
  const { accountId, key, api } = account;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const visited = new Set<string>();
  const opening = new Set<string>();
  let running = false;
  let next = false;
  let retry = 5000;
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

  async function check(wake: boolean): Promise<void> {
    clearTimeout(timer);
    if (!visible()) return;
    if (running) {
      next = true;
      return;
    }
    running = true;
    let pending = false;
    try {
      if (wake) await wakeApproval({ type: "approval.tick", account: accountId });
      const rows = await mailbox.list(accountId, key.publicKey, AbortSignal.timeout(2000));
      const ordered = rows.toSorted(
        (a, b) => a.deadline - b.deadline || a.job.localeCompare(b.job),
      );
      const active = ordered.filter((row) => row.deadline > api.now());
      if (!visible()) return;
      const ready = active.filter((row) => row.phase === "ready");
      const currentJob = confirmationJob(location);
      const viewed = ready.find((row) => row.job === currentJob);
      if (viewed !== undefined) visited.add(visitKey(viewed));
      const first = ready[0];
      updateBanner(
        ready.length,
        first === undefined ? undefined : confirmUrl(accountId, first.job, first.deadline),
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
        next = false;
        timer = setTimeout(() => {
          void check(true);
        }, delay);
      }
    }
  }

  const wake = () => {
    void check(true);
  };
  const stopChanges = listenForSharedChanges(account, () => {
    void check(false);
  });
  document.addEventListener("visibilitychange", wake);
  globalThis.addEventListener("pageshow", wake);
  navigator.serviceWorker?.addEventListener("controllerchange", wake);
  void recordConfirmation(location);
  wake();
  function stop(): void {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wake);
    globalThis.removeEventListener("pageshow", wake);
    navigator.serviceWorker?.removeEventListener("controllerchange", wake);
    stopChanges();
  }
  /** Run the same check as an external wake once, e.g. right after a sheet settles closing. */
  function recheck(): void {
    void check(true);
  }
  return { stop, recordConfirmation, recheck };
}
