// The permission log (see `crates/rime-api/src/sync.rs`): records encrypted between the
// account's devices with the device keys (JS/WASM crypto, opens while an iPhone is locked).
// The server sees only the header.

import type { B64, Hex32, Hex64 } from "./encoding.ts";
import type { KeyPurpose } from "./account.ts";

export interface SyncRecordHeader {
  account_id: Hex32;
  seq: number;
  prev_hash: Hex32;
  author_key: Hex32;
  created_at: number;
  epoch: number;
  /** Keyed hashes of what may happen once (request ids, bunker secrets). */
  unique_tags: Hex32[];
  ciphertext_hash: Hex32;
  /** The release's acceptance rule, covered by the device-key signature. */
  rules_id?: Hex32;
  /** The author's device-key signature over the header. */
  sig: Hex64;
}

export interface SyncRecord {
  header: SyncRecordHeader;
  ciphertext: B64;
}

/** `POST /v1/sync/records`: `seq` = head + 1, `prev_hash` = head's hash. */
export interface AppendSyncRecord {
  op_id: Hex32;
  record: SyncRecord;
  /** Skip this append's generic sync push. */
  suppress_push?: boolean;
}

export type AppendSyncReply =
  | { result: "appended"; seq: number }
  /** Someone appended first: fetch, decide again, retry. */
  | { result: "behind"; head: number }
  /** A tag is already in record `seq`: what this record claims happened there. */
  | { result: "tag_taken"; seq: number }
  /** The member set changed: no appends until the next epoch is published. */
  | { result: "rotation_required"; member_version: number };

export interface SyncHead {
  seq: number;
  hash: Hex32;
}

export interface LogRepairRange {
  rules_id: Hex32;
  previous: SyncHead;
  failed: SyncHead;
  head: SyncHead;
}

export interface LogRepairRound {
  store: Hex32;
  account_id: Hex32;
  repair_id: Hex32;
  generation: number;
  expires_at: number;
  range: LogRepairRange;
  registration_version: number;
}

export interface LogRepairTargets {
  count: number;
  digest: Hex32;
}

export interface RepairEnrollment {
  account_id: Hex32;
  enrollment_id: Hex32;
  purpose: KeyPurpose;
  initiator: Hex32;
  recipient: Hex32;
  head: SyncHead;
  member_version: number;
}

/** Signed request body for `POST /v1/sync/log-repair`. */
export type LogRepairControl =
  | {
      action: "begin";
      op_id: Hex32;
      account_id: Hex32;
      repair_id: Hex32;
      generation: number;
      range: LogRepairRange;
      replace?: LogRepairRound;
    }
  | {
      action: "revoke";
      op_id: Hex32;
      round: LogRepairRound;
      member_version: number;
      authors: LogRepairTargets;
      descendants: LogRepairTargets;
    }
  | { action: "cancel"; op_id: Hex32; round: LogRepairRound };

export type LogRepairReply =
  | { result: "available"; generation: number }
  | {
      result: "begun";
      round: LogRepairRound;
      kit: Hex32;
      registrations: RepairEnrollment[];
      member_version: number;
      expired_kits: Hex32[];
      repair_target_count: number;
    }
  | { result: "revoked"; member_version: number }
  | { result: "cancelled" };

/** `GET /v1/sync/records/after/{seq}`. */
export interface SyncRecords {
  records: SyncEntry[];
  head: SyncHead;
}

/**
 * One entry as read back: an ordinary record (`ciphertext_hash` = SHA-256 of `ciphertext`)
 * or a checkpoint (`ciphertext_hash` = `parts_root`; parts from
 * `GET /v1/sync/checkpoints/{seq}/parts/{index}`, wraps from `…/wraps`).
 */
export type SyncEntry =
  | { kind: "record"; record: SyncRecord }
  | { kind: "checkpoint"; header: SyncRecordHeader; checkpoint: CheckpointInfo };

/** The server's claim about a checkpoint; the reader checks it against the header and parts. */
export interface CheckpointInfo {
  epoch: number;
  member_version: number;
  base: SyncHead;
  candidate: CandidateId;
  part_count: number;
  wrap_count: number;
  wraps_root: Hex32;
}

/** An epoch's keys sealed to one device key. */
export interface SyncKeyWrap {
  epoch: number;
  recipient_key: Hex32;
  sender_key: Hex32;
  sealed: B64;
}

/** Largest request body. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Most decoded bytes of one `EpochPart.data` (with the most tags, still under the body limit). */
export const MAX_EPOCH_PART_BYTES = 32 * 1024;
/** Most tags in one `EpochPart`. */
export const MAX_EPOCH_PART_TAGS = 128;
/** Most parts of one checkpoint. */
export const MAX_EPOCH_PARTS = 4096;
/** Most wraps in one `EpochWraps` request. */
export const MAX_EPOCH_WRAPS_PER_REQUEST = 48;
/** Most decoded bytes of one `SyncKeyWrap.sealed`. */
export const MAX_WRAP_SEALED_BYTES = 256;
/** Most wraps of one epoch. */
export const MAX_EPOCH_WRAPS = 1024;

/** A publishing attempt, chosen at random by the publishing device. */
export type CandidateId = Hex32;

/**
 * `POST /v1/sync/epochs/{epoch}/parts`: one staged part. The carried-over tags live only
 * here; another part at the same index (other data or tags) is `conflict`.
 */
export interface EpochPart {
  epoch: number;
  member_version: number;
  base: SyncHead;
  candidate: CandidateId;
  index: number;
  total: number;
  data: B64;
  unique_tags: Hex32[];
}

/** `POST /v1/sync/epochs/{epoch}/wraps`: some staged wraps of the candidate. */
export interface EpochWraps {
  epoch: number;
  member_version: number;
  base: SyncHead;
  candidate: CandidateId;
  wraps: SyncKeyWrap[];
}

/** Answer to `EpochPart` and `EpochWraps`. */
export interface EpochStaged {
  candidate: CandidateId;
  parts_received: number;
  /** First missing indexes (at most 256). */
  parts_missing: number[];
  wraps_received: number;
}

/**
 * `POST /v1/sync/epochs`: fixed size. The staged pieces are named by counts and two roots
 * (`vectors/epoch-digests.json`); the checkpoint's `ciphertext_hash` is `parts_root`.
 */
export interface PublishEpoch {
  op_id: Hex32;
  epoch: number;
  member_version: number;
  base: SyncHead;
  candidate: CandidateId;
  part_count: number;
  parts_root: Hex32;
  wrap_count: number;
  wraps_root: Hex32;
  checkpoint: SyncRecordHeader;
}

/** `GET /v1/sync/keys/self`: this device's wraps. */
export interface SyncKeyWraps {
  wraps: SyncKeyWrap[];
}
