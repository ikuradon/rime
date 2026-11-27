import { isRecord } from "../api/error.ts";
import {
  applyPolicyRecord,
  emptyPolicyState,
  isPolicyRecord,
  sessionKey,
  targetMatches,
} from "./policy-record.ts";
import type { PolicyState, SessionTarget } from "./shared-types.ts";
import { hex, isSessionBinding, isSessionTarget, kind, only, u64 } from "./shared-wire.ts";
import { invariant } from "./wire.ts";

export function writePolicyCheckpoint(policy: PolicyState = emptyPolicyState()) {
  return {
    active: [...policy.active.values()],
    ended: [...policy.ended].flatMap(([key, rows]) =>
      [...rows.values()].map(({ originSeq, target }) => ({ key, originSeq, target })),
    ),
    logout: [...policy.logout],
    autoSign: [...policy.autoSign],
    audit: [...policy.audit.values()],
    gaps: policy.gaps,
    cursor: policy.cursor,
  };
}

function position(value: unknown, base: number): value is number {
  return u64(value) && value > 0 && value <= base;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- validates the checkpoint sections and their dependencies
export function readPolicyCheckpoint(value: unknown, base: number): PolicyState {
  invariant(isRecord(value) && only(value, "active ended logout autoSign audit gaps cursor"));
  const { active, ended, logout, autoSign, audit, gaps, cursor } = value;
  invariant(
    Array.isArray(active) &&
      Array.isArray(ended) &&
      Array.isArray(logout) &&
      Array.isArray(autoSign) &&
      Array.isArray(audit) &&
      Array.isArray(gaps) &&
      u64(cursor),
  );
  const policy = emptyPolicyState();
  for (const row of ended as unknown[]) {
    invariant(isRecord(row) && only(row, "key target originSeq"));
    const { key, target, originSeq } = row;
    invariant(
      typeof key === "string" &&
        isSessionTarget(target) &&
        key.startsWith(target.signerKey + ":") &&
        hex(key.slice(65)) &&
        position(originSeq, base),
    );
    const targets =
      policy.ended.get(key) ?? new Map<number, { target: SessionTarget; originSeq: number }>();
    invariant(!targets.has(target.sessionGeneration));
    targets.set(target.sessionGeneration, { target, originSeq });
    policy.ended.set(key, targets);
  }
  for (const row of active as unknown[]) {
    invariant(isSessionBinding(row) && row.kind === "active");
    const key = sessionKey(row.signerKey, row.client);
    const endedSession = policy.ended.get(key)?.get(row.sessionGeneration);
    invariant(
      !policy.active.has(key) &&
        (endedSession === undefined || !targetMatches(row, endedSession.target)),
    );
    policy.active.set(key, row);
  }
  readLogout(policy, logout, base);
  readEvents(policy, audit, gaps, base);
  for (const pair of autoSign as unknown[]) {
    invariant(Array.isArray(pair) && pair.length === 2);
    const id: unknown = pair[0];
    const row: unknown = pair[1];
    invariant(
      hex(id) &&
        !policy.autoSign.has(id) &&
        isRecord(row) &&
        only(row, "client eventKind reservedAt") &&
        hex(row["client"]) &&
        kind(row["eventKind"]) &&
        u64(row["reservedAt"]),
    );
    policy.autoSign.set(id, {
      client: row["client"],
      eventKind: row["eventKind"],
      reservedAt: row["reservedAt"],
    });
  }
  policy.cursor = cursor;
  return policy;
}

function readLogout(policy: PolicyState, logout: unknown[], base: number): void {
  for (const pair of logout) {
    invariant(Array.isArray(pair) && pair.length === 2);
    const id: unknown = pair[0];
    const row: unknown = pair[1];
    invariant(
      hex(id) &&
        !policy.logout.has(id) &&
        isRecord(row) &&
        only(row, "client target originSeq") &&
        hex(row["client"]) &&
        isSessionTarget(row["target"]) &&
        position(row["originSeq"], base),
    );
    const target = policy.ended
      .get(sessionKey(row["target"].signerKey, row["client"]))
      ?.get(row["target"].sessionGeneration);
    invariant(target !== undefined && target.originSeq >= row["originSeq"]);
    policy.logout.set(id, {
      client: row["client"],
      target: row["target"],
      originSeq: row["originSeq"],
    });
  }
}

function readEvents(policy: PolicyState, audit: unknown[], gaps: unknown[], base: number): void {
  for (const row of audit) {
    invariant(isRecord(row) && only(row, "record originSeq author createdAt"));
    const { record, originSeq, author, createdAt } = row;
    invariant(
      isRecord(record) &&
        isPolicyRecord(record) &&
        record.kind === "security_event" &&
        position(originSeq, base) &&
        hex(author) &&
        u64(createdAt),
    );
    applyPolicyRecord(policy, record, { originSeq, author, createdAt });
  }
  for (const gap of gaps) {
    invariant(
      isRecord(gap) &&
        isPolicyRecord(gap) &&
        gap.kind === "security_gap" &&
        !policy.gaps.some(
          (row) => row.fromCursor === gap.fromCursor && row.throughCursor === gap.throughCursor,
        ),
    );
    policy.gaps.push(gap);
  }
}
