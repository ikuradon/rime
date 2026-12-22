import { hexToBytes } from "@noble/hashes/utils.js";
import { counterBytes, policyTags } from "./policy-record.ts";
import type { State } from "./state.ts";
import type { LogRecord } from "./types.ts";
import type { EpochKeys } from "./wasm.ts";

export function recordTags(keys: EpochKeys, record: LogRecord): string[] {
  switch (record.kind) {
    case "decision":
      return decisionTags(keys, record);
    case "retry":
      return [keys.retryTag(record.previousJobId)];
    case "confirm":
    case "cancel":
      return [keys.uniqueTag("resolve", [encodeSecret(record.jobId)])];
    case "approve_session":
      return [keys.uniqueTag("approve_session", [encodeSecret(record.operationId)])];
    case "confirm_session":
    case "cancel_session":
      return [keys.uniqueTag("resolve_session", [encodeSecret(record.operationId)])];
    case "restrict":
      return record.effect.kind === "logout" && record.effect.target !== undefined
        ? [keys.uniqueTag("client-logout", [hexToBytes(record.operationId)])]
        : [keys.uniqueTag("restrict", [encodeSecret(record.operationId)])];
    case "issue_secret":
      return [keys.uniqueTag("issue", [encodeSecret(record.secret)])];
    case "cancel_secret":
      return [keys.secretTag(encodeSecret(record.secret))];
    case "approval_pending":
    case "approval_choice":
    case "approval_once":
      return [
        keys.uniqueTag(record.kind.replaceAll("_", "-"), [
          hexToBytes(record.jobId),
          counterBytes(record.approvalFence),
        ]),
      ];
    case "job_history":
      return [
        keys.uniqueTag("job-history", [
          hexToBytes(record.jobId),
          counterBytes(record.executionFence),
          hexToBytes(record.responseEventId),
        ]),
      ];
    case "logout_settled":
    case "security_event":
    case "security_gap":
    case "security_cursor":
      return policyTags(keys, record);
    default:
      throw new Error("unknown log record");
  }
}

function decisionTags(
  keys: EpochKeys,
  { client, requestId, consumeSecret }: Extract<LogRecord, { kind: "decision" }>,
): string[] {
  const tags = [keys.requestTag(client, requestId)];
  if (consumeSecret !== undefined) tags.push(keys.secretTag(encodeSecret(consumeSecret)));
  return tags;
}

export function carriedApprovalIndex(keys: EpochKeys, state: State): Map<string, LogRecord> {
  const tags = new Map<string, LogRecord>();
  const shared = state.shared;
  if (shared === undefined) return tags;
  for (const candidate of [
    ...shared.pendingApprovals.values(),
    ...shared.choices.values(),
    ...shared.once.values(),
    ...shared.historyCandidates.values(),
    ...shared.history.values(),
    ...(shared.policy?.audit.values() ?? []),
  ]) {
    for (const tag of recordTags(keys, candidate.record)) {
      if (tags.has(tag)) continue;
      tags.set(tag, candidate.record);
    }
  }
  for (const [operationId, row] of shared.policy?.logout ?? []) {
    const record = {
      kind: "restrict",
      client: row.client,
      operationId,
      effect: { kind: "logout", target: row.target },
    } as const;
    for (const tag of recordTags(keys, record)) tags.set(tag, record);
  }
  return tags;
}

function encodeSecret(value: string): Uint8Array {
  // The secret in a bunker URI is the hex string itself.
  return new TextEncoder().encode(value);
}
