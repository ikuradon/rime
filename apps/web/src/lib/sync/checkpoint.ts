import type { SyncHead } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import type { OpenedCheckpoint } from "./wasm.ts";
import type { LocalLog } from "./store.ts";
import {
  emptyState,
  lastNarrowing,
  legacyProjection,
  permissionsForShared,
  provisionalId,
  requestKey,
  type ClientState,
  type RequestState,
  type State,
} from "./state.ts";
import { readSharedCheckpoint, writeSharedCheckpoint } from "./shared-checkpoint.ts";
import { readBunker } from "./bunker.ts";
import { isClientMetadata, isPermissionsV2 } from "./shared-wire.ts";
import { assertScopeReservations, isProvisional } from "./scope.ts";
import {
  decode,
  encode,
  hex,
  invariant,
  isDecision,
  isPermissions,
  readVersionedLogRecord,
  supportedVersion,
  u64,
  updateRequired,
} from "./wire.ts";

export function checkpointVersionForProtocol(protocol: 1 | 2): 2 | 3 {
  return protocol === 2 ? 3 : 2;
}

/** Reading ahead allows inspection, but publishing must preserve every record. */
export function writableCheckpointVersion(
  protocol: 1 | 2,
  { state, plaintextVersion = 1 }: Pick<LocalLog, "state" | "plaintextVersion">,
): 2 | 3 {
  invariant(state !== undefined);
  if (
    plaintextVersion > protocol ||
    (protocol === 1 && state.shared !== undefined) ||
    state.shared?.policy !== undefined
  )
    throw updateRequired;
  for (const records of [state.pending, state.requests]) {
    for (const { version = 1 } of records.values()) {
      if (version > protocol) throw updateRequired;
    }
  }
  return checkpointVersionForProtocol(protocol);
}

export function checkpointState(
  state: State,
  requests: RequestState[],
  version: 2 | 3 | 4 = 2,
): Uint8Array {
  invariant(version >= 3 || (state.shared === undefined && state.bunker === undefined));
  const outboundAuthors = [...state.pending.values()]
    .flatMap(({ record, author }) => {
      if (record.kind !== "decision" || record.outbound === undefined) return [];
      invariant(version >= 3 && hex(author));
      return [[record.jobId, author] as const];
    })
    .toSorted(([left], [right]) => left.localeCompare(right));
  const unreconciled = [...(state.shared?.unreconciled ?? [])].toSorted();
  return encode({
    version,
    clients: [...state.clients].map(([key, client]) => [
      key,
      {
        ...client,
        blockSeq: client.blockSeq ?? (client.blocked ? client.permissionSeq : 0),
        narrowingSeq: lastNarrowing(client),
        ...(version >= 3
          ? {
              permissionsV2: permissionsForShared(client),
              permissions: legacyProjection(permissionsForShared(client)),
            }
          : {}),
      },
    ]),
    secrets: [...state.secrets],
    ...(state.bunker === undefined ? {} : { bunker: state.bunker }),
    requests,
    ...(outboundAuthors.length === 0 ? {} : { outboundAuthors }),
    ...(unreconciled.length === 0 ? {} : { unreconciled }),
    ...(version >= 3 ? { shared: writeSharedCheckpoint(state.shared, version === 4 ? 3 : 2) } : {}),
  });
}

export function readCheckpoint(
  opened: Pick<OpenedCheckpoint, "state" | "provisionalCount" | "provisionalAt">,
  base: SyncHead,
  signerKey?: string,
  maximumVersion = 4,
): State {
  const raw = decode(opened.state);
  invariant(isRecord(raw) && u64(raw["version"]));
  const version = raw["version"];
  if (version > maximumVersion) throw updateRequired;
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4) throw updateRequired;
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
  if (raw["bunker"] !== undefined) state.bunker = readBunker(raw["bunker"], version);
  for (const request of raw["requests"] as unknown[]) {
    invariant(isRequestState(request, base.seq, version));
    const key = requestKey(request.original);
    invariant(!state.requests.has(key));
    state.requests.set(key, request);
  }
  if (version >= 3)
    state.shared = readSharedCheckpoint(raw["shared"], base.seq, version === 3 ? 2 : 3);
  else invariant(raw["shared"] === undefined);
  verifyPolicySigner(state, signerKey);
  const outboundAuthors = readOutboundAuthors(raw["outboundAuthors"], version);
  readProvisional(state, opened, base.seq, version, outboundAuthors, signerKey);
  invariant(outboundAuthors.size === 0);
  readUnreconciled(state, raw["unreconciled"]);
  assertScopeReservations(state.shared?.policy, state.pending);
  return state;
}

export function verifyPolicySigner(state: State, signerKey: string | undefined): void {
  const policy = state.shared?.policy;
  if (signerKey === undefined || policy === undefined) return;
  for (const row of policy.active.values()) invariant(row.signerKey === signerKey);
  for (const rows of policy.ended.values()) {
    for (const row of rows.values()) invariant(row.target.signerKey === signerKey);
  }
  for (const row of policy.logout.values()) invariant(row.target.signerKey === signerKey);
}

function readUnreconciled(state: State, value: unknown): void {
  if (value === undefined) return;
  invariant(
    state.shared !== undefined && Array.isArray(value) && value.every((id: unknown) => hex(id)),
  );
  state.shared.unreconciled = new Set(value);
  invariant(state.shared.unreconciled.size === value.length);
}

function readProvisional(
  state: State,
  opened: Pick<OpenedCheckpoint, "provisionalCount" | "provisionalAt">,
  baseSeq: number,
  checkpointVersion: number,
  outboundAuthors: Map<string, string>,
  signerKey?: string,
): void {
  const positions = new Set<number>();
  for (let i = 0; i < opened.provisionalCount; i += 1) {
    const piece = opened.provisionalAt(i);
    invariant(piece !== undefined);
    try {
      const originSeq = Number(piece.originSeq);
      const { record, version } = readVersionedLogRecord(piece.content, signerKey);
      if (version > Math.max(1, checkpointVersion - 1)) throw updateRequired;
      invariant(
        u64(originSeq) && originSeq > 0 && originSeq <= baseSeq && !positions.has(originSeq),
      );
      invariant(
        (record.kind === "approve_session" ||
          (record.kind === "decision" && isProvisional(record))) &&
          provisionalId(record) === piece.jobId &&
          !state.pending.has(piece.jobId),
      );
      positions.add(originSeq);
      const author = outboundAuthors.get(piece.jobId);
      invariant(
        (record.kind === "decision" && record.outbound !== undefined) === (author !== undefined),
      );
      outboundAuthors.delete(piece.jobId);
      state.pending.set(piece.jobId, {
        originSeq,
        record,
        ...(author === undefined ? {} : { author }),
        ...(version === 1 ? {} : { version }),
      });
    } finally {
      piece.free();
    }
  }
}

function readOutboundAuthors(value: unknown, version: number): Map<string, string> {
  const authors = new Map<string, string>();
  if (value === undefined) return authors;
  invariant(version >= 3 && Array.isArray(value));
  for (const entry of value as unknown[]) {
    invariant(Array.isArray(entry) && entry.length === 2);
    const id: unknown = entry[0];
    const author: unknown = entry[1];
    invariant(hex(id) && hex(author) && !authors.has(id));
    authors.set(id, author);
  }
  return authors;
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
  const permissionsV2 = value["permissionsV2"];
  const targetedLogoutSeq = value["targetedLogoutSeq"];
  const untargetedNarrowingSeq = value["untargetedNarrowingSeq"];
  const clientMetadata = value["clientMetadata"];
  invariant(narrowingSeq === undefined || (u64(narrowingSeq) && narrowingSeq <= base));
  invariant(permissionsV2 === undefined || (version >= 3 && isPermissionsV2(permissionsV2)));
  invariant(clientMetadata === undefined || (version === 4 && isClientMetadata(clientMetadata)));
  invariant(
    targetedLogoutSeq === undefined ||
      (version === 4 && u64(targetedLogoutSeq) && targetedLogoutSeq <= base),
  );
  invariant(
    untargetedNarrowingSeq === undefined ||
      (version === 4 && u64(untargetedNarrowingSeq) && untargetedNarrowingSeq <= base),
  );
  return {
    connected: value["connected"],
    blocked: value["blocked"],
    permissions: value["permissions"],
    connectionSeq: value["connectionSeq"],
    permissionSeq: value["permissionSeq"],
    blockSeq,
    ...(narrowingSeq === undefined ? {} : { narrowingSeq }),
    ...(permissionsV2 === undefined ? {} : { permissionsV2 }),
    ...(targetedLogoutSeq === undefined ? {} : { targetedLogoutSeq }),
    ...(untargetedNarrowingSeq === undefined ? {} : { untargetedNarrowingSeq }),
    ...(clientMetadata === undefined ? {} : { clientMetadata }),
  };
}

function isRequestState(
  value: unknown,
  base: number,
  checkpointVersion: number,
): value is RequestState {
  if (!isRecord(value)) return false;
  const {
    original,
    currentJobId,
    previousJobIds,
    createdAt,
    originSeq,
    version = 1,
    consumedSecret,
  } = value;
  return (
    u64(version) &&
    supportedVersion(version) &&
    version <= Math.max(1, checkpointVersion - 1) &&
    isDecision(original, version) &&
    original.kind === "decision" &&
    (consumedSecret === undefined ||
      (version >= 2 && consumedSecret === true && original.effect?.kind === "connect")) &&
    hex(currentJobId) &&
    u64(createdAt) &&
    (originSeq === undefined || (u64(originSeq) && originSeq > 0 && originSeq <= base)) &&
    (version === 1 ||
      (u64(originSeq) &&
        (original.approvalSource?.choiceSeq ?? original.onceSource?.choiceSeq ?? 0) < originSeq)) &&
    Array.isArray(previousJobIds) &&
    previousJobIds.every((id: unknown) => hex(id)) &&
    new Set(previousJobIds).size === previousJobIds.length &&
    !previousJobIds.includes(currentJobId) &&
    (previousJobIds[0] ?? currentJobId) === original.jobId
  );
}
