import type { JobOutcome } from "@rime/api-types";
import { historyFromOutcome, outcomeRetention } from "./shared-state.ts";
import type { PendingDecision, State } from "./state.ts";
import { invariant } from "./wire.ts";

export function closedOutbound(outcome: JobOutcome | undefined): boolean {
  return (
    outcome?.state === "closed" &&
    !outcome.session_applied &&
    outcome.response_event_id === undefined &&
    outcome.response_fence === undefined &&
    outcome.approval === undefined
  );
}

export function outboundCandidates(state: State, pending: PendingDecision) {
  const { record, originSeq } = pending;
  if (record.kind !== "decision" || record.outbound === undefined) return [];
  const { jobId, client, outbound } = record;
  return [...(state.shared?.historyCandidates.values() ?? [])].filter(
    (candidate) =>
      candidate.originSeq > originSeq &&
      candidate.record.jobId === jobId &&
      candidate.record.client === client &&
      candidate.record.executionFence === outbound.executionFence &&
      candidate.record.jobDeadline === outbound.jobDeadline &&
      candidate.createdAt <= outbound.jobDeadline &&
      candidate.record.mode === "manual" &&
      candidate.record.result === "ok" &&
      candidate.record.display.method === "connect",
  );
}

export function outboundResolution(
  state: State,
  pending: PendingDecision,
  outcome: JobOutcome | null | undefined,
  now: number,
): "confirm" | "cancel" | "open" | "unreconciled" {
  const { record } = pending;
  invariant(record.kind === "decision" && record.outbound !== undefined);
  if (outcome === null) return "cancel";
  if (outcome?.job_id !== record.jobId) return "unreconciled";
  if (closedOutbound(outcome)) return "cancel";
  const [candidate, ...others] = outboundCandidates(state, pending);
  if (
    outcome.state === "open" &&
    !outcome.session_applied &&
    outcome.approval === undefined &&
    outcome.response_event_id === undefined &&
    others.length === 0
  )
    return "open";
  if (
    candidate !== undefined &&
    others.length === 0 &&
    outcome.session_applied &&
    historyFromOutcome(candidate, outcome) !== undefined
  )
    return "confirm";
  if (others.length > 0 && now > record.outbound.jobDeadline + outcomeRetention) return "cancel";
  return "unreconciled";
}

/** A signed confirm selects the sole eligible candidate already at its preceding head. */
export function settleOutbound(state: State, pending: PendingDecision, confirm: boolean): void {
  const { record } = pending;
  const shared = state.shared;
  invariant(record.kind === "decision" && record.outbound !== undefined && shared !== undefined);
  if (confirm) {
    const candidates = outboundCandidates(state, pending);
    const candidate = candidates[0];
    invariant(candidates.length === 1 && candidate !== undefined);
    shared.history.set(record.jobId, {
      ...candidate,
      occurredAt: candidate.createdAt,
      sessionApplied: true,
    });
  }
  for (const [key, { record: candidate }] of shared.historyCandidates) {
    if (candidate.jobId === record.jobId) shared.historyCandidates.delete(key);
  }
  shared.unreconciled?.delete(record.jobId);
}
