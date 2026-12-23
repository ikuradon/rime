// oxlint-disable import/max-dependencies -- terminal lookup is shared by rotation, confirmation and page sync
import type { JobOutcome } from "@rime/api-types";
import { Jobs } from "../signer/jobs.ts";
import type { ApiClient } from "../api/client.ts";
import { ApiFailure } from "../api/error.ts";
import { historyFromOutcome, historyRetention, outcomeRetention } from "./shared-state.ts";
import type { SharedState } from "./shared-types.ts";
import { resolve, type State } from "./state.ts";
import { invariant } from "./wire.ts";
import { inSigningWindow } from "./sign-window.ts";
import { outboundResolution } from "./outbound-outcome.ts";
import type { LocalLog } from "./store.ts";
import type { AppendResult, LogDecision } from "./types.ts";

type ReadOutcome = (id: string) => Promise<JobOutcome>;

async function lookupOutcome(outcome: ReadOutcome, id: string, deadline: number, now: number) {
  try {
    const result = await outcome(id);
    return result.job_id === id ? result : undefined;
  } catch (error) {
    if (!(error instanceof ApiFailure)) throw error;
    return error.code === "not_found" && error.status === 404 && now > deadline + outcomeRetention
      ? null
      : undefined;
  }
}

export async function reconcileAtHead(
  api: ApiClient,
  refresh: () => Promise<LocalLog>,
  append: (row: LocalLog, decision: LogDecision) => Promise<AppendResult>,
): Promise<void> {
  if (api.protocol !== 2) return;
  let row = await refresh();
  const ids = [...(row.state?.pending.keys() ?? [])];
  /* oxlint-disable eslint/no-await-in-loop */
  for (const id of ids) {
    const state = row.state;
    const pending = state?.pending.get(id);
    if (
      state === undefined ||
      pending?.version !== 2 ||
      pending.record.kind !== "decision" ||
      pending.record.outbound === undefined
    )
      continue;
    const jobs = new Jobs(api.withSignal(AbortSignal.timeout(4000)));
    const outcome = await lookupOutcome(
      (job) => jobs.outcome(job),
      id,
      pending.record.outbound.jobDeadline,
      api.now(),
    );
    const decision = outboundResolution(state, pending, outcome, api.now());
    if (decision !== "confirm" && decision !== "cancel") continue;
    const reply = await append(row, { kind: decision, jobId: id });
    row = await refresh();
    if (reply.result !== "appended") break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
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
  rulesId?: string,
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
  const outboundJobs = new Set<string>();
  for (const [id, { record, version }] of state.pending) {
    if (record.kind === "decision" && record.outbound !== undefined && version === 2) {
      outboundJobs.add(id);
      deadlines.set(id, record.outbound.jobDeadline);
    }
  }
  for (const { record } of shared.pendingApprovals.values()) {
    if (outboundJobs.has(record.jobId)) continue;
    deadlines.set(record.jobId, Math.max(deadlines.get(record.jobId) ?? 0, record.validUntilMax));
  }
  for (const { record } of shared.historyCandidates.values()) {
    if (outboundJobs.has(record.jobId)) continue;
    deadlines.set(record.jobId, Math.max(deadlines.get(record.jobId) ?? 0, record.jobDeadline));
  }
  const outcomes = new Map<string, JobOutcome | null | undefined>();
  shared.unreconciled = new Set();
  // Bound in-flight calls under rotation. A failed lookup preserves this job's evidence.
  /* oxlint-disable eslint/no-await-in-loop */
  for (const [job, deadline] of deadlines) {
    if (outboundJobs.has(job) || !shared.history.has(job)) {
      const outcome = await lookupOutcome((id) => jobs.outcome(id), job, deadline, now);
      outcomes.set(job, outcome);
      if (outcome === undefined) shared.unreconciled.add(job);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  for (const [key, candidate] of shared.historyCandidates) {
    const { jobId } = candidate.record;
    if (outboundJobs.has(jobId) || shared.unreconciled.has(jobId)) continue;
    const outcome = outcomes.get(jobId);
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
    if (shared.unreconciled.has(jobId) || outboundJobs.has(jobId)) continue;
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
    if (outboundJobs.has(id)) {
      const result = outboundResolution(state, pending, outcomes.get(id), now);
      if (result === "unreconciled") shared.unreconciled.add(id);
      if (result === "confirm" || result === "cancel")
        resolve(state, id, "decision", result === "confirm", undefined, rulesId);
      continue;
    }
    if (shared.unreconciled.has(id) || pending.record.outbound !== undefined) continue;
    const history = shared.history.get(id);
    if (history !== undefined) {
      const confirm =
        successfulHistory(shared, id) &&
        (pending.record.effect?.kind !== "connect" || history.sessionApplied);
      resolve(state, id, "decision", confirm, undefined, rulesId);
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
