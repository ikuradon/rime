import type { SyncHead } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import type { ClientRecord, Permissions } from "../policy/index.ts";
import type {
  CurrentRequest,
  LogDecision,
  LogRecord,
  Narrowing,
  RequestIdentity,
  Widening,
} from "./types.ts";
import type { EpochKeys, OpenedCheckpoint } from "./wasm.ts";
import { decode, encode, hex, invariant, isDecision, isPermissions, u64 } from "./wire.ts";

type DecisionRecord = Extract<LogDecision, { kind: "decision" }>;

interface ClientState {
  connected: boolean;
  connectionSeq: number;
  blocked: boolean;
  permissions: Permissions;
  permissionSeq: number;
}

export interface PendingDecision {
  originSeq: number;
  record: DecisionRecord;
}

interface RequestState extends CurrentRequest {
  createdAt: number;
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

const requestKey = (r: RequestIdentity): string => JSON.stringify([r.client, r.requestId]);

function clientOf(state: State, key: string): ClientState {
  let entry = state.clients.get(key);
  if (!entry) {
    entry = {
      connected: false,
      connectionSeq: 0,
      blocked: false,
      permissions: emptyPermissions,
      permissionSeq: 0,
    };
    state.clients.set(key, entry);
  }
  return entry;
}

function applyEffect(state: State, key: string, effect: Narrowing | Widening, seq: number): void {
  const client = clientOf(state, key);
  if (effect.kind === "block") client.blocked = true;
  if ((effect.kind === "logout" || effect.kind === "connect") && seq > client.connectionSeq) {
    client.connectionSeq = seq;
    client.connected = effect.kind === "connect";
  }
  if (seq > client.permissionSeq) {
    client.permissionSeq = seq;
    client.permissions = "permissions" in effect ? effect.permissions : emptyPermissions;
  }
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
      const current = state.requests.get(key);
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
    case "cancel": {
      const pending = state.pending.get(record.jobId);
      if (pending !== undefined) {
        const { effect, client } = pending.record;
        if (record.kind === "confirm" && effect !== undefined)
          applyEffect(state, client, effect, pending.originSeq);
        state.pending.delete(record.jobId);
      }
      break;
    }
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
    .map(({ currentJobId, previousJobIds, createdAt, original }) => ({
      currentJobId,
      previousJobIds,
      createdAt,
      original: withoutSecret(original),
    }));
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

export function checkpointState(state: State, requests: RequestState[]): Uint8Array {
  return encode({ version: 1, clients: [...state.clients], secrets: [...state.secrets], requests });
}

export function readCheckpoint(opened: OpenedCheckpoint, base: SyncHead): State {
  const raw = decode(opened.state);
  const state = emptyState();
  invariant(
    isRecord(raw) &&
      raw["version"] === 1 &&
      Array.isArray(raw["clients"]) &&
      Array.isArray(raw["requests"]) &&
      Array.isArray(raw["secrets"]),
  );
  for (const pair of raw["clients"] as unknown[]) {
    invariant(Array.isArray(pair) && pair.length === 2);
    const key: unknown = pair[0];
    const client: unknown = pair[1];
    invariant(hex(key) && isClient(client, base.seq) && !state.clients.has(key));
    state.clients.set(key, client);
  }
  for (const secret of raw["secrets"] as unknown[]) {
    invariant(hex(secret) && !state.secrets.has(secret));
    state.secrets.add(secret);
  }
  for (const request of raw["requests"] as unknown[]) {
    invariant(isRequestState(request));
    const key = requestKey(request.original);
    invariant(!state.requests.has(key));
    state.requests.set(key, request);
  }
  readProvisional(state, opened, base.seq);
  return state;
}

function readProvisional(state: State, opened: OpenedCheckpoint, baseSeq: number): void {
  const positions = new Set<number>();
  for (let i = 0; i < opened.provisionalCount; i += 1) {
    const piece = opened.provisionalAt(i);
    invariant(piece !== undefined);
    try {
      const originSeq = Number(piece.originSeq);
      const record = decode(piece.content);
      invariant(
        u64(originSeq) && originSeq > 0 && originSeq <= baseSeq && !positions.has(originSeq),
      );
      invariant(
        isDecision(record) &&
          record.kind === "decision" &&
          record.jobId === piece.jobId &&
          (record.effect?.kind === "connect" || record.effect?.kind === "grant") &&
          !state.pending.has(piece.jobId),
      );
      positions.add(originSeq);
      state.pending.set(piece.jobId, { originSeq, record });
    } finally {
      piece.free();
    }
  }
}

function isClient(value: unknown, base: number): value is ClientState {
  return (
    isRecord(value) &&
    typeof value["connected"] === "boolean" &&
    typeof value["blocked"] === "boolean" &&
    isPermissions(value["permissions"]) &&
    u64(value["connectionSeq"]) &&
    value["connectionSeq"] <= base &&
    u64(value["permissionSeq"]) &&
    value["permissionSeq"] <= base
  );
}

function isRequestState(value: unknown): value is RequestState {
  if (!isRecord(value)) return false;
  const { original, currentJobId, previousJobIds, createdAt } = value;
  return (
    isDecision(original) &&
    original.kind === "decision" &&
    hex(currentJobId) &&
    u64(createdAt) &&
    Array.isArray(previousJobIds) &&
    previousJobIds.every((id: unknown) => hex(id)) &&
    new Set(previousJobIds).size === previousJobIds.length &&
    !previousJobIds.includes(currentJobId) &&
    (previousJobIds[0] ?? currentJobId) === original.jobId
  );
}
