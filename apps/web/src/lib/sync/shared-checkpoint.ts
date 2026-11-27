import { isRecord } from "../api/error.ts";
import { approvalKey, applyApprovalRecord, emptySharedState } from "./shared-state.ts";
import type { SharedState } from "./shared-types.ts";
import { hex, isApprovalRecord, only, u64 } from "./shared-wire.ts";
import { invariant } from "./wire.ts";
import { readPolicyCheckpoint, writePolicyCheckpoint } from "./policy-checkpoint.ts";

export function writeSharedCheckpoint(shared: SharedState | undefined, version: 2 | 3) {
  const state = shared ?? emptySharedState();
  invariant(version === 3 || state.policy === undefined);
  return {
    candidates: [
      ...state.pendingApprovals.values(),
      ...state.choices.values(),
      ...state.once.values(),
      ...state.historyCandidates.values(),
    ].toSorted((a, b) => a.originSeq - b.originSeq),
    history: [...state.history.values()].toSorted((a, b) => a.originSeq - b.originSeq),
    ...(version === 3 ? { policy: writePolicyCheckpoint(state.policy) } : {}),
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- validates positions and their carried dependencies
export function readSharedCheckpoint(raw: unknown, base: number, version: 2 | 3): SharedState {
  invariant(
    isRecord(raw) &&
      only(raw, version === 3 ? "candidates history policy" : "candidates history") &&
      Array.isArray(raw["candidates"]) &&
      Array.isArray(raw["history"]),
  );
  const state = emptySharedState();
  if (version === 3) state.policy = readPolicyCheckpoint(raw["policy"], base);
  let last = 0;
  for (const candidate of raw["candidates"] as unknown[]) {
    invariant(isRecord(candidate) && only(candidate, "originSeq author createdAt record"));
    const { originSeq, author, createdAt, record } = candidate;
    invariant(
      u64(originSeq) &&
        originSeq > last &&
        originSeq <= base &&
        hex(author) &&
        u64(createdAt) &&
        isRecord(record) &&
        isApprovalRecord(record, recordVersion(record, version)),
    );
    applyApprovalRecord(state, record, { originSeq, author, createdAt });
    last = originSeq;
  }
  last = 0;
  for (const row of raw["history"] as unknown[]) {
    invariant(
      isRecord(row) && only(row, "originSeq author createdAt record occurredAt sessionApplied"),
    );
    const { originSeq, author, createdAt, record, occurredAt, sessionApplied } = row;
    invariant(
      u64(originSeq) &&
        originSeq > last &&
        originSeq <= base &&
        hex(author) &&
        u64(createdAt) &&
        u64(occurredAt) &&
        typeof sessionApplied === "boolean" &&
        isRecord(record) &&
        isApprovalRecord(record, recordVersion(record, version)),
    );
    invariant(record.kind === "job_history" || record.kind === "approval_pending");
    invariant(
      record.kind === "job_history"
        ? occurredAt === createdAt
        : record.kind === "approval_pending" &&
            !sessionApplied &&
            occurredAt <= record.validUntilMax,
    );
    invariant(!state.history.has(record.jobId));
    state.history.set(record.jobId, {
      originSeq,
      author,
      createdAt,
      record,
      occurredAt,
      sessionApplied,
    });
    last = originSeq;
  }
  // A terminal timeout cannot be evidence of success for a carried short permit.
  for (const once of state.once.values()) {
    const entry = state.history.get(once.record.jobId);
    invariant(
      entry === undefined || (entry.record.kind === "job_history" && entry.record.result === "ok"),
    );
    invariant(state.pendingApprovals.has(approvalKey(once.record)));
  }
  return state;
}

function recordVersion(record: Record<string, unknown>, version: 2 | 3): 2 | 3 {
  // Checkpoint v4 can carry decisions and the already-hashed displays from v2.
  return version === 3 &&
    (record["sessionBinding"] !== undefined ||
      (isRecord(record["display"]) && record["display"]["clientMetadata"] !== undefined))
    ? 3
    : 2;
}
