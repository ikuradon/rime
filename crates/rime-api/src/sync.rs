//! The permission log: what the devices of an account agreed on
//! (permissions per client, handled requests, logouts, consumed bunker
//! secrets), shared through the server without the server reading it.
//!
//! An append-only log per account. Each record is encrypted by a device for
//! the account's devices (`rime-core` sync crypto with the device keys, JS/
//! WASM only, so it opens while an iPhone is locked) and signed by that
//! device's key. The server stores and orders records and sees only the
//! header: sequence number, previous record's hash, author, time, key
//! epoch, opaque unique tags and a commitment to the ciphertext. Appends
//! are conditional on the head the device has seen and on the tags being
//! new, so two devices that race reach one order and one winner
//! (`docs/architecture.md` 4.4.5).

use serde::{Deserialize, Serialize};

use crate::{B64, Hex32, Hex64};

/// The visible part of a record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncRecordHeader {
  /// The account.
  pub account_id: Hex32,
  /// Position in the log, from 1, no gaps.
  pub seq: u64,
  /// Hash of the previous record's header (all zeros for `seq` 1).
  pub prev_hash: Hex32,
  /// The device that wrote it.
  pub author_key: Hex32,
  /// When it was written (the author's clock).
  pub created_at: u64,
  /// Key epoch the ciphertext is encrypted under ([`SyncKeyWrap::epoch`]).
  pub epoch: u64,
  /// Unique tags: keyed hashes (with the epoch's tag key, unknown to the
  /// server) of what may happen only once, e.g. `(client, request id)` or a
  /// bunker secret. The server refuses an append whose tag is already in
  /// the log.
  pub unique_tags: Vec<Hex32>,
  /// SHA-256 of the ciphertext.
  pub ciphertext_hash: Hex32,
  /// BIP-340 signature of the author's device key over the header (all
  /// fields above, `rime/sync/v1/header` tagged hash, U1).
  pub sig: Hex64,
}

/// A record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncRecord {
  /// What the server sees.
  pub header: SyncRecordHeader,
  /// The encrypted content.
  pub ciphertext: B64,
}

/// `POST /v1/sync/records`, by an active device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppendSyncRecord {
  /// Operation id (a retry with the same id and body gets the same reply).
  pub op_id: Hex32,
  /// The record; its `seq` must be the current head + 1 and its
  /// `prev_hash` the head's hash.
  pub record: SyncRecord,
}

/// Answer to [`AppendSyncRecord`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case", deny_unknown_fields)]
pub enum AppendSyncReply {
  /// Appended at `seq`.
  Appended {
    /// The new head.
    seq: u64,
  },
  /// Someone appended first: fetch from `head`, decide again, retry.
  Behind {
    /// The current head.
    head: u64,
  },
  /// A tag is already in the log, in record `seq`: what this record
  /// claims already happened there.
  TagTaken {
    /// The record holding the tag.
    seq: u64,
  },
  /// The member set changed (a device was revoked or added) and the
  /// current epoch no longer matches it: no record is appended until a
  /// device publishes the next epoch for `member_version`
  /// ([`PublishEpoch`]) with its checkpoint.
  RotationRequired {
    /// The member set the next epoch must be sealed to.
    member_version: u64,
  },
}

/// `GET /v1/sync/records/after/{seq}`: the records after `seq`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncRecords {
  /// At most 256, in order.
  pub records: Vec<SyncRecord>,
  /// The current head (more to fetch if beyond the last record).
  pub head: SyncHead,
}

/// The log's head.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncHead {
  /// Last `seq` (0 for an empty log).
  pub seq: u64,
  /// Its header hash (all zeros for an empty log).
  pub hash: Hex32,
}

/// One device's copy of an epoch's keys, sealed to its device key
/// (`rime-core` sync crypto: ECDH of the device keys, JS/WASM only).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncKeyWrap {
  /// The epoch (1 for the first; a new one after every device revocation).
  pub epoch: u64,
  /// The device it is sealed to.
  pub recipient_key: Hex32,
  /// The device that sealed it.
  pub sender_key: Hex32,
  /// The sealed epoch keys (encryption key and tag key).
  pub sealed: B64,
}

/// `POST /v1/sync/epochs`: publish the next epoch, sealed to every active
/// device of `member_version` (exactly that set, or `conflict`), together
/// with the checkpoint record that opens it (`docs/architecture.md`
/// 4.4.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishEpoch {
  /// Operation id.
  pub op_id: Hex32,
  /// The new epoch (current + 1).
  pub epoch: u64,
  /// The member set it is sealed to.
  pub member_version: u64,
  /// One wrap per active device of `member_version`.
  pub wraps: Vec<SyncKeyWrap>,
  /// The checkpoint: the first record of the new epoch (full state and
  /// the live one-time tags re-made with the new tag key).
  pub checkpoint: SyncRecord,
}

/// `GET /v1/sync/keys/self`: this device's wraps of every epoch it is a
/// member of.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncKeyWraps {
  /// The wraps.
  pub wraps: Vec<SyncKeyWrap>,
}
