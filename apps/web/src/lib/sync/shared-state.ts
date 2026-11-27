import type { JobOutcome } from "@rime/api-types";
import type {
  ApprovalChoice,
  ApprovalOnce,
  ApprovalPending,
  ApprovalRecord,
  ApprovalSource,
  ConfirmedHistory,
  HistoryCandidate,
  LogPosition,
  Positioned,
  SharedState,
} from "./shared-types.ts";
import { choiceMatchesDisplay, matchingSession } from "./shared-wire.ts";
import type { RequestIdentity } from "./types.ts";
import { invariant } from "./wire.ts";

export const onceSeconds = 300;
export const historyRetention = 24 * 60 * 60;
export const outcomeRetention = 48 * 60 * 60;

export function emptySharedState(): SharedState {
  return {
    pendingApprovals: new Map(),
    choices: new Map(),
    once: new Map(),
    historyCandidates: new Map(),
    history: new Map(),
  };
}

export function approvalKey({
  jobId,
  approvalFence,
}: {
  jobId: string;
  approvalFence: number;
}): string {
  return `${jobId}:${approvalFence}`;
}

export function historyKey(candidate: HistoryCandidate): string {
  return `${candidate.jobId}:${candidate.executionFence}:${candidate.responseEventId}`;
}

export function sameIdentity(left: RequestIdentity, right: RequestIdentity): boolean {
  return (
    left.jobId === right.jobId &&
    left.client === right.client &&
    left.requestHash === right.requestHash &&
    left.requestId === right.requestId
  );
}

export function matchesPending(
  pending: Positioned<ApprovalPending>,
  choice: ApprovalChoice,
): boolean {
  return (
    sameIdentity(pending.record, choice) &&
    pending.record.approvalFence === choice.approvalFence &&
    pending.originSeq === choice.pendingSeq &&
    pending.author === choice.pendingAuthor &&
    pending.record.displayHash === choice.displayHash &&
    matchingSession(pending.record.sessionBinding, choice.sessionBinding) &&
    choiceMatchesDisplay(choice, pending.record.display)
  );
}

export function matchesSource(
  source: ApprovalSource,
  pending: Positioned<ApprovalPending>,
  choice: Positioned<ApprovalChoice>,
): boolean {
  return (
    source.jobId === pending.record.jobId &&
    source.approvalFence === pending.record.approvalFence &&
    source.pendingSeq === pending.originSeq &&
    source.pendingAuthor === pending.author &&
    source.choiceSeq === choice.originSeq &&
    source.choiceAuthor === choice.author &&
    matchingSession(source.sessionBinding, pending.record.sessionBinding) &&
    matchesPending(pending, choice.record)
  );
}

export function matchesOnce(
  record: ApprovalOnce,
  pending: Positioned<ApprovalPending>,
  choice: Positioned<ApprovalChoice>,
): boolean {
  const binding = pending.record.sessionBinding;
  const authorized = record.authorizedSession;
  const validSession =
    binding === undefined
      ? authorized === undefined
      : binding.kind === "active"
        ? matchingSession(binding, authorized)
        : authorized?.signerKey === binding.signerKey &&
          authorized.client === binding.client &&
          authorized.sessionGeneration === binding.baseGeneration + 1 &&
          authorized.activationId === record.jobId;
  return (
    validSession &&
    choice.record.action === "once" &&
    record.client === pending.record.client &&
    record.method === pending.record.display.method &&
    record.expiresAt === choice.createdAt + onceSeconds &&
    matchesSource(record, pending, choice)
  );
}

export function applyApprovalRecord(
  state: SharedState,
  record: ApprovalRecord,
  position: LogPosition,
): void {
  switch (record.kind) {
    case "approval_pending":
      insert(state.pendingApprovals, approvalKey(record), { record, ...position });
      break;
    case "approval_choice": {
      const key = approvalKey(record);
      const wait = state.pendingApprovals.get(key);
      invariant(wait !== undefined && matchesPending(wait, record));
      insert(state.choices, key, { record, ...position });
      break;
    }
    case "approval_once": {
      const key = approvalKey(record);
      const wait = state.pendingApprovals.get(key);
      const choice = state.choices.get(key);
      invariant(wait !== undefined && choice !== undefined && matchesOnce(record, wait, choice));
      insert(state.once, key, { record, ...position });
      break;
    }
    case "job_history":
      insert(state.historyCandidates, historyKey(record), { record, ...position });
      break;
  }
}

function insert<T>(map: Map<string, T>, key: string, value: T): void {
  invariant(!map.has(key));
  map.set(key, value);
}

export function historyFromOutcome(
  candidate: Positioned<HistoryCandidate | ApprovalPending>,
  outcome: JobOutcome,
): ConfirmedHistory | undefined {
  const { record, createdAt } = candidate;
  if (outcome.job_id !== record.jobId) return undefined;
  if (record.kind === "approval_pending") {
    if (
      outcome.state !== "expired_with_response" ||
      outcome.response_fence !== record.approvalFence ||
      outcome.response_event_id !== record.expiryResponseEventId ||
      outcome.approval_deadline === undefined ||
      outcome.approval_deadline > record.validUntilMax
    )
      return undefined;
    return { ...candidate, occurredAt: outcome.approval_deadline, sessionApplied: false };
  }
  if (
    outcome.state !== "completed" ||
    outcome.response_fence !== record.executionFence ||
    outcome.response_event_id !== record.responseEventId ||
    createdAt > record.jobDeadline
  )
    return undefined;
  return { ...candidate, occurredAt: createdAt, sessionApplied: outcome.session_applied };
}
