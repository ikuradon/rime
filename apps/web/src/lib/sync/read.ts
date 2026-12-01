// oxlint-disable eslint/max-lines, import/max-dependencies -- public chain, record, and checkpoint verification share the same reader
import {
  knownSyncRules,
  type EpochPart,
  type SyncEntry,
  type SyncHead,
  type SyncKeyWraps,
  type SyncRecords,
} from "@rime/api-types";
import type { DeviceKey } from "../account/wasm.ts";
import type { ApiClient } from "../api/client.ts";
import { ApiFailure } from "../api/error.ts";
import { readCheckpoint, verifyPolicySigner } from "./checkpoint.ts";
import { verifyCiphertext } from "./ciphertext.ts";
import { StaleRecoveryHead } from "./recovery-capsule.ts";
import {
  applyRecord,
  carriedApprovalIndex,
  carriedIndex,
  emptyState,
  recordTags,
} from "./state.ts";
import type { LocalLog } from "./store.ts";
import type { Checkpoint, OpenedCheckpoint, SyncWasm } from "./wasm.ts";
import { hex, invariant, readVersionedLogRecord, u64 } from "./wire.ts";

export function sameHead(a: SyncHead, b: SyncHead): boolean {
  return a.seq === b.seq && a.hash === b.hash;
}

export interface Reader {
  api: ApiClient;
  key: DeviceKey;
  accountId: string;
  wasm: SyncWasm;
  /** Account's verified B key, when this reader has an activated identity. */
  signerKey?: string;
}

export function firstLocalLog(wasm: SyncWasm, bytes: Uint8Array): LocalLog {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    const head = anchor.head;
    return {
      anchor: bytes,
      head,
      // With just a pairing anchor, the first applicable record identifies its epoch.
      epoch: head.seq === 0 ? 0 : -1,
      members: undefined,
      wrap: undefined,
      state: head.seq === 0 ? emptyState() : undefined,
      entries: new Map(),
    };
  } finally {
    anchor.free();
  }
}

export async function readLatest(
  reader: Reader,
  row: LocalLog,
  minimumSeq: number,
  expectedHead?: SyncHead,
  requiredHead?: SyncHead,
): Promise<void> {
  invariant(u64(minimumSeq));
  verifyPendingSigner(row, reader.signerKey);
  let advertised = row.head;
  let proved = requiredHead === undefined || sameHead(row.head, requiredHead);
  for (;;) {
    // Each page is pinned to the verified end of the preceding page.
    /* oxlint-disable eslint/no-await-in-loop */
    const page = await reader.api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${row.head.seq}`,
    );
    invariant(
      u64(page.head.seq) &&
        hex(page.head.hash) &&
        Array.isArray(page.records) &&
        page.records.length <= 256,
    );
    invariant(page.head.seq >= advertised.seq);
    if (page.head.seq === advertised.seq) invariant(sameHead(page.head, advertised));
    advertised = page.head;
    for (const entry of page.records) {
      invariant(row.head.seq < advertised.seq);
      await readEntry(reader, row, entry);
      if (requiredHead !== undefined && sameHead(row.head, requiredHead)) proved = true;
    }
    if (row.head.seq === advertised.seq) {
      invariant(sameHead(row.head, advertised) && row.head.seq >= minimumSeq);
      if (expectedHead && !sameHead(row.head, expectedHead)) throw new StaleRecoveryHead();
      invariant(proved);
      return;
    }
    invariant(page.records.length > 0);
    /* oxlint-enable eslint/no-await-in-loop */
  }
}

function verifyPendingSigner(row: LocalLog, signerKey: string | undefined): void {
  if (signerKey === undefined) return;
  if (row.state !== undefined) verifyPolicySigner(row.state, signerKey);
  // Check unresolved approvals cached by a reader that did not have B.
  for (const { record, version } of row.state?.pending.values() ?? []) {
    if (version === 3 && record.kind === "approve_session")
      invariant(record.signerKey === signerKey);
  }
}

async function readEntry(reader: Reader, row: LocalLog, entry: SyncEntry): Promise<void> {
  switch (entry.kind) {
    case "record":
      readRecord(reader, row, entry.record);
      return;
    case "checkpoint":
      invariant(
        entry.header.rules_id === undefined || knownSyncRules(entry.header.rules_id) !== undefined,
      );
      await readEpoch(reader, row, entry);
      return;
    default:
      throw new Error("unknown permission log entry");
  }
}

function readRecord(
  reader: Reader,
  row: LocalLog,
  record: Extract<SyncEntry, { kind: "record" }>["record"],
): void {
  const { wasm, accountId } = reader;
  const { header } = record;
  invariant(
    header.account_id === accountId &&
      u64(header.epoch) &&
      u64(header.seq) &&
      u64(header.created_at) &&
      (header.rules_id === undefined || knownSyncRules(header.rules_id) !== undefined),
  );
  if (row.epoch !== -1) invariant(header.epoch === row.epoch);
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const next = anchor.extend([header], row.members);
    try {
      if (row.wrap && row.state && row.members) {
        openOrdinary(reader, row, record, next.head);
      } else {
        verifyCiphertext(record);
      }
      row.head = next.head;
      row.anchor = next.toBytes();
      row.epoch = header.epoch;
    } finally {
      next.free();
    }
  } finally {
    anchor.free();
  }
}

function openOrdinary(
  { wasm, key, accountId, signerKey }: Reader,
  row: LocalLog,
  record: Extract<SyncEntry, { kind: "record" }>["record"],
  head: SyncHead,
): void {
  const { wrap, members, state } = row;
  invariant(wrap !== undefined && members !== undefined && state !== undefined);
  const keys = wasm.openWrap(key, accountId, wrap);
  try {
    const opened = wasm.openRecord(keys, row.head, members, record);
    try {
      const { record: plain, version } = readVersionedLogRecord(opened.plaintext, signerKey);
      invariant(sameHead(opened.head, head));
      const tags = recordTags(keys, plain);
      invariant(equalTags(tags, record.header.unique_tags));
      applyRecord(
        state,
        plain,
        record.header.seq,
        record.header.created_at,
        record.header.author_key,
        version,
      );
      if (version === 3) verifyPolicySigner(state, signerKey);
      if (plain.kind === "confirm") {
        const history = state.shared?.history.get(plain.jobId);
        if (history !== undefined) (row.history ??= new Map()).set(plain.jobId, history);
      }
      row.entries.set(record.header.seq, {
        kind: "record",
        record: plain,
        tags,
        parent: { seq: row.head.seq, hash: row.head.hash },
      });
      row.plaintextVersion = Math.max(row.plaintextVersion ?? 1, version);
    } finally {
      opened.free();
    }
  } finally {
    keys.free();
  }
}

async function readEpoch(
  reader: Reader,
  row: LocalLog,
  { header, checkpoint: info }: Extract<SyncEntry, { kind: "checkpoint" }>,
): Promise<void> {
  const { api, wasm, key, accountId } = reader;
  invariant(
    header.account_id === accountId &&
      header.seq === row.head.seq + 1 &&
      sameHead(info.base, row.head) &&
      u64(header.epoch) &&
      header.epoch === info.epoch &&
      u64(info.member_version),
  );
  wasm.checkCheckpointInfo(info);
  const checkpoint = await fetchCheckpoint(api, header, info);
  const { wraps } = checkpoint;
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const wrap = wraps.find((item) => item.recipient_key === key.publicKey);
    if (wrap) {
      const opened = anchor.open(key, checkpoint);
      try {
        applyCheckpoint(reader, row, checkpoint, wrap, opened);
        // 厳密な後続の照合のために、チェックポイントの親（base）を持つ。
        const entry = row.entries.get(header.seq);
        if (entry?.kind === "checkpoint")
          entry.parent = { seq: info.base.seq, hash: info.base.hash };
      } finally {
        opened.free();
      }
    } else {
      // An epoch before pairing can authenticate the history publicly.
      // A device outside the latest epoch has no usable policy state.
      const next = anchor.follow(checkpoint);
      try {
        row.head = next.head;
        row.anchor = next.toBytes();
        row.state = undefined;
        row.wrap = undefined;
        row.members = wraps.map((item) => item.recipient_key);
      } finally {
        next.free();
      }
    }
    finishEpoch(row, checkpoint);
  } finally {
    anchor.free();
  }
}

function finishEpoch(row: LocalLog, { info }: Checkpoint): void {
  // Keep the previous epoch's collision records for in-flight POSTs.
  const lastCheckpoint = row.checkpoint?.head.seq ?? 0;
  for (const seq of row.entries.keys()) {
    if (seq < lastCheckpoint) row.entries.delete(seq);
  }
  row.epoch = info.epoch;
  row.memberVersion = info.member_version;
  row.checkpoint = { candidate: info.candidate, head: row.head };
}

async function fetchCheckpoint(
  api: ApiClient,
  header: Checkpoint["header"],
  info: Checkpoint["info"],
): Promise<Checkpoint> {
  const endpoint = `/v1/sync/checkpoints/${header.seq}`;
  const parts: EpochPart[] = [];
  const window = 8;
  for (let start = 0; start < info.part_count; start += window) {
    const length = Math.min(window, info.part_count - start);
    // Bound concurrent requests on a locked phone.
    /* oxlint-disable eslint/no-await-in-loop */
    parts.push(
      ...(await Promise.all(
        Array.from({ length }, (_, i) =>
          checkpointPiece<EpochPart>(api, `${endpoint}/parts/${start + i}`),
        ),
      )),
    );
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const { wraps } = await checkpointPiece<SyncKeyWraps>(api, `${endpoint}/wraps`);
  invariant(Array.isArray(wraps) && wraps.length === info.wrap_count);

  return { header, info, parts, wraps };
}

async function checkpointPiece<T>(api: ApiClient, target: string): Promise<T> {
  try {
    return await api.request<T>("GET", target);
  } catch (error) {
    invariant(!(error instanceof ApiFailure && error.code === "not_found"));
    throw error;
  }
}

function applyCheckpoint(
  { wasm, key, accountId, signerKey }: Reader,
  row: LocalLog,
  { header, info }: Checkpoint,
  wrap: NonNullable<LocalLog["wrap"]>,
  opened: OpenedCheckpoint,
): void {
  const state = readCheckpoint(opened, info.base, signerKey);
  const keys = wasm.openWrap(key, accountId, wrap);
  try {
    const requests = carriedIndex(keys, state.requests.values());
    const approvalRecords = carriedApprovalIndex(keys, state);
    invariant(
      equalTags(
        [...requests.keys(), ...approvalRecords.keys()].toSorted(),
        opened.carriedTags.toSorted(),
      ),
    );
    const next = opened.anchor();
    try {
      row.head = next.head;
      row.anchor = next.toBytes();
    } finally {
      next.free();
    }
    row.entries.set(header.seq, { kind: "checkpoint", head: row.head, requests, approvalRecords });
  } finally {
    keys.free();
  }
  row.state = state;
  if (state.shared !== undefined) {
    row.plaintextVersion = Math.max(
      row.plaintextVersion ?? 1,
      state.shared.policy === undefined ? 2 : 3,
    );
    const history = (row.history ??= new Map());
    for (const [id, candidate] of state.shared.history) {
      const previous = history.get(id);
      invariant(
        previous === undefined ||
          (previous.originSeq === candidate.originSeq &&
            previous.author === candidate.author &&
            previous.occurredAt === candidate.occurredAt),
      );
      history.set(id, candidate);
    }
  }
  row.wrap = wrap;
  row.members = opened.members;
}

function equalTags(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((tag, i) => tag === second[i]);
}
