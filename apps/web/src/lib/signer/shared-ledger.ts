// oxlint-disable eslint/max-lines, import/max-dependencies -- the shared processing entry points implement one authorization contract
import type { ClientSession, JobOutcome, LeaseRef } from "@rime/api-types";
import { ApiFailure } from "../api/error.ts";
import type { Nip46Request } from "../policy/index.ts";
import { sessionKey } from "../sync/policy-record.ts";
import { openOutcome } from "../sync/reconcile.ts";
import {
  approvalKey,
  historyFromOutcome,
  matchesSource,
  sameIdentity,
} from "../sync/shared-state.ts";
import type {
  ActiveSession,
  ApprovalSource,
  OnceSource,
  SessionBinding,
} from "../sync/shared-types.ts";
import { matchingSession } from "../sync/shared-wire.ts";
import type { PermissionSnapshot, RequestIdentity } from "../sync/types.ts";
import type { DecisionRecord } from "./ledger.ts";
import { hex32, type Jobs } from "./jobs.ts";

export async function bindSharedRequest(
  jobs: Jobs,
  id: string,
  lease: LeaseRef,
  binding: { request_key: string; request_digest: string },
) {
  if (jobs.api.protocol !== 2) throw new ApiFailure("unavailable");
  const reply = await jobs.step(id, { step: "bind_request", lease, ...binding }, "request_bound");
  if (
    !hex32(reply.owner_job_id) ||
    (reply.replay_event_id !== undefined &&
      (!hex32(reply.replay_event_id) || reply.owner_job_id === id))
  )
    throw new ApiFailure("invalid_response");
  return { ownerJobId: reply.owner_job_id, replayEventId: reply.replay_event_id };
}

export type ChoiceResult =
  | { kind: "waiting" }
  | { kind: "reconfirm" }
  | { kind: "ready"; action: "once" | "always" | "deny"; source: ApprovalSource };

type BindingContext =
  | { version: 2; clientGeneration?: number }
  | { version: 3; session: SessionBinding | undefined };

/** Without the positions of the log nothing proves that the approval still stands. */
function narrowedSince(snapshot: PermissionSnapshot, client: string, pendingSeq: number): boolean {
  return snapshot.lastNarrowing === undefined || snapshot.lastNarrowing(client) > pendingSeq;
}

function invalidSource(
  snapshot: PermissionSnapshot,
  client: string,
  source: ApprovalSource,
): boolean {
  return (
    snapshot.members?.includes(source.choiceAuthor) !== true ||
    narrowedSince(snapshot, client, source.pendingSeq)
  );
}

/**
 * The app made or is making a new connection after the user was asked. The user chose a new scope for that connection, so
 * neither the choice for this request nor a short permit outlives it (4.4.7).
 */
function reconnectedSince(
  snapshot: PermissionSnapshot,
  client: string,
  pendingSeq: number,
): boolean {
  return (
    (snapshot.connectionSeq?.(client) ?? 0) > pendingSeq ||
    [...snapshot.pending.values()].some(
      ({ originSeq, record }) =>
        record.kind === "decision" &&
        record.client === client &&
        record.effect?.kind === "connect" &&
        originSeq > pendingSeq,
    )
  );
}

/** Evaluate S2 at a fresh verified head, using the current server wait and recomputed display. */
export function sharedChoice(
  snapshot: PermissionSnapshot,
  request: RequestIdentity,
  outcome: JobOutcome,
  displayHash: string,
  context: BindingContext,
  now: number,
): ChoiceResult {
  const wait = outcome.approval;
  if (
    !openOutcome(outcome) ||
    outcome.job_id !== request.jobId ||
    wait === undefined ||
    now >= wait.deadline
  )
    return { kind: "waiting" };
  const key = approvalKey({ jobId: request.jobId, approvalFence: wait.fence });
  const pending = snapshot.shared?.pendingApprovals.get(key);
  if (
    pending === undefined ||
    !sameIdentity(request, pending.record) ||
    pending.record.displayHash !== displayHash ||
    (context.version === 2 && pending.record.sessionBinding !== undefined) ||
    (context.version === 3 &&
      (context.session === undefined ||
        !matchingSession(context.session, pending.record.sessionBinding)))
  )
    return { kind: "reconfirm" };
  if (
    narrowedSince(snapshot, request.client, pending.originSeq) ||
    reconnectedSince(snapshot, request.client, pending.originSeq)
  )
    return { kind: "reconfirm" };
  const choice = snapshot.shared?.choices.get(key);
  if (choice === undefined) return { kind: "waiting" };
  const source: ApprovalSource = {
    jobId: request.jobId,
    approvalFence: wait.fence,
    pendingSeq: pending.originSeq,
    pendingAuthor: pending.author,
    choiceSeq: choice.originSeq,
    choiceAuthor: choice.author,
    ...(pending.record.sessionBinding === undefined
      ? {}
      : { sessionBinding: pending.record.sessionBinding }),
  };
  if (!matchesSource(source, pending, choice) || invalidSource(snapshot, request.client, source))
    return { kind: "reconfirm" };
  return { kind: "ready", action: choice.record.action, source };
}

export interface RetryIdentity {
  jobId: string;
  requestId: string;
  client: string;
  signerKey: string;
  userKey: string;
  method: Exclude<Nip46Request["method"], "connect">;
  paramsHash: string;
  clientGeneration: number;
  sessionKnown: boolean;
  /** Required by the version 3 caller, including for a migrated legacy row. */
  context: BindingContext;
}

export type RetryResult =
  | { kind: "ordinary" }
  | { kind: "wait" }
  | { kind: "allow"; source: OnceSource };

/** Evaluate U19 without publishing anything or extending the original expiry. */
// oxlint-disable-next-line eslint/max-lines-per-function -- one pass over verified permits and possible in-flight origins
export async function matchShortPermit(
  snapshot: PermissionSnapshot,
  jobs: Jobs,
  intent: RetryIdentity,
  now: number,
): Promise<RetryResult> {
  const shared = snapshot.shared;
  if (shared === undefined) return { kind: "ordinary" };
  let waiting = false;
  /* oxlint-disable eslint/no-await-in-loop */
  for (const permit of shared.once.values()) {
    const { record } = permit;
    const key = approvalKey(record);
    const pending = shared.pendingApprovals.get(key);
    if (
      pending === undefined ||
      pending.record.requestId === intent.requestId ||
      record.jobId === intent.jobId ||
      record.client !== intent.client ||
      record.signerKey !== intent.signerKey ||
      record.userKey !== intent.userKey ||
      record.method !== intent.method ||
      record.paramsHash !== intent.paramsHash ||
      now >= record.expiresAt ||
      invalidSource(snapshot, intent.client, record) ||
      reconnectedSince(snapshot, intent.client, record.pendingSeq) ||
      !validRetrySession(intent, record)
    )
      continue;
    const history = shared.history.get(record.jobId);
    const confirmed = history ?? (await confirmedOutcome(snapshot, jobs, record.jobId));
    if (confirmed === "open") {
      waiting = true;
      continue;
    }
    if (confirmed?.record.kind !== "job_history" || confirmed.record.result !== "ok") continue;
    const {
      jobId,
      approvalFence,
      pendingSeq,
      pendingAuthor,
      choiceSeq,
      choiceAuthor,
      expiresAt,
      sessionBinding,
      authorizedSession,
    } = record;
    return {
      kind: "allow",
      source: {
        jobId,
        approvalFence,
        pendingSeq,
        pendingAuthor,
        choiceSeq,
        choiceAuthor,
        expiresAt,
        ...(sessionBinding === undefined || authorizedSession === undefined
          ? {}
          : { sessionBinding, authorizedSession }),
      },
    };
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return waiting ? { kind: "wait" } : { kind: "ordinary" };
}

function validRetrySession(
  intent: RetryIdentity,
  record: OnceSource & { clientGenerationAtClaim: number },
): boolean {
  if (!intent.sessionKnown) return false;
  if (intent.context.version === 3)
    return (
      record.authorizedSession !== undefined &&
      matchingSession(record.authorizedSession, intent.context.session)
    );
  return (
    record.sessionBinding === undefined &&
    intent.clientGeneration === record.clientGenerationAtClaim
  );
}

async function confirmedOutcome(snapshot: PermissionSnapshot, jobs: Jobs, id: string) {
  const outcome = await jobs.outcome(id);
  if (openOutcome(outcome)) return "open" as const;
  for (const candidate of snapshot.shared?.historyCandidates.values() ?? []) {
    const history = historyFromOutcome(candidate, outcome);
    if (history !== undefined) return history;
  }
  return null;
}

export type EffectDecision =
  | { kind: "allow"; validBefore?: number }
  | { kind: "deny"; reason: string };

/** Revalidate an appended decision from the supplied latest head before any effect. */
export function sharedEffect(
  snapshot: PermissionSnapshot,
  request: RequestIdentity,
  context: BindingContext,
  now: number,
): EffectDecision {
  const current = snapshot.currentRequest(request.client, request.requestId);
  if (current === undefined || !sameIdentity(request, current.original))
    throw new ApiFailure("invalid_response");
  const { original, narrowed } = current;
  if (original.decision.kind === "deny") return original.decision;
  const source = original.onceSource ?? original.approvalSource;
  if (
    narrowed ||
    (context.version === 2 && original.sessionBinding !== undefined) ||
    (source !== undefined &&
      (invalidSource(snapshot, request.client, source) ||
        reconnectedSince(snapshot, request.client, source.pendingSeq))) ||
    (context.version === 3 &&
      (context.session === undefined || !matchingSession(original.sessionBinding, context.session)))
  ) {
    return { kind: "deny", reason: "permission_changed" };
  }
  const validBefore = original.onceSource?.expiresAt;
  if (validBefore === undefined) return { kind: "allow" };
  if (now >= validBefore) return { kind: "deny", reason: "approval_expired" };
  if (context.version === 2 && original.onceSource !== undefined) {
    const permit = snapshot.shared?.once.get(approvalKey(original.onceSource))?.record;
    // Older decisions can still reference a connect permit issued before the session began.
    if (
      permit === undefined ||
      context.clientGeneration !==
        permit.clientGenerationAtClaim + (permit.method === "connect" ? 1 : 0)
    )
      return { kind: "deny", reason: "permission_changed" };
  }
  return { kind: "allow", validBefore };
}

/** Lets the server carry out effects of this lease at the head that the caller judged, and at no other. */
export async function authorizeHead(
  jobs: Jobs,
  jobId: string,
  lease: LeaseRef,
  { head, memberVersion, members }: PermissionSnapshot,
  validBefore?: number,
): Promise<void> {
  if (jobs.api.protocol !== 2 || memberVersion === undefined || members === undefined)
    throw new ApiFailure("unavailable");
  await jobs.step(
    jobId,
    {
      step: "authorize",
      lease,
      sync_head: head,
      member_version: memberVersion,
      ...(validBefore === undefined ? {} : { valid_before: validBefore }),
    },
    "authorized",
  );
}

/** Selected successful replies can be republished only in their original authorization. */
export function mayRepublish(
  outcome: JobOutcome,
  responseEventId: string,
  snapshot: PermissionSnapshot,
  decision: DecisionRecord | undefined,
  context: BindingContext,
  activated?: ActiveSession,
): boolean {
  if (responseEventId !== outcome.response_event_id) return false;
  if (outcome.state === "expired_with_response") return true;
  if (
    outcome.state !== "completed" ||
    decision === undefined ||
    decision.jobId !== outcome.job_id ||
    decision.decision.kind !== "allow"
  )
    return false;
  const original = snapshot.currentRequest(decision.client, decision.requestId);
  if (original === undefined || !sameIdentity(original.original, decision) || original.narrowed)
    return false;
  const source = original.original.approvalSource ?? original.original.onceSource;
  if (source !== undefined && invalidSource(snapshot, decision.client, source)) return false;
  if (context.version === 2) return original.original.sessionBinding === undefined;
  const start = original.original.sessionBinding;
  if (
    start?.kind === "begin" &&
    (activated === undefined ||
      !outcome.session_applied ||
      activated.activationId !== decision.jobId ||
      activated.signerKey !== start.signerKey ||
      activated.client !== start.client ||
      activated.sessionGeneration !== start.baseGeneration + 1)
  )
    return false;
  const binding =
    original.original.onceSource?.authorizedSession ??
    (start?.kind === "begin" ? activated : start);
  return binding !== undefined && matchingSession(binding, context.session);
}

/** A legacy known row supplies the generation to end, but cannot authorize operations. */
export function sessionFor(snapshot: PermissionSnapshot, row: ClientSession, signerKey: string) {
  if (row.signer_key !== signerKey || row.state !== "known") return null;
  const policy = snapshot.shared?.policy;
  const key = sessionKey(signerKey, row.client_key);
  const active = policy?.active.get(key);
  if (active?.sessionGeneration === row.generation) {
    if (policy?.ended.get(key)?.has(row.generation) === true) return null;
    return {
      binding: active,
      logout: {
        kind: "active",
        signerKey,
        sessionGeneration: row.generation,
        activationId: active.activationId,
      },
    } as const;
  }
  return { logout: { kind: "legacy_row", signerKey, sessionGeneration: row.generation } } as const;
}
