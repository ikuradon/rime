// oxlint-disable import/max-dependencies -- rotation coordinates the verified log and checkpoint upload
import {
  MAX_EPOCH_WRAPS_PER_REQUEST,
  currentSyncRules,
  type DeviceList,
  type EpochStaged,
  type EpochWraps,
  type SyncHead,
} from "@rime/api-types";
import { devices } from "../account/devices.ts";
import { ApiFailure } from "../api/error.ts";
import { Jobs } from "../signer/jobs.ts";
import {
  checkpointBudget,
  checkpointFixedBytes,
  checkpointMemberBytes,
  fitCheckpoint,
  provisionalFixedBytes,
} from "./checkpoint-capacity.ts";
import { writableCheckpointVersion } from "./checkpoint.ts";
import { RequestError } from "./failure.ts";
import { sameHead, type Reader } from "./read.ts";
import { reconcileForCheckpoint } from "./reconcile.ts";
import {
  carriedApprovalIndex,
  carriedIndex,
  carriedRequests,
  provisionalId,
  withoutSecret,
} from "./state.ts";
import type { Candidate, CandidateLog, LocalLog, LogStore } from "./store.ts";
import type { RotateResult } from "./types.ts";
import { encodeLogRecord, invariant, u64 } from "./wire.ts";

// oxlint-disable-next-line eslint/max-lines-per-function -- keeps candidate replacement and conflict handling together
export async function rotate(
  reader: Reader,
  store: LogStore,
  row: LocalLog,
  version: number,
  grant?: Uint8Array,
): Promise<RotateResult> {
  invariant(u64(version) && row.epoch >= 0 && row.state !== undefined);
  const checkpointVersion = writableCheckpointVersion(reader.api.protocol, row);
  const rules = currentSyncRules();
  const rulesId = reader.api.protocol === rules.api_protocol ? rules.rules_id : undefined;
  const previous = await store.readCandidate();
  const saved = previous?.candidate;
  if (
    version === row.memberVersion &&
    saved !== undefined &&
    saved.publish.candidate === row.checkpoint?.candidate
  )
    return { result: "published", head: row.checkpoint.head };
  if (row.memberVersion !== undefined && version <= row.memberVersion)
    return { result: "conflict", reason: "already_current" };
  let candidate = saved;
  let log: CandidateLog | undefined = previous;
  if (
    candidate === undefined ||
    (candidate.checkpointVersion ?? 2) !== checkpointVersion ||
    candidate.publish.checkpoint.rules_id !== rulesId ||
    !sameHead(candidate.publish.base, row.head) ||
    candidate.publish.member_version !== version
  ) {
    const invalidated =
      saved === undefined || saved.publish.candidate === row.checkpoint?.candidate
        ? previous?.invalidated
        : { candidate: saved.publish.candidate, reason: "conflict" as const };
    candidate = await buildCandidate(reader, row, version, checkpointVersion, rulesId, grant);
    log = { candidate, ...(invalidated === undefined ? {} : { invalidated }) };
    if (!(await store.saveCandidate(previous, log)))
      return { result: "conflict", reason: "local_candidate_changed" };
  }
  try {
    const head = await upload(reader, candidate);
    return { result: "published", head };
  } catch (error) {
    if (!(error instanceof ApiFailure) || error.code !== "conflict") throw error;
    await store.saveCandidate(log, {
      invalidated: { candidate: candidate.publish.candidate, reason: "conflict" },
    });
    return {
      result: "conflict",
      reason: error.status === undefined ? "staging_reset" : "server_conflict",
    };
  }
}

async function buildCandidate(
  reader: Reader,
  row: LocalLog,
  version: number,
  checkpointVersion: 2 | 3,
  rulesId: string | undefined,
  grant?: Uint8Array,
): Promise<Candidate> {
  const { api, wasm, key, accountId } = reader;
  invariant(row.state !== undefined);
  const list = await devices(api);
  invariant(list.account_id === accountId);
  const now = api.now();
  const { publishers, recoverers } = memberRoles(list, now);
  invariant(publishers.includes(key.publicKey));
  const draft = {
    member_version: version,
    members: [...publishers, ...recoverers],
    publishers,
    recoverers,
    base: row.head,
    candidate: wasm.newCandidate(),
    created_at: now,
    ...(rulesId === undefined ? {} : { rules_id: rulesId }),
  };
  const state =
    api.protocol === 2
      ? await reconcileForCheckpoint(row.state, new Jobs(api), now, rulesId)
      : row.state;
  return sealCandidate(reader, row.epoch + 1, state, draft, checkpointVersion, grant);
}

export function memberRoles(list: DeviceList, now: number) {
  const publishers = list.devices
    .filter((device) => device.kind === "browser" && device.state === "active")
    .map((device) => device.device_key);
  const recoverers = list.devices
    .filter(
      (device) =>
        device.kind === "recovery_kit" &&
        (device.state === "active" ||
          (device.state === "revocation_pending" && (device.revocation_at ?? 0) > now)),
    )
    .map((device) => device.device_key);
  return { publishers, recoverers };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- keeps the WASM ownership and clearing paths paired
function sealCandidate(
  { wasm, accountId, key }: Reader,
  epoch: number,
  state: NonNullable<LocalLog["state"]>,
  draft: Omit<Parameters<SyncWasm["sealCheckpoint"]>[2], "carried_tags">,
  checkpointVersion: 2 | 3,
  grant: Uint8Array | undefined,
): Candidate {
  const keys = wasm.EpochKeys.generate(accountId, BigInt(epoch));
  const provisional: ReturnType<SyncWasm["Provisional"]["create"]>[] = [];
  let recovery: ReturnType<SyncWasmGrant> | undefined;
  let passed = false;
  try {
    const requests = carriedRequests(state, draft.created_at);
    let budget =
      checkpointBudget - checkpointFixedBytes - draft.members.length * checkpointMemberBytes;
    for (const { originSeq, record, version } of state.pending.values()) {
      const bytes = encodeLogRecord(
        record.kind === "decision" ? withoutSecret(record) : record,
        version,
      );
      try {
        budget -= provisionalFixedBytes + bytes.length;
        provisional.push(wasm.Provisional.create(BigInt(originSeq), provisionalId(record), bytes));
      } finally {
        bytes.fill(0);
      }
    }
    recovery = grant === undefined ? undefined : parseGrant(wasm, grant);
    const bytes = fitCheckpoint(state, requests, checkpointVersion, budget);
    try {
      const carriedTags = [
        ...carriedIndex(keys, requests).keys(),
        ...carriedApprovalIndex(keys, state).keys(),
      ];
      passed = true;
      const sealed = wasm.sealCheckpoint(
        key,
        keys,
        { ...draft, carried_tags: carriedTags },
        bytes,
        provisional,
        recovery,
      );
      try {
        return serializedCandidate(sealed, wasm.newCandidate(), checkpointVersion);
      } finally {
        sealed.free();
      }
    } finally {
      bytes.fill(0);
    }
  } finally {
    if (!passed) {
      keys.free();
      recovery?.free();
      for (const piece of provisional) piece.free();
    }
  }
}

function serializedCandidate(
  sealed: ReturnType<SyncWasm["sealCheckpoint"]>,
  opId: string,
  checkpointVersion: 2 | 3,
): Candidate {
  const publish = sealed.publish(opId);
  const wraps = sealed.wraps;
  const batches: string[] = [];
  for (let i = 0; i < wraps.length; i += MAX_EPOCH_WRAPS_PER_REQUEST) {
    const batch: EpochWraps = {
      epoch: publish.epoch,
      member_version: publish.member_version,
      base: publish.base,
      candidate: publish.candidate,
      wraps: wraps.slice(i, i + MAX_EPOCH_WRAPS_PER_REQUEST),
    };
    batches.push(JSON.stringify(batch));
  }
  return {
    checkpointVersion,
    publish,
    parts: sealed.parts.map((part) => JSON.stringify(part)),
    wraps: batches,
  };
}

function parseGrant(wasm: SyncWasm, bytes: Uint8Array): ReturnType<SyncWasmGrant> {
  try {
    return wasm.RecoveryGrant.fromBytes(bytes);
  } catch {
    throw new RequestError("recovery_grant");
  }
}

type SyncWasm = Reader["wasm"];
type SyncWasmGrant = SyncWasm["RecoveryGrant"]["fromBytes"];

async function upload(reader: Reader, candidate: Candidate): Promise<SyncHead> {
  const { api } = reader;
  const { publish, parts, wraps } = candidate;
  const endpoint = `/v1/sync/epochs/${publish.epoch}`;
  const send = async (
    kind: "parts" | "wraps",
    payload: string | undefined,
  ): Promise<EpochStaged> => {
    invariant(payload !== undefined);
    const reply = await api.sendBytes<EpochStaged>(
      "POST",
      `${endpoint}/${kind}`,
      new TextEncoder().encode(payload),
    );
    invariant(
      reply.candidate === publish.candidate &&
        u64(reply.parts_received) &&
        reply.parts_received <= parts.length &&
        u64(reply.wraps_received) &&
        reply.wraps_received <= publish.wrap_count &&
        Array.isArray(reply.parts_missing) &&
        reply.parts_missing.length === Math.min(256, parts.length - reply.parts_received) &&
        reply.parts_missing.every((i: unknown) => u64(i) && i < parts.length),
    );
    return reply;
  };

  // There is no status GET. Persisted bytes at index 0 are also the idempotent status probe.
  let reply = await send("parts", parts[0]);
  /* oxlint-disable eslint/no-await-in-loop */
  while (reply.parts_received < parts.length) {
    const index = reply.parts_missing[0];
    invariant(index !== undefined);
    const next = await send("parts", parts[index]);
    if (next.parts_received <= reply.parts_received) throw new ApiFailure("conflict");
    reply = next;
  }

  while (reply.wraps_received < publish.wrap_count) {
    invariant(reply.wraps_received % MAX_EPOCH_WRAPS_PER_REQUEST === 0);
    const next = await send("wraps", wraps[reply.wraps_received / MAX_EPOCH_WRAPS_PER_REQUEST]);
    if (next.wraps_received <= reply.wraps_received || next.parts_received !== parts.length)
      throw new ApiFailure("conflict");
    reply = next;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const head = await api.request<SyncHead>("POST", "/v1/sync/epochs", publish);
  invariant(head.seq === publish.checkpoint.seq);
  return head;
}
