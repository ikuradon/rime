import type { ClientRecord, Permissions } from "../policy/index.ts";
import type {
  CurrentRequest,
  LogDecision,
  LogRecord,
  Narrowing,
  RequestIdentity,
  SessionApproval,
  Widening,
} from "./types.ts";
import type { EpochKeys } from "./wasm.ts";
import { invariant } from "./wire.ts";

export type DecisionRecord = Extract<LogDecision, { kind: "decision" }>;

export interface ClientState {
  connected: boolean;
  connectionSeq: number;
  blocked: boolean;
  blockSeq: number;
  permissions: Permissions;
  permissionSeq: number;
  narrowingSeq?: number;
}

export type ProvisionalRecord = DecisionRecord | SessionApproval;

export interface PendingDecision {
  originSeq: number;
  record: ProvisionalRecord;
}

export interface RequestState extends CurrentRequest {
  createdAt: number;
  originSeq?: number;
}

export interface State {
  clients: Map<string, ClientState>;
  pending: Map<string, PendingDecision>;
  secrets: Set<string>;
  requests: Map<string, RequestState>;
}

const emptyPermissions: Permissions = { methods: [], kinds: [] };
const day = 24 * 60 * 60;
export function emptyState(): State {
  return { clients: new Map(), pending: new Map(), secrets: new Set(), requests: new Map() };
}

export function clientView(state: State): Map<string, ClientRecord> {
  return new Map(
    [...state.clients].map(([key, value]) => [
      key,
      {
        connected: value.connected,
        blocked: value.blocked,
        permissions: structuredClone(value.permissions),
      },
    ]),
  );
}

type RequestKey = Pick<RequestIdentity, "client" | "requestId">;

export const requestKey = (r: RequestKey): string => JSON.stringify([r.client, r.requestId]);

export function currentRequest(state: State, request: RequestKey): RequestState | undefined {
  return state.requests.get(requestKey(request));
}

export function lastNarrowing(client: ClientState): number {
  // Older checkpoints did not distinguish narrowing from other policy changes.
  return (
    client.narrowingSeq ??
    Math.max(client.connectionSeq, client.permissionSeq, client.blockSeq ?? 0)
  );
}

export function narrowedSinceDecision(state: State, request: RequestState): boolean {
  const client = state.clients.get(request.original.client);
  // A request without its original position cannot prove that restrictions came first.
  return (
    request.originSeq === undefined ||
    (client !== undefined && lastNarrowing(client) > request.originSeq)
  );
}

function clientOf(state: State, key: string): ClientState {
  let entry = state.clients.get(key);
  if (!entry) {
    entry = {
      connected: false,
      connectionSeq: 0,
      blocked: false,
      blockSeq: 0,
      permissions: emptyPermissions,
      permissionSeq: 0,
      narrowingSeq: 0,
    };
    state.clients.set(key, entry);
  }
  return entry;
}

function applyEffect(
  state: State,
  key: string,
  effect: Narrowing | Widening | SessionApproval["effect"],
  seq: number,
): void {
  const client = clientOf(state, key);
  client.narrowingSeq = lastNarrowing(client);
  if (effect.kind === "block" || effect.kind === "logout" || effect.kind === "revoke") {
    client.narrowingSeq = Math.max(client.narrowingSeq, seq);
  }
  const connect =
    effect.kind === "connect" || effect.kind === "reauthorize" || effect.kind === "unblock";
  if ((effect.kind === "block" || effect.kind === "unblock") && seq > (client.blockSeq ?? 0)) {
    client.blocked = effect.kind === "block";
    client.blockSeq = seq;
  }
  if (
    (connect || effect.kind === "logout" || effect.kind === "block") &&
    seq > client.connectionSeq
  ) {
    client.connectionSeq = seq;
    client.connected = connect;
  }
  if (seq > client.permissionSeq) {
    client.permissionSeq = seq;
    client.permissions = "permissions" in effect ? effect.permissions : emptyPermissions;
  }
}

export function provisionalId(record: ProvisionalRecord): string {
  return record.kind === "approve_session" ? record.operationId : record.jobId;
}

function resolve(
  state: State,
  id: string,
  kind: "decision" | "approve_session",
  confirm: boolean,
): void {
  const pending = state.pending.get(id);
  if (pending?.record.kind !== kind) return;
  const { effect, client } = pending.record;
  if (confirm && effect !== undefined) applyEffect(state, client, effect, pending.originSeq);
  state.pending.delete(id);
}

export function applyRecord(state: State, record: LogRecord, seq: number, createdAt: number): void {
  switch (record.kind) {
    case "issue_secret":
      invariant(!state.secrets.has(record.secret));
      state.secrets.add(record.secret);
      break;
    case "decision":
      applyDecision(state, record, seq, createdAt);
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
    case "cancel":
      resolve(state, record.jobId, "decision", record.kind === "confirm");
      break;
    case "approve_session":
      invariant(!state.pending.has(record.operationId));
      state.pending.set(record.operationId, { originSeq: seq, record });
      break;
    case "confirm_session":
    case "cancel_session":
      resolve(state, record.operationId, "approve_session", record.kind === "confirm_session");
      break;
    case "restrict":
      applyEffect(state, record.client, record.effect, seq);
      break;
  }
}

function applyDecision(state: State, record: DecisionRecord, seq: number, createdAt: number): void {
  const key = requestKey(record);
  invariant(!state.requests.has(key));
  state.requests.set(key, {
    original: record,
    currentJobId: record.jobId,
    previousJobIds: [],
    createdAt,
    originSeq: seq,
  });
  if (record.consumeSecret !== undefined) invariant(state.secrets.delete(record.consumeSecret));
  const effect = record.effect;
  if (effect?.kind === "connect" || effect?.kind === "grant") {
    invariant(!state.pending.has(record.jobId));
    state.pending.set(record.jobId, { originSeq: seq, record });
  } else if (effect !== undefined) {
    applyEffect(state, record.client, effect, seq);
  }
}

export function recordTags(keys: EpochKeys, record: LogRecord): string[] {
  switch (record.kind) {
    case "decision": {
      const tags = [keys.requestTag(record.client, record.requestId)];
      if (record.consumeSecret !== undefined)
        tags.push(keys.secretTag(encodeSecret(record.consumeSecret)));
      return tags;
    }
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
      return [keys.uniqueTag("restrict", [encodeSecret(record.operationId)])];
    case "issue_secret":
      return [keys.uniqueTag("issue", [encodeSecret(record.secret)])];
    default:
      throw new Error("unknown log record");
  }
}

function encodeSecret(value: string): Uint8Array {
  // The secret in a bunker URI is the hex string itself.
  return new TextEncoder().encode(value);
}

export function carriedRequests(state: State, now: number): RequestState[] {
  return [...state.requests.values()]
    .filter((request) => request.createdAt >= now - day)
    .map(({ original, currentJobId, previousJobIds, createdAt, originSeq }) => {
      const carried: RequestState = {
        original: withoutSecret(original),
        currentJobId,
        previousJobIds,
        createdAt,
      };
      if (originSeq !== undefined) carried.originSeq = originSeq;
      return carried;
    });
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
