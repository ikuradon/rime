// oxlint-disable eslint/max-lines, import/max-dependencies -- permission state folds a closed set of signed record variants
import type { ClientRecord } from "../policy/index.ts";
import type {
  CurrentRequest,
  LogDecision,
  LogRecord,
  Narrowing,
  PermissionSnapshot,
  RequestIdentity,
  SessionApproval,
} from "./types.ts";
import {
  applyEffect,
  keepCommon,
  lastNarrowing,
  legacyProjection,
  permissionsForShared,
  type ClientState,
} from "./permission-state.ts";
import type { EpochKeys } from "./wasm.ts";
import type { ActiveSession, LogPosition, PolicyState, SharedState } from "./shared-types.ts";
import {
  applyPolicyRecord,
  emptyPolicyState,
  endSession,
  sessionKey,
  targetMatches,
} from "./policy-record.ts";
import {
  applyApprovalRecord,
  approvalKey,
  emptySharedState,
  matchesSource,
  outcomeRetention,
  sameIdentity,
} from "./shared-state.ts";
import { matchingSession } from "./shared-wire.ts";
import { applyScopeDecision, finishScopeDecision, isProvisional, policyScopeOf } from "./scope.ts";
import { canReserveSignature, inSigningWindow } from "./sign-window.ts";
import { sameScope } from "./policy-display.ts";
import { bunkerSeconds, withinScope, type BunkerGrant } from "./bunker.ts";
import { invariant, replacesOnConnect, type LogVersion } from "./wire.ts";
import { settleOutbound } from "./outbound-outcome.ts";

export type DecisionRecord = Extract<LogDecision, { kind: "decision" }>;

export type ProvisionalRecord = DecisionRecord | SessionApproval;

export interface PendingDecision {
  originSeq: number;
  author?: string;
  record: ProvisionalRecord;
  version?: LogVersion;
}

export interface RequestState extends CurrentRequest {
  createdAt: number;
  originSeq?: number;
  version?: LogVersion;
}

export interface State {
  clients: Map<string, ClientState>;
  pending: Map<string, PendingDecision>;
  secrets: Set<string>;
  bunker?: BunkerGrant;
  requests: Map<string, RequestState>;
  shared?: SharedState;
}

function policyState(state: State): PolicyState {
  const shared = (state.shared ??= emptySharedState());
  return (shared.policy ??= emptyPolicyState());
}

const day = 24 * 60 * 60;
export function emptyState(): State {
  return { clients: new Map(), pending: new Map(), secrets: new Set(), requests: new Map() };
}

export function clientView(state: State, shared = false): Map<string, ClientRecord> {
  return new Map(
    [...state.clients].map(([key, value]) => [
      key,
      {
        connected: value.connected,
        blocked: value.blocked,
        permissions: structuredClone(
          shared ? legacyProjection(permissionsForShared(value)) : value.permissions,
        ),
      },
    ]),
  );
}

type RequestKey = Pick<RequestIdentity, "client" | "requestId">;

export const requestKey = (r: RequestKey): string => JSON.stringify([r.client, r.requestId]);

export function currentRequest(state: State, request: RequestKey): RequestState | undefined {
  return state.requests.get(requestKey(request));
}

export function narrowedSinceDecision(state: State, request: RequestState): boolean {
  const client = state.clients.get(request.original.client);
  // A request without its original position cannot prove that restrictions came first.
  return (
    request.originSeq === undefined ||
    (client !== undefined &&
      lastNarrowing(client) > decisionBasis(request.original, request.originSeq))
  );
}

export function decisionBasis(record: DecisionRecord, originSeq: number): number {
  return record.approvalSource?.pendingSeq ?? record.onceSource?.pendingSeq ?? originSeq;
}

export function provisionalId(record: ProvisionalRecord): string {
  return record.kind === "approve_session" ? record.operationId : record.jobId;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- generation, narrowing, and permission updates commit together
export function resolve(
  state: State,
  id: string,
  kind: "decision" | "approve_session",
  confirm: boolean,
  activation?: { generation: number; id: string },
  rulesId?: string,
): void {
  const pending = state.pending.get(id);
  if (pending?.record.kind !== kind) {
    invariant(activation === undefined);
    return;
  }
  const { effect, client } = pending.record;
  if (pending.record.kind === "decision" && pending.record.outbound !== undefined)
    settleOutbound(state, pending, confirm);
  const restriction = state.clients.get(client);
  const basis =
    pending.record.kind === "decision"
      ? decisionBasis(pending.record, pending.originSeq)
      : pending.originSeq;
  let mayActivate = true;
  const connects =
    effect?.kind === "connect" || effect?.kind === "reauthorize" || effect?.kind === "unblock";
  if (confirm && pending.version === 3 && connects) {
    invariant(activation !== undefined && activation.id === id);
    const original = pending.record;
    const binding = original.kind === "decision" ? original.sessionBinding : undefined;
    const signerKey = original.kind === "approve_session" ? original.signerKey : binding?.signerKey;
    const generationMatches =
      original.kind === "approve_session"
        ? original.expectedGeneration === 0 ||
          activation.generation === original.expectedGeneration + 1
        : binding?.kind === "begin" && activation.generation === binding.baseGeneration + 1;
    invariant(signerKey !== undefined && generationMatches);
    const next: ActiveSession = {
      kind: "active",
      signerKey,
      client,
      sessionGeneration: activation.generation,
      activationId: id,
    };
    const policy = policyState(state);
    const key = sessionKey(signerKey, client);
    const active = policy.active.get(key);
    const ended = policy.ended.get(key)?.get(next.sessionGeneration);
    mayActivate =
      (active === undefined || active.sessionGeneration < next.sessionGeneration) &&
      (ended === undefined || !targetMatches(next, ended.target)) &&
      (restriction === undefined ||
        (restriction.untargetedNarrowingSeq ?? lastNarrowing(restriction)) <= basis);
    if (mayActivate) {
      policy.active.set(key, next);
      if (
        restriction !== undefined &&
        restriction.targetedLogoutSeq !== undefined &&
        restriction.targetedLogoutSeq > pending.originSeq
      ) {
        const previous = pending.originSeq - 1;
        if (restriction.permissionSeq === restriction.targetedLogoutSeq)
          restriction.permissionSeq = previous;
        if (restriction.connectionSeq === restriction.targetedLogoutSeq)
          restriction.connectionSeq = previous;
        restriction.narrowingSeq = restriction.untargetedNarrowingSeq ?? 0;
        delete restriction.targetedLogoutSeq;
      }
    }
  } else {
    invariant(activation === undefined);
  }
  const applies =
    confirm &&
    mayActivate &&
    ((pending.version === 3 && connects) ||
      pending.version === undefined ||
      restriction === undefined ||
      lastNarrowing(restriction) <= basis);
  if (pending.record.kind === "decision" && state.shared?.policy !== undefined) {
    const policy = state.shared.policy;
    const binding = pending.record.sessionBinding;
    const active =
      binding === undefined ? undefined : policy.active.get(sessionKey(binding.signerKey, client));
    finishScopeDecision(
      policy,
      pending.record,
      confirm,
      applies && binding !== undefined && matchingSession(active, binding),
    );
  }
  if (applies && effect !== undefined && policyScopeOf(effect) === undefined) {
    // A version 1 connect applies even after a later restriction (above), so it must not bring its scope back.
    const replaces = pending.version === 2 && replacesOnConnect(rulesId);
    applyEffect(state, client, effect, pending.originSeq, replaces);
    if (pending.version === 3 && connects) {
      state.shared?.policy?.scopes.delete(client);
      const applied = state.clients.get(client);
      if (applied !== undefined) applied.clientMetadata = pending.record.clientMetadata ?? null;
    }
  } else if (
    confirm &&
    pending.version === 2 &&
    restriction !== undefined &&
    effect?.kind === "connect" &&
    "permissionsV2" in effect &&
    replacesOnConnect(rulesId)
  ) {
    keepCommon(restriction, effect.permissionsV2, pending.originSeq);
  }
  state.pending.delete(id);
}

/**
 * When each unsettled new connection of this app was approved, by the clock that signed the record. Left out are the ones
 * that end by themselves: a later connection or logout took their place, or a checkpoint dropped their request.
 */
export function waitingConnects(state: State, client: string): number[] {
  const since = state.clients.get(client)?.connectionSeq ?? 0;
  return [...state.pending.values()].flatMap(({ originSeq, record }) => {
    if (record.kind !== "decision" || record.client !== client) return [];
    if (record.effect?.kind !== "connect" || originSeq <= since) return [];
    const request = currentRequest(state, record);
    return request?.original.jobId === record.jobId ? [request.createdAt] : [];
  });
}

/**
 * The user approved a new connection of this app, and the log does not say yet whether it was made. This ends 48 hours
 * after the approval even when nobody can settle it: the server keeps no outcome for longer. `now` is the time of the
 * server as this device knows it (NaN: unknown, still waiting). A record dated far ahead does not wait either, so a wrong
 * clock cannot hold the app for more than twice that time.
 */
export function connecting(
  snapshot: Pick<PermissionSnapshot, "waitingConnects">,
  client: string,
  now: number,
): boolean {
  return (snapshot.waitingConnects?.(client) ?? []).some(
    (approvedAt) => !(Math.abs(now - approvedAt) >= outcomeRetention),
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- exhaustive fold of the signed log variants
export function applyRecord(
  state: State,
  record: LogRecord,
  seq: number,
  createdAt: number,
  author?: string,
  version: LogVersion = 1,
  rulesId?: string,
): void {
  // ログが期限を過ぎたら、後の端末の時計によらず使えない。
  if (state.bunker !== undefined && createdAt >= state.bunker.expiresAt) delete state.bunker;
  switch (record.kind) {
    case "issue_secret":
      issueSecret(state, record, createdAt, author);
      break;
    case "cancel_secret":
      if (state.bunker?.secret === record.secret) delete state.bunker;
      break;
    case "decision":
      applyDecision(state, record, seq, createdAt, version, author);
      break;
    case "retry": {
      const key = requestKey(record);
      const current = currentRequest(state, record);
      invariant(
        current?.currentJobId === record.previousJobId &&
          current.original.requestHash === record.requestHash &&
          !current.previousJobIds.includes(record.jobId),
      );
      state.requests.set(key, {
        ...current,
        currentJobId: record.jobId,
        previousJobIds: [...current.previousJobIds, record.previousJobId],
      });
      break;
    }
    case "confirm":
      resolve(state, record.jobId, "decision", true, activationOf(record), rulesId);
      break;
    case "cancel":
      resolve(state, record.jobId, "decision", false);
      break;
    case "approve_session":
      invariant(!state.pending.has(record.operationId));
      state.pending.set(record.operationId, {
        originSeq: seq,
        record,
        ...(version === 1 ? {} : { version }),
      });
      break;
    case "confirm_session":
      resolve(state, record.operationId, "approve_session", true, activationOf(record));
      break;
    case "cancel_session":
      resolve(state, record.operationId, "approve_session", false);
      break;
    case "restrict": {
      const { effect, client, operationId } = record;
      if (effect.kind === "logout" && effect.target !== undefined) {
        const policy = policyState(state);
        invariant(!policy.logout.has(operationId));
        policy.logout.set(operationId, { client, target: effect.target, originSeq: seq });
      }
      applyNarrowing(state, client, effect, seq);
      break;
    }
    case "approval_pending":
    case "approval_choice":
    case "approval_once":
    case "job_history": {
      invariant(author !== undefined);
      const position: LogPosition = { originSeq: seq, author, createdAt };
      applyApprovalRecord((state.shared ??= emptySharedState()), record, position);
      break;
    }
    case "logout_settled":
    case "security_event":
    case "security_gap":
    case "security_cursor":
      invariant(author !== undefined);
      applyPolicyRecord(policyState(state), record, { originSeq: seq, author, createdAt });
      break;
  }
}

function issueSecret(
  state: State,
  { secret, permissionsV2, expiresAt }: Extract<LogRecord, { kind: "issue_secret" }>,
  createdAt: number,
  author: string | undefined,
): void {
  invariant(!state.secrets.has(secret) && state.bunker?.secret !== secret);
  if (permissionsV2 === undefined || expiresAt === undefined) {
    state.secrets.add(secret);
    return;
  }
  invariant(author !== undefined && expiresAt <= createdAt + bunkerSeconds);
  state.secrets.clear();
  state.bunker = { secret, permissions: permissionsV2, expiresAt, author };
}

/** 一回だけ使える。範囲のある secret は、選んだ範囲の中の接続だけに使える（どの端末もここで確かめる）。 */
function consumeSecret(state: State, secret: string, effect: DecisionRecord["effect"]): void {
  const { bunker } = state;
  if (bunker?.secret !== secret) {
    invariant(state.secrets.delete(secret));
    return;
  }
  invariant(
    effect?.kind === "connect" &&
      "permissionsV2" in effect &&
      withinScope(effect.permissionsV2, bunker.permissions),
  );
  delete state.bunker;
}

function activationOf(record: { sessionGeneration?: number; activationId?: string }) {
  return record.sessionGeneration === undefined || record.activationId === undefined
    ? undefined
    : { generation: record.sessionGeneration, id: record.activationId };
}

function applyNarrowing(state: State, client: string, effect: Narrowing, seq: number): void {
  const target = effect.kind === "logout" ? effect.target : undefined;
  if (target !== undefined) {
    const policy = policyState(state);
    if (
      !endSession(policy, client, target, seq) ||
      [...policy.active.values()].some(
        (active) => active.client === client && active.signerKey !== target.signerKey,
      )
    )
      return;
  }
  if (effect.kind === "block") {
    const policy = state.shared?.policy;
    if (policy !== undefined)
      for (const [key, active] of policy.active) {
        if (active.client === client) policy.active.delete(key);
      }
  }
  const scopes = state.shared?.policy?.scopes;
  if (effect.kind === "block" || effect.kind === "logout" || effect.kind === "revoke")
    scopes?.delete(client);
  const scope = policyScopeOf(effect);
  if (scope !== undefined) scopes?.get(client)?.delete(scope);
  applyEffect(state, client, effect, seq);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- all decision invariants precede the effects in one fold
function applyDecision(
  state: State,
  record: DecisionRecord,
  seq: number,
  createdAt: number,
  version: LogVersion,
  author?: string,
): void {
  const key = requestKey(record);
  invariant(!state.requests.has(key));
  if (record.approvalSource !== undefined) {
    const approval = approvalKey(record.approvalSource);
    const pending = state.shared?.pendingApprovals.get(approval);
    const choice = state.shared?.choices.get(approval);
    invariant(
      pending !== undefined &&
        choice !== undefined &&
        sameIdentity(record, pending.record) &&
        matchesSource(record.approvalSource, pending, choice) &&
        (choice.record.action !== "deny" || record.decision.kind === "deny"),
    );
    if (version === 3) {
      if (record.effect?.kind === "grant" && "scope" in record.effect)
        invariant(
          choice.record.action === "always" && sameScope(choice.record.scope, record.effect.scope),
        );
      if (record.appDataBinding !== undefined) {
        const { signingEventId, signDetail } = pending.record.display;
        invariant(
          choice.record.action !== "deny" &&
            signingEventId === record.appDataBinding.eventId &&
            signDetail?.type === "appData" &&
            signDetail.conflict !== true &&
            signDetail.d === record.appDataBinding.d,
        );
      }
    }
  }
  if (record.onceSource !== undefined) {
    const source = record.onceSource;
    const approval = approvalKey(source);
    const permit = state.shared?.once.get(approval)?.record;
    const pending = state.shared?.pendingApprovals.get(approval);
    const choice = state.shared?.choices.get(approval);
    invariant(
      permit !== undefined &&
        pending !== undefined &&
        choice !== undefined &&
        pending.record.requestId !== record.requestId &&
        permit.client === record.client &&
        permit.expiresAt === source.expiresAt &&
        createdAt < source.expiresAt &&
        matchesSource(source, pending, choice) &&
        matchingSession(permit.authorizedSession, source.authorizedSession) &&
        record.effect === undefined &&
        record.consumeSecret === undefined,
    );
  }
  state.requests.set(key, {
    original: record,
    currentJobId: record.jobId,
    previousJobIds: [],
    ...(record.consumeSecret !== undefined && version >= 2 ? { consumedSecret: true } : {}),
    createdAt,
    originSeq: seq,
    ...(version === 1 ? {} : { version }),
  });
  if (record.consumeSecret !== undefined) consumeSecret(state, record.consumeSecret, record.effect);
  const effect = record.effect;
  if (record.autoSign !== undefined) {
    const policy = policyState(state);
    invariant(
      record.autoSign.reservedAt === createdAt &&
        !policy.autoSign.has(record.jobId) &&
        canReserveSignature(
          policy.autoSign.values(),
          record.client,
          record.autoSign.kind,
          createdAt,
          policy.autoSignHighWater,
        ),
    );
    policy.autoSignHighWater = createdAt;
    for (const [id, entry] of policy.autoSign) {
      if (!inSigningWindow(entry, createdAt)) policy.autoSign.delete(id);
    }
    policy.autoSign.set(record.jobId, {
      client: record.client,
      eventKind: record.autoSign.kind,
      reservedAt: record.autoSign.reservedAt,
    });
  }
  if (record.appDataBinding !== undefined || policyScopeOf(effect) !== undefined)
    applyScopeDecision(policyState(state), state.pending.values(), record);
  if (isProvisional(record)) {
    invariant(!state.pending.has(record.jobId));
    if (record.outbound !== undefined) {
      invariant(author !== undefined);
      state.shared ??= emptySharedState();
    }
    state.pending.set(record.jobId, {
      originSeq: seq,
      record,
      ...(record.outbound === undefined || author === undefined ? {} : { author }),
      ...(version === 1 ? {} : { version }),
    });
  } else if (effect !== undefined && effect.kind !== "connect" && effect.kind !== "grant") {
    applyNarrowing(state, record.client, effect, seq);
  }
}

export function carriedRequests(state: State, now: number): RequestState[] {
  const carried: RequestState[] = [];
  for (const request of state.requests.values()) {
    const {
      original,
      currentJobId,
      previousJobIds,
      createdAt,
      originSeq,
      version,
      consumedSecret,
    } = request;
    if (createdAt < now - day) continue;
    carried.push({
      original: withoutSecret(original),
      currentJobId,
      previousJobIds,
      createdAt,
      ...(originSeq === undefined ? {} : { originSeq }),
      ...(version === undefined ? {} : { version }),
      ...(consumedSecret === undefined ? {} : { consumedSecret }),
    });
  }
  return carried;
}

export function carriedIndex(
  keys: EpochKeys,
  requests: Iterable<RequestState>,
): Map<string, CurrentRequest> {
  const index = new Map<string, CurrentRequest>();
  for (const request of requests) {
    const { client, requestId } = request.original;
    for (const tag of [
      keys.requestTag(client, requestId),
      ...request.previousJobIds.map((job) => keys.retryTag(job)),
    ]) {
      invariant(!index.has(tag));
      index.set(tag, request);
    }
  }
  return index;
}

export function withoutSecret(record: DecisionRecord): DecisionRecord {
  const copy = { ...record };
  delete copy.consumeSecret;
  return copy;
}

export { carriedApprovalIndex, recordTags } from "./record-tags.ts";

export {
  lastNarrowing,
  legacyProjection,
  permissionsForShared,
  type ClientState,
} from "./permission-state.ts";
