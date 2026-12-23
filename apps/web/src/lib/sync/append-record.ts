import { currentSyncRules, isSyncRulesInSeries } from "@rime/api-types";
import { RequestError, requireRequest } from "./failure.ts";
import { applyRecord, recordTags, type State } from "./state.ts";
import type { VerifiedEntry } from "./store.ts";
import type { Collision, CurrentRequest, LogRecord } from "./types.ts";
import { encodeLogRecord, InvalidLog, type LogVersion } from "./wire.ts";
import { isProvisional } from "./scope.ts";

export function collisionAt(entry: VerifiedEntry, tags: string[]): Collision | undefined {
  if (entry.kind === "record") {
    const matchedTags = tags.filter((tag) => entry.tags.includes(tag));
    return matchedTags.length === 0
      ? undefined
      : { kind: "record", record: entry.record, matchedTags };
  }
  const matchedTags: string[] = [];
  const requests = new Set<CurrentRequest>();
  const records = new Set<LogRecord>();
  for (const tag of tags) {
    const request = entry.requests.get(tag);
    if (request !== undefined) {
      matchedTags.push(tag);
      requests.add(request);
    }
    const record = entry.approvalRecords?.get(tag);
    if (record !== undefined) {
      matchedTags.push(tag);
      records.add(record);
    }
  }
  if (matchedTags.length === 0) return undefined;
  return {
    kind: "checkpoint",
    requests: [...requests],
    matchedTags,
    ...(records.size === 0 ? {} : { records: [...records] }),
  };
}

export function suppressPush(record: LogRecord): boolean {
  return (
    record.kind === "approval_pending" ||
    record.kind === "approval_choice" ||
    record.kind === "approval_once" ||
    record.kind === "job_history" ||
    record.kind === "cancel_secret" ||
    (record.kind === "decision" && (record.effect === undefined || record.outbound !== undefined))
  );
}

export function payload(
  keys: Parameters<typeof recordTags>[0],
  decision: LogRecord,
  version: LogVersion,
): { plaintext: Uint8Array; tags: string[] } {
  try {
    const tags = recordTags(keys, decision);
    return { tags, plaintext: encodeLogRecord(decision, version) };
  } catch {
    throw new RequestError("decision");
  }
}

/** The most bytes of one record. Every checkpoint has to carry a decision that waits for a confirmation. */
export const recordLimit = (provisional: boolean): number => (provisional ? 4096 : 32 * 1024);

export function validAppend(
  state: State,
  decision: LogRecord,
  size: number,
  matched: boolean,
  rulesId?: string,
): boolean {
  requireRequest(
    rulesId === undefined || isSyncRulesInSeries(rulesId, currentSyncRules()),
    "decision",
  );
  const provisional =
    decision.kind === "approve_session" ||
    (decision.kind === "decision" && isProvisional(decision));
  requireRequest(size <= recordLimit(provisional), "size");
  return (
    decision.kind !== "decision" ||
    decision.consumeSecret === undefined ||
    state.secrets.has(decision.consumeSecret) ||
    state.bunker?.secret === decision.consumeSecret ||
    matched
  );
}

export function validateFold(
  state: State,
  decision: LogRecord,
  seq: number,
  createdAt: number,
  author: string,
  version: LogVersion,
  rulesId?: string,
): void {
  requireRequest(
    rulesId === undefined || isSyncRulesInSeries(rulesId, currentSyncRules()),
    "decision",
  );
  try {
    applyRecord(structuredClone(state), decision, seq, createdAt, author, version, rulesId);
  } catch (error) {
    if (error instanceof InvalidLog) requireRequest(false, "decision");
    throw error;
  }
}
