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

/// Most bytes of one [`EpochPart::data`] (decoded), so that a part fits the
/// 64 KiB request body.
pub const MAX_EPOCH_PART_BYTES: usize = 40 * 1024;
/// Most tags in one [`EpochPart`].
pub const MAX_EPOCH_PART_TAGS: usize = 256;
/// Most parts of one checkpoint.
pub const MAX_EPOCH_PARTS: u32 = 4096;

/// `POST /v1/sync/epochs/{epoch}/parts`: one part of the next epoch's
/// checkpoint, staged on the server and not yet visible. Parts may come in
/// any order and be sent again (same index and same data is a no-op). They
/// are dropped if the epoch is not published within an hour.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EpochPart {
  /// The new epoch.
  pub epoch: u64,
  /// The member set it is for.
  pub member_version: u64,
  /// The log head the checkpoint is taken at.
  pub base: SyncHead,
  /// Position, from 0.
  pub index: u32,
  /// Number of parts.
  pub total: u32,
  /// A slice of the encrypted checkpoint (at most
  /// [`MAX_EPOCH_PART_BYTES`]).
  pub data: B64,
  /// One-time tags carried over into the new epoch, re-made with its tag
  /// key (at most [`MAX_EPOCH_PART_TAGS`]).
  pub unique_tags: Vec<Hex32>,
}

/// Answer to [`EpochPart`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EpochPartAccepted {
  /// Parts of this epoch staged so far.
  pub received: u32,
  /// Indexes still missing.
  pub missing: Vec<u32>,
}

/// `POST /v1/sync/epochs`: publish the next epoch once every part of its
/// checkpoint is staged. The server checks, in one transaction, that the
/// epoch is current + 1, `member_version` is the current member set and the
/// wraps cover exactly it, the log head is still `base`, every part is
/// there with the listed hash, and no carried-over tag collides; then the
/// checkpoint becomes record `base.seq + 1` of the new epoch and appends
/// resume. Until then nothing is appended (`docs/architecture.md` 4.4.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishEpoch {
  /// Operation id.
  pub op_id: Hex32,
  /// The new epoch (current + 1).
  pub epoch: u64,
  /// The member set it is sealed to.
  pub member_version: u64,
  /// The head the checkpoint was taken at.
  pub base: SyncHead,
  /// One wrap per member of `member_version` (active browsers and
  /// recovery kits that can still recover the account).
  pub wraps: Vec<SyncKeyWrap>,
  /// SHA-256 of each staged part's data, in order.
  pub part_hashes: Vec<Hex32>,
  /// The checkpoint's header: `seq` = `base.seq + 1`, `prev_hash` =
  /// `base.hash`, `ciphertext_hash` = SHA-256 over the parts' data in
  /// order, `unique_tags` empty (the parts carry them), signed by the
  /// author.
  pub checkpoint: SyncRecordHeader,
}

/// `GET /v1/sync/keys/self`: this device's wraps of every epoch it is a
/// member of.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncKeyWraps {
  /// The wraps.
  pub wraps: Vec<SyncKeyWrap>,
}
