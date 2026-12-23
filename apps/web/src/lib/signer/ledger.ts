import type { UserSignature } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { SyncRulesMismatch } from "../api/error.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import type {
  Collision,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
  RequestIdentity,
} from "../sync/index.ts";
import { historyFromOutcome } from "../sync/shared-state.ts";
import { hex32, knownOutcome, type Jobs } from "./jobs.ts";

export type DecisionRecord = Extract<LogDecision, { kind: "decision" }>;

function sameRequest(left: RequestIdentity, right: RequestIdentity): boolean {
  return left.client === right.client && left.requestId === right.requestId;
}

export async function current(log: PermissionLog, minimum?: number): Promise<PermissionSnapshot> {
  const reply = await log.catchUp(minimum);
  if (reply.result !== "current" || reply.snapshot.writeBlocked !== undefined)
    throw new ApiFailure("unavailable");
  return reply.snapshot;
}

function collisionDecision(
  collision: Collision,
  proposed: DecisionRecord,
): DecisionRecord | undefined {
  if (collision.kind === "record" && collision.record.kind === "decision") {
    const record = collision.record;
    if (sameRequest(record, proposed)) return record;
    if (proposed.consumeSecret !== undefined && proposed.consumeSecret === record.consumeSecret)
      return undefined;
  }
  if (collision.kind === "checkpoint") {
    const match = collision.requests.find(({ original }) => sameRequest(original, proposed));
    if (match !== undefined) return match.original;
    // A checkpoint deliberately stores the consumed secret's tag only.
    if (proposed.consumeSecret !== undefined) return undefined;
  }
  throw new ApiFailure("invalid_response");
}

export type Authorization =
  | { kind: "proceed"; record: DecisionRecord; signatures: UserSignature[]; inherited: boolean }
  | { kind: "republish"; eventId: string; record: DecisionRecord }
  | { kind: "wait" }
  | { kind: "behind" }
  | { kind: "secret_spent" }
  | { kind: "deny"; reason: string };

export async function authorize(
  log: PermissionLog,
  jobs: Jobs,
  snapshot: PermissionSnapshot,
  proposed: DecisionRecord,
): Promise<Authorization> {
  const reply = await log.appendDecision(snapshot, proposed);
  switch (reply.result) {
    case "appended":
      return { kind: "proceed", record: proposed, signatures: [], inherited: false };
    case "behind":
      return { kind: "behind" };
    case "invalid_secret":
      return { kind: "secret_spent" };
    case "tag_taken": {
      const original = collisionDecision(reply.collision, proposed);
      if (original === undefined) return { kind: "secret_spent" };
      if (original.requestHash !== proposed.requestHash)
        return { kind: "deny", reason: "request_id_reused" };
      return inherit(log, jobs, proposed, original, reply.seq);
    }
    case "invalid_request":
    case "rotation_required":
    case "unavailable":
      throw new ApiFailure("unavailable");
    default:
      throw new ApiFailure("invalid_response");
  }
}

async function inherit(
  log: PermissionLog,
  jobs: Jobs,
  request: RequestIdentity,
  original: DecisionRecord,
  minimum: number,
): Promise<Authorization> {
  const snapshot = await current(log, minimum);
  const chain = matchingChain(snapshot, original);
  if (chain === undefined) throw new ApiFailure("invalid_response");

  const job = chain.currentJobId;
  if (job !== request.jobId) {
    const outcome = await jobs.outcome(job);
    if (outcome.state === "completed") {
      if (!hex32(outcome.response_event_id)) throw new ApiFailure("invalid_response");
      return { kind: "republish", eventId: outcome.response_event_id, record: original };
    }
    if (outcome.state === "open") return { kind: "wait" };
    if (cancelled(snapshot, original)) return { kind: "deny", reason: "connection_cancelled" };

    const next = await log.appendDecision(snapshot, {
      ...request,
      kind: "retry",
      previousJobId: job,
    });
    // The next pass reads the updated verified chain before considering this request again.
    if (next.result === "behind" || next.result === "tag_taken") return { kind: "behind" };
    if (next.result !== "appended") throw new ApiFailure("unavailable");
    return {
      kind: "proceed",
      record: original,
      inherited: true,
      signatures: await earlierSignatures(jobs, [...chain.previousJobIds, job]),
    };
  }
  if (cancelled(snapshot, original)) return { kind: "deny", reason: "connection_cancelled" };
  return {
    kind: "proceed",
    record: original,
    inherited: true,
    signatures: await earlierSignatures(jobs, chain.previousJobIds),
  };
}

function matchingChain(
  snapshot: PermissionSnapshot,
  original: DecisionRecord,
): ReturnType<PermissionSnapshot["currentRequest"]> {
  const chain = snapshot.currentRequest(original.client, original.requestId);
  return chain?.original.jobId === original.jobId &&
    chain.original.requestHash === original.requestHash
    ? chain
    : undefined;
}

type Action = Extract<Authorization, { kind: "proceed" | "republish" | "deny" }>;

/** A replay may only use the permission recorded for this exact request. */
export async function checkInherited(
  log: PermissionLog,
  action: Action,
  request: Nip46Request | undefined,
): Promise<Action> {
  if (
    action.kind === "deny" ||
    (action.kind === "proceed" && !action.inherited) ||
    action.record.decision.kind === "deny"
  )
    return action;
  const snapshot = await current(log);
  const chain = matchingChain(snapshot, action.record);
  if (chain === undefined) throw new ApiFailure("invalid_response");
  if (chain.narrowed) return { kind: "deny", reason: "permissions_changed" };
  if (action.kind === "proceed" && cancelled(snapshot, action.record))
    return { kind: "deny", reason: "connection_cancelled" };
  if (request !== undefined) {
    const decision = decide(snapshot.clients.get(action.record.client), request);
    if (decision.kind === "deny") return decision;
  }
  return action;
}

function cancelled(snapshot: PermissionSnapshot, original: DecisionRecord): boolean {
  return original.effect?.kind === "connect" && !snapshot.pending.has(original.jobId);
}

async function earlierSignatures(jobs: Jobs, earlier: readonly string[]): Promise<UserSignature[]> {
  const signatures: UserSignature[] = [];
  /* oxlint-disable eslint/no-await-in-loop */
  for (const id of earlier) {
    const outcome = await jobs.outcome(id);
    if (outcome.state !== "closed") throw new ApiFailure("invalid_response");
    if (outcome.user_signature !== undefined) signatures.push(outcome.user_signature);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return signatures;
}

async function settleConnect(
  log: PermissionLog,
  jobs: Jobs,
  snapshot: PermissionSnapshot,
  record: DecisionRecord,
  version: number | undefined,
): Promise<boolean> {
  // A checkpoint drops requests after a day. Version 2 never moves a request to another job, so the record still names it.
  const job =
    matchingChain(snapshot, record)?.currentJobId ?? (version === 2 ? record.jobId : undefined);
  if (job === undefined) return false;
  const outcome = await knownOutcome(jobs, job);
  if (outcome === undefined || outcome.state === "open" || outcome.state === "awaiting_approval")
    return false;
  let confirmed = outcome.state === "completed" && outcome.session_applied;
  if (jobs.api.protocol === 2 && outcome.state === "completed") {
    const history =
      snapshot.shared?.history.get(outcome.job_id) ??
      [...(snapshot.shared?.historyCandidates.values() ?? [])]
        .map((candidate) => historyFromOutcome(candidate, outcome))
        .find((candidate) => candidate !== undefined);
    if (history === undefined) return false;
    confirmed =
      history.record.kind === "job_history" &&
      history.record.result === "ok" &&
      (record.effect?.kind !== "connect" || history.sessionApplied);
  }
  const kind = confirmed ? "confirm" : "cancel";
  const reply = await log.appendDecision(snapshot, { kind, jobId: record.jobId });
  if (reply.result === "appended" || reply.result === "behind" || reply.result === "tag_taken") {
    return true;
  }
  throw new ApiFailure("unavailable");
}

/** The device that made a connection may never settle it, so the next request of that app does. */
async function settleNewConnection(
  log: PermissionLog,
  snapshot: PermissionSnapshot,
  minimum: number,
  client: string,
): Promise<PermissionSnapshot> {
  const unsettled = [...snapshot.pending.values()].some(
    ({ record }) =>
      record.kind === "decision" && record.client === client && record.outbound !== undefined,
  );
  if (!unsettled) return snapshot;
  await log.reconcileOutbound?.().catch((error: unknown) => {
    // Without the outcome the app's requests are asked, and the next one tries again.
    if (!(error instanceof ApiFailure) || error instanceof SyncRulesMismatch) throw error;
  });
  return current(log, minimum);
}

export async function permissionsFor(
  log: PermissionLog,
  jobs: Jobs,
  minimum: number,
  identity: RequestIdentity,
  connectsOnly = false,
): Promise<PermissionSnapshot> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapshot = await current(log, minimum);
    let refresh = false;
    for (const { record, version } of snapshot.pending.values()) {
      if (
        record.kind !== "decision" ||
        record.outbound !== undefined ||
        record.client !== identity.client ||
        sameRequest(record, identity) ||
        (connectsOnly && record.effect?.kind !== "connect")
      )
        continue;
      if (await settleConnect(log, jobs, snapshot, record, version)) {
        refresh = true;
        break;
      }
    }
    if (!refresh) return settleNewConnection(log, snapshot, minimum, identity.client);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("unavailable");
}

/**
 * Settles the unfinished connections of an app as its next request does. The empty IDs match no request.
 * Throws when the server could not be asked. `reconcileOutbound` does not tell, so its remaining jobs are asked for here.
 */
export async function settleConnections(log: PermissionLog, jobs: Jobs, client: string) {
  const asker = { client, requestId: "", requestHash: "", jobId: "" };
  const { pending } = await permissionsFor(log, jobs, 0, asker, true);
  await Promise.all(
    [...pending.values()].flatMap(({ record }) =>
      record.kind === "decision" && record.client === client && record.outbound !== undefined
        ? [knownOutcome(jobs, record.jobId)]
        : [],
    ),
  );
}

export async function finalize(log: PermissionLog, jobs: Jobs, id: string): Promise<void> {
  try {
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await current(log);
      const { record, version } = snapshot.pending.get(id) ?? {};
      if (record?.kind !== "decision") return;
      if (!(await settleConnect(log, jobs, snapshot, record, version))) return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  } catch (error) {
    if (error instanceof SyncRulesMismatch) throw error;
    // The next request reconciles the pending log entry.
  }
}
