import type { JobOutcome } from "@rime/api-types";
import { isApiError, Jobs } from "../signer/jobs.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { historyFromOutcome, historyRetention, outcomeRetention } from "./shared-state.ts";
import type { SharedState } from "./shared-types.ts";
import { resolve, type State } from "./state.ts";
import { invariant } from "./wire.ts";
import { inSigningWindow } from "./sign-window.ts";

type ReadOutcome = (id: string) => Promise<JobOutcome>;

async function lookup(outcome: ReadOutcome, id: string, deadline: number, now: number) {
  try {
    return await outcome(id);
  } catch (error) {
    if (isApiError(error, "not_found") && now > deadline + outcomeRetention) return null;
    throw error;
  }
}

export function openOutcome(outcome: JobOutcome | null | undefined): boolean {
  return outcome?.state === "open" || outcome?.state === "awaiting_approval";
}

export function successfulHistory(state: SharedState | undefined, id: string): boolean {
  const history = state?.history.get(id);
  return history?.record.kind === "job_history" && history.record.result === "ok";
}

export async function confirmSharedGrant(
  api: ApiClient,
  state: State | undefined,
  id: string,
): Promise<void> {
  const pending = state?.pending.get(id);
  if (pending?.record.kind !== "decision") return;
  const request = state?.requests.get(
    JSON.stringify([pending.record.client, pending.record.requestId]),
  );
  const job = request?.currentJobId ?? id;
  const outcome = await new Jobs(api).outcome(job);
  const shared = state?.shared;
  const confirmed =
    shared?.history.get(job) ??
    [...(shared?.historyCandidates.values() ?? [])]
      .map((candidate) => historyFromOutcome(candidate, outcome))
      .find((candidate) => candidate !== undefined);
  if (
    confirmed?.record.kind !== "job_history" ||
    confirmed.record.result !== "ok" ||
    (pending.record.effect?.kind === "connect" && !confirmed.sessionApplied)
  )
    throw new ApiFailure("unavailable");
}

// oxlint-disable-next-line eslint/max-lines-per-function -- reconciles candidates and grants against the same outcome read
export async function reconcileForCheckpoint(
  original: State,
  jobs: Jobs,
  now: number,
): Promise<State> {
  const state = structuredClone(original);
  const shared = state.shared;
  if (shared === undefined) return state;
  if (shared.policy !== undefined) {
    for (const [id, entry] of shared.policy.autoSign) {
      if (!inSigningWindow(entry, now)) shared.policy.autoSign.delete(id);
    }
  }

  const deadlines = new Map<string, number>();
  for (const { record } of shared.pendingApprovals.values()) {
    deadlines.set(record.jobId, Math.max(deadlines.get(record.jobId) ?? 0, record.validUntilMax));
  }
  for (const { record } of shared.historyCandidates.values()) {
    deadlines.set(record.jobId, Math.max(deadlines.get(record.jobId) ?? 0, record.jobDeadline));
  }
  const outcomes = new Map<string, JobOutcome | null | undefined>();
  // Bound in-flight calls under rotation and leave the whole candidate untouched on errors.
  /* oxlint-disable eslint/no-await-in-loop */
  for (const [job, deadline] of deadlines) {
    if (!shared.history.has(job))
      outcomes.set(job, await lookup((id) => jobs.outcome(id), job, deadline, now));
  }
  /* oxlint-enable eslint/no-await-in-loop */
  for (const [key, candidate] of shared.historyCandidates) {
    const outcome = outcomes.get(candidate.record.jobId);
    if (openOutcome(outcome)) continue;
    const summary =
      outcome === null || outcome === undefined
        ? undefined
        : historyFromOutcome(candidate, outcome);
    if (summary !== undefined) shared.history.set(candidate.record.jobId, summary);
    shared.historyCandidates.delete(key);
  }
  for (const [key, pending] of shared.pendingApprovals) {
    const { jobId, approvalFence } = pending.record;
    const outcome = outcomes.get(jobId);
    const summary =
      outcome === null || outcome === undefined ? undefined : historyFromOutcome(pending, outcome);
    if (summary !== undefined) shared.history.set(jobId, summary);
    const permit = shared.once.get(key);
    const carryOnce =
      permit !== undefined &&
      now < permit.record.expiresAt &&
      (openOutcome(outcome) || successfulHistory(shared, jobId));
    if (!carryOnce) shared.once.delete(key);
    const prospective =
      openOutcome(outcome) &&
      (outcome?.approval === undefined || approvalFence >= outcome.approval.fence);
    if (!carryOnce && !prospective) {
      shared.pendingApprovals.delete(key);
      shared.choices.delete(key);
    }
  }
  for (const [id, pending] of state.pending) {
    if (pending.record.kind !== "decision") continue;
    const history = shared.history.get(id);
    if (history !== undefined) {
      const confirm =
        successfulHistory(shared, id) &&
        (pending.record.effect?.kind !== "connect" || history.sessionApplied);
      resolve(state, id, "decision", confirm);
    } else if (outcomes.has(id) && !openOutcome(outcomes.get(id))) {
      resolve(state, id, "decision", false);
    }
  }
  for (const [id, row] of shared.history) {
    invariant(row.record.jobId === id);
    if (row.occurredAt < now - historyRetention) shared.history.delete(id);
  }
  return state;
}
