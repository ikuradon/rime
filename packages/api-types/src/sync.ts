// The permission log (see `crates/rime-api/src/sync.rs`): records encrypted between the
// account's devices with the device keys (JS/WASM crypto, opens while an iPhone is locked).
// The server sees only the header.

import type { B64, Hex32, Hex64 } from "./encoding.ts";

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

/** `GET /v1/sync/records/after/{seq}`. */
export interface SyncRecords {
  records: SyncRecord[];
  head: SyncHead;
}

/** An epoch's keys sealed to one device key. */
export interface SyncKeyWrap {
  epoch: number;
  recipient_key: Hex32;
  sender_key: Hex32;
  sealed: B64;
}

/** `POST /v1/sync/epochs`: the next epoch for exactly `member_version`, with its checkpoint. */
export interface PublishEpoch {
  op_id: Hex32;
  epoch: number;
  member_version: number;
  wraps: SyncKeyWrap[];
  /** First record of the epoch: full state and live one-time tags under the new tag key. */
  checkpoint: SyncRecord;
}

/** `GET /v1/sync/keys/self`: this device's wraps. */
export interface SyncKeyWraps {
  wraps: SyncKeyWrap[];
}
