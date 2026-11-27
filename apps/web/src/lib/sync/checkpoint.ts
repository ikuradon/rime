import type { SyncHead } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import type { OpenedCheckpoint } from "./wasm.ts";
import {
  emptyState,
  lastNarrowing,
  provisionalId,
  requestKey,
  type ClientState,
  type RequestState,
  type State,
} from "./state.ts";
import {
  decode,
  encode,
  hex,
  invariant,
  isDecision,
  isPermissions,
  readLogRecord,
  u64,
  updateRequired,
} from "./wire.ts";

export function checkpointState(state: State, requests: RequestState[]): Uint8Array {
  return encode({
    version: 2,
    clients: [...state.clients].map(([key, client]) => [
      key,
      {
        ...client,
        blockSeq: client.blockSeq ?? (client.blocked ? client.permissionSeq : 0),
        narrowingSeq: lastNarrowing(client),
      },
    ]),
    secrets: [...state.secrets],
    requests,
  });
}

export function readCheckpoint(
  opened: Pick<OpenedCheckpoint, "state" | "provisionalCount" | "provisionalAt">,
  base: SyncHead,
): State {
  const raw = decode(opened.state);
  invariant(isRecord(raw) && u64(raw["version"]));
  const version = raw["version"];
  if (version !== 1 && version !== 2) throw updateRequired;
  const state = emptyState();
  invariant(
    Array.isArray(raw["clients"]) &&
      Array.isArray(raw["requests"]) &&
      Array.isArray(raw["secrets"]),
  );
  for (const pair of raw["clients"] as unknown[]) {
    invariant(Array.isArray(pair) && pair.length === 2);
    const key: unknown = pair[0];
    const client = readClient(pair[1], base.seq, version);
    invariant(hex(key) && !state.clients.has(key));
    state.clients.set(key, client);
  }
  for (const secret of raw["secrets"] as unknown[]) {
    invariant(hex(secret) && !state.secrets.has(secret));
    state.secrets.add(secret);
  }
  for (const request of raw["requests"] as unknown[]) {
    invariant(isRequestState(request, base.seq));
    const key = requestKey(request.original);
    invariant(!state.requests.has(key));
    state.requests.set(key, request);
  }
  readProvisional(state, opened, base.seq);
  return state;
}

function readProvisional(
  state: State,
  opened: Pick<OpenedCheckpoint, "provisionalCount" | "provisionalAt">,
  baseSeq: number,
): void {
  const positions = new Set<number>();
  for (let i = 0; i < opened.provisionalCount; i += 1) {
    const piece = opened.provisionalAt(i);
    invariant(piece !== undefined);
    try {
      const originSeq = Number(piece.originSeq);
      const record = readLogRecord(piece.content);
      invariant(
        u64(originSeq) && originSeq > 0 && originSeq <= baseSeq && !positions.has(originSeq),
      );
      invariant(
        (record.kind === "approve_session" ||
          (record.kind === "decision" &&
            (record.effect?.kind === "connect" || record.effect?.kind === "grant"))) &&
          provisionalId(record) === piece.jobId &&
          !state.pending.has(piece.jobId),
      );
      positions.add(originSeq);
      state.pending.set(piece.jobId, { originSeq, record });
    } finally {
      piece.free();
    }
  }
}

function readClient(value: unknown, base: number, version: number): ClientState {
  invariant(
    isRecord(value) &&
      typeof value["connected"] === "boolean" &&
      typeof value["blocked"] === "boolean" &&
      isPermissions(value["permissions"]) &&
      u64(value["connectionSeq"]) &&
      value["connectionSeq"] <= base &&
      u64(value["permissionSeq"]) &&
      value["permissionSeq"] <= base,
  );
  const blockSeq = version === 1 ? (value["blocked"] ? base : 0) : value["blockSeq"];
  invariant(u64(blockSeq) && blockSeq <= base);
  const narrowingSeq = value["narrowingSeq"];
  invariant(narrowingSeq === undefined || (u64(narrowingSeq) && narrowingSeq <= base));
  return {
    connected: value["connected"],
    blocked: value["blocked"],
    permissions: value["permissions"],
    connectionSeq: value["connectionSeq"],
    permissionSeq: value["permissionSeq"],
    blockSeq,
    ...(narrowingSeq === undefined ? {} : { narrowingSeq }),
  };
}

function isRequestState(value: unknown, base: number): value is RequestState {
  if (!isRecord(value)) return false;
  const { original, currentJobId, previousJobIds, createdAt, originSeq } = value;
  return (
    isDecision(original) &&
    original.kind === "decision" &&
    hex(currentJobId) &&
    u64(createdAt) &&
    (originSeq === undefined || (u64(originSeq) && originSeq > 0 && originSeq <= base)) &&
    Array.isArray(previousJobIds) &&
    previousJobIds.every((id: unknown) => hex(id)) &&
    new Set(previousJobIds).size === previousJobIds.length &&
    !previousJobIds.includes(currentJobId) &&
    (previousJobIds[0] ?? currentJobId) === original.jobId
  );
}
