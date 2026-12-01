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

use sha2::{Digest as _, Sha256};

use crate::{B64, Hex, Hex32, Hex64};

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
  /// The release's acceptance rule, when the author signed a marked header.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::no_null"
  )]
  pub rules_id: Option<Hex32>,
  /// BIP-340 signature of the author's device key over the header (all
  /// fields above, in separate domains for marked and legacy headers).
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
  /// Skip the generic sync push for this append; omitted means normal delivery.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub suppress_push: Option<bool>,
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

/// A release and the exact public range selected for repair.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogRepairRange {
  /// Release rule used for the diagnosis.
  pub rules_id: Hex32,
  /// Last verified head (P).
  pub previous: SyncHead,
  /// First failed head (X).
  pub failed: SyncHead,
  /// Expected current head (H).
  pub head: SyncHead,
}

/// Identity and fixed inputs for an occupied repair round.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogRepairRound {
  /// Store identity used by the checkpoint grant.
  pub store: Hex32,
  /// Account whose log is frozen.
  pub account_id: Hex32,
  /// Unique repair attempt.
  pub repair_id: Hex32,
  /// Monotone account generation.
  pub generation: u64,
  /// Fixed deadline for publication, in Unix seconds.
  pub expires_at: u64,
  /// Public range selected at begin.
  pub range: LogRepairRange,
  /// Membership version delimiting registration evidence.
  pub registration_version: u64,
}

/// A set of sorted, unique device keys committed with the repair-target domain.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogRepairTargets {
  /// Number of keys.
  pub count: u64,
  /// Digest of the count and the keys.
  pub digest: Hex32,
}

/// A finalized enrollment from the authenticated registry for this round.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RepairEnrollment {
  /// Account owning the enrollment.
  pub account_id: Hex32,
  /// Enrollment identifier.
  pub enrollment_id: Hex32,
  /// Which account key was shared.
  pub purpose: crate::KeyPurpose,
  /// Authenticated source device key.
  pub initiator: Hex32,
  /// Activated recipient device key.
  pub recipient: Hex32,
  /// Log head at activation.
  pub head: SyncHead,
  /// Member version at activation.
  pub member_version: u64,
}

/// Signed request body for `POST /v1/sync/log-repair`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum LogRepairControl {
  /// Occupy the account and return the registration evidence.
  Begin {
    /// Idempotency key for the signed request.
    op_id: Hex32,
    /// Account whose log is frozen.
    account_id: Hex32,
    /// Unique ID for the new round.
    repair_id: Hex32,
    /// Expected generation of the new round.
    generation: u64,
    /// Proposed public range.
    range: LogRepairRange,
    /// Existing round being cancelled and replaced, if applicable.
    #[serde(
      default,
      skip_serializing_if = "Option::is_none",
      deserialize_with = "crate::no_null"
    )]
    replace: Option<LogRepairRound>,
  },
  /// Confirm the exact targets of a round.
  Revoke {
    /// Idempotency key for the signed request.
    op_id: Hex32,
    /// The occupied round.
    round: LogRepairRound,
    /// Signed membership version used for consent.
    member_version: u64,
    /// Authors and delegators (S).
    authors: LogRepairTargets,
    /// Enrollment descendants (D).
    descendants: LogRepairTargets,
  },
  /// End a round before publication intent.
  Cancel {
    /// Idempotency key for the signed request.
    op_id: Hex32,
    /// The occupied round.
    round: LogRepairRound,
  },
}

/// Authenticated response to a repair control request.
#[allow(
  clippy::large_enum_variant,
  reason = "one reply, consumed immediately by JSON serialization"
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case", deny_unknown_fields)]
pub enum LogRepairReply {
  /// No round could start with the requested generation.
  Available {
    /// The generation an eligible kit can use for its next request.
    generation: u64,
  },
  /// The requested round started, or an eligible kit found an occupied round.
  Begun {
    /// The occupied round and its deadline.
    round: LogRepairRound,
    /// The kit that occupied the round.
    kit: Hex32,
    /// Pinned finalized registration evidence.
    registrations: Vec<RepairEnrollment>,
    /// Current membership version, including all due revocations.
    member_version: u64,
    /// Kits whose existing deadlines took effect during this round.
    expired_kits: Vec<Hex32>,
    /// Number of unique targets in S and D combined.
    repair_target_count: u64,
  },
  /// The target tombstones have taken effect.
  Revoked {
    /// Membership version after revocation.
    member_version: u64,
  },
  /// The round was cancelled.
  Cancelled {},
}

/// `GET /v1/sync/records/after/{seq}`: the entries after `seq`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncRecords {
  /// At most 256, in order.
  pub records: Vec<SyncEntry>,
  /// The current head (more to fetch if beyond the last record).
  pub head: SyncHead,
}

/// One entry of the log as read back: an ordinary record, or the
/// checkpoint that opens an epoch (whose body is in parts, fetched with
/// `GET /v1/sync/checkpoints/{seq}/parts/{index}`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SyncEntry {
  /// An ordinary record: `header.ciphertext_hash` is the SHA-256 of
  /// `ciphertext`.
  Record {
    /// The record.
    record: SyncRecord,
  },
  /// A checkpoint: `header.ciphertext_hash` is the [`parts_root`] of its
  /// parts. Check with [`verify_checkpoint`] before decrypting.
  Checkpoint {
    /// The signed header.
    header: SyncRecordHeader,
    /// How it was published.
    checkpoint: CheckpointInfo,
  },
}

/// What a reader needs to fetch and check a checkpoint's parts. The
/// server's claim: every field is checked against the signed header and
/// the parts ([`verify_checkpoint`]), and `wraps_root` against the
/// encrypted checkpoint (whose first field is the author's `wraps_root`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckpointInfo {
  /// The epoch it opens.
  pub epoch: u64,
  /// The member set it was sealed to.
  pub member_version: u64,
  /// The head it was taken at.
  pub base: SyncHead,
  /// The published candidate.
  pub candidate: CandidateId,
  /// Number of parts.
  pub part_count: u32,
  /// Number of wraps.
  pub wrap_count: u32,
  /// [`wraps_root`] of the published wraps (`GET
  /// /v1/sync/checkpoints/{seq}/wraps` returns them all).
  pub wraps_root: Hex32,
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

/// Largest request body the API accepts (`docs/architecture.md` 4.1).
pub const MAX_BODY_BYTES: usize = 64 * 1024;
/// Most bytes of one [`EpochPart::data`] (decoded). With
/// [`MAX_EPOCH_PART_TAGS`] tags, the JSON of a part stays under
/// [`MAX_BODY_BYTES`] (checked by `tests/epoch.rs`).
pub const MAX_EPOCH_PART_BYTES: usize = 32 * 1024;
/// Most tags in one [`EpochPart`].
pub const MAX_EPOCH_PART_TAGS: usize = 128;
/// Most parts of one checkpoint.
pub const MAX_EPOCH_PARTS: u32 = 4096;
/// Most wraps in one [`EpochWraps`] request.
pub const MAX_EPOCH_WRAPS_PER_REQUEST: usize = 48;
/// Most bytes of one [`SyncKeyWrap::sealed`] (decoded).
pub const MAX_WRAP_SEALED_BYTES: usize = 256;
/// Most wraps of one epoch (members of an account).
pub const MAX_EPOCH_WRAPS: u32 = 1024;

/// Which publishing attempt staged pieces belong to: chosen at random by
/// the publishing device for one attempt, so that two devices publishing
/// the same epoch at the same head stage separate candidates.
pub type CandidateId = Hex32;

/// `POST /v1/sync/epochs/{epoch}/parts`: one part of the next epoch's
/// checkpoint, staged on the server under its candidate and not yet
/// visible. The one-time tags carried over into the new epoch live **only
/// here** (the checkpoint header's `unique_tags` stays empty). Sending the
/// same part again ([`part_digest`] equal) is a no-op; another part at the
/// same index of the same candidate (different data **or** tags) is
/// `conflict`. Staged pieces are dropped if not published within an hour.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EpochPart {
  /// The new epoch.
  pub epoch: u64,
  /// The member set it is for.
  pub member_version: u64,
  /// The log head the checkpoint is taken at.
  pub base: SyncHead,
  /// The publishing attempt.
  pub candidate: CandidateId,
  /// Position, from 0.
  pub index: u32,
  /// Number of parts.
  pub total: u32,
  /// A slice of the encrypted checkpoint (at most
  /// [`MAX_EPOCH_PART_BYTES`] decoded).
  pub data: B64,
  /// One-time tags carried over into the new epoch, re-made with its tag
  /// key (at most [`MAX_EPOCH_PART_TAGS`]).
  pub unique_tags: Vec<Hex32>,
}

/// `POST /v1/sync/epochs/{epoch}/wraps`: some of the next epoch's wraps,
/// staged under the candidate like the parts (at most
/// [`MAX_EPOCH_WRAPS_PER_REQUEST`] per request; the same wrap again is a
/// no-op, another wrap for the same recipient is `conflict`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EpochWraps {
  /// The new epoch.
  pub epoch: u64,
  /// The member set it is for.
  pub member_version: u64,
  /// The log head the checkpoint is taken at.
  pub base: SyncHead,
  /// The publishing attempt.
  pub candidate: CandidateId,
  /// The wraps (each `epoch` equal to the new epoch).
  pub wraps: Vec<SyncKeyWrap>,
}

/// Answer to [`EpochPart`] and [`EpochWraps`]: what this candidate has.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EpochStaged {
  /// The candidate.
  pub candidate: CandidateId,
  /// Parts staged (out of the `total` they name).
  pub parts_received: u32,
  /// The first missing part indexes (at most 256; empty when complete).
  pub parts_missing: Vec<u32>,
  /// Wraps staged.
  pub wraps_received: u32,
}

/// `POST /v1/sync/epochs`: publish the next epoch once every piece of the
/// candidate is staged. Fixed size: the staged pieces are named by counts
/// and two digests ([`parts_root`], [`wraps_root`]). The server checks, in
/// one transaction, that the epoch is current + 1, `member_version` is the
/// current member set, the log head is still `base`, the candidate has
/// exactly `part_count` parts whose root is `parts_root` and exactly the
/// wraps of that member set whose root is `wraps_root`, the checkpoint
/// header's `ciphertext_hash` is `parts_root` (so the author's signature
/// covers every part's data **and** tags), and no carried-over tag
/// collides; then the checkpoint becomes record `base.seq + 1` of the new
/// epoch and appends resume. Until then nothing is appended
/// (`docs/architecture.md` 4.4.5).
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
  /// The candidate to publish.
  pub candidate: CandidateId,
  /// Number of parts.
  pub part_count: u32,
  /// [`parts_root`] of the candidate's parts.
  pub parts_root: Hex32,
  /// Number of wraps (= members of `member_version`).
  pub wrap_count: u32,
  /// [`wraps_root`] of the candidate's wraps.
  pub wraps_root: Hex32,
  /// The checkpoint's header: `seq` = `base.seq + 1`, `prev_hash` =
  /// `base.hash`, `ciphertext_hash` = `parts_root`, `unique_tags` empty,
  /// signed by the author.
  pub checkpoint: SyncRecordHeader,
}

/// The tagged hash used across the API (`rime-core`'s convention: tag hashed
/// twice, then each part with a 4-byte big-endian length).
fn tagged(tag: &str, parts: &[&[u8]]) -> [u8; 32] {
  let tag = Sha256::digest(tag.as_bytes());
  let mut h = Sha256::new();
  h.update(tag);
  h.update(tag);
  for part in parts {
    let len = u32::try_from(part.len()).unwrap_or(u32::MAX);
    h.update(len.to_be_bytes());
    h.update(part);
  }
  h.finalize().into()
}

/// Canonical digest of one part: `rime/sync/v1/epoch-part` over epoch,
/// member version, base seq and hash, candidate, index, total, SHA-256 of
/// the `data` string (canonical base64url, so one string per byte string),
/// the tag count and every tag in order. Two parts with the same data but
/// other tags have different digests.
pub fn part_digest(part: &EpochPart) -> [u8; 32] {
  let data_hash = Sha256::digest(part.data.as_str().as_bytes());
  let tag_count = u32::try_from(part.unique_tags.len()).unwrap_or(u32::MAX);
  let tags: Vec<u8> = part.unique_tags.iter().flat_map(Hex::to_bytes).collect();
  tagged(
    "rime/sync/v1/epoch-part",
    &[
      &part.epoch.to_be_bytes(),
      &part.member_version.to_be_bytes(),
      &part.base.seq.to_be_bytes(),
      &part.base.hash.to_bytes(),
      &part.candidate.to_bytes(),
      &part.index.to_be_bytes(),
      &part.total.to_be_bytes(),
      &data_hash,
      &tag_count.to_be_bytes(),
      &tags,
    ],
  )
}

/// Root of a candidate's parts: `rime/sync/v1/epoch-parts` over the count
/// and the [`part_digest`]s in index order (the caller passes them in
/// order; a gap or a repeat makes another root).
pub fn parts_root(digests: &[[u8; 32]]) -> [u8; 32] {
  let count = u32::try_from(digests.len()).unwrap_or(u32::MAX);
  let joined: Vec<u8> = digests.iter().flatten().copied().collect();
  tagged("rime/sync/v1/epoch-parts", &[&count.to_be_bytes(), &joined])
}

/// Digest of one wrap: `rime/sync/v1/epoch-wrap` over epoch, recipient,
/// sender and SHA-256 of the `sealed` string.
pub fn wrap_digest(wrap: &SyncKeyWrap) -> [u8; 32] {
  let sealed_hash = Sha256::digest(wrap.sealed.as_str().as_bytes());
  tagged(
    "rime/sync/v1/epoch-wrap",
    &[
      &wrap.epoch.to_be_bytes(),
      &wrap.recipient_key.to_bytes(),
      &wrap.sender_key.to_bytes(),
      &sealed_hash,
    ],
  )
}

/// Root of a candidate's wraps: `rime/sync/v1/epoch-wraps` over the count
/// and the [`wrap_digest`]s sorted by recipient key (one wrap per
/// recipient).
pub fn wraps_root(wraps: &[SyncKeyWrap]) -> [u8; 32] {
  let mut sorted: Vec<&SyncKeyWrap> = wraps.iter().collect();
  sorted.sort_by(|a, b| a.recipient_key.cmp(&b.recipient_key));
  let count = u32::try_from(sorted.len()).unwrap_or(u32::MAX);
  let joined: Vec<u8> = sorted.into_iter().flat_map(wrap_digest).collect();
  tagged("rime/sync/v1/epoch-wraps", &[&count.to_be_bytes(), &joined])
}

/// `GET /v1/sync/keys/self`: this device's wraps of every epoch it is a
/// member of.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncKeyWraps {
  /// The wraps.
  pub wraps: Vec<SyncKeyWrap>,
}

/// Why a fetched checkpoint does not match its signed header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckpointError {
  /// The header's `seq`, `prev_hash`, `epoch` or `unique_tags` do not
  /// match a checkpoint taken at `base` for `epoch`.
  Header,
  /// Not exactly `part_count` parts, or a part at the wrong position.
  PartCount,
  /// A part names another epoch, member set, base, candidate or total.
  PartContext,
  /// The parts' root is not the signed `ciphertext_hash` (data or tags
  /// changed, a part missing, reordered or replaced).
  Root,
}

/// Checks the parts of a checkpoint read back from the log, in index order,
/// against its signed header (before the header's signature is checked
/// with the author's device key and the data is decrypted, U1-h). Every
/// reader does this; the publishing device's staging state is not needed.
///
/// # Errors
///
/// [`CheckpointError`] on the first mismatch.
pub fn verify_checkpoint(
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
) -> Result<(), CheckpointError> {
  let next_seq = info
    .base
    .seq
    .checked_add(1)
    .ok_or(CheckpointError::Header)?;
  if header.seq != next_seq
    || header.prev_hash != info.base.hash
    || header.epoch != info.epoch
    || !header.unique_tags.is_empty()
  {
    return Err(CheckpointError::Header);
  }
  if u32::try_from(parts.len()).ok() != Some(info.part_count) {
    return Err(CheckpointError::PartCount);
  }
  for (i, part) in parts.iter().enumerate() {
    if u32::try_from(i).ok() != Some(part.index) {
      return Err(CheckpointError::PartCount);
    }
    if part.epoch != info.epoch
      || part.member_version != info.member_version
      || part.base != info.base
      || part.candidate != info.candidate
      || part.total != info.part_count
    {
      return Err(CheckpointError::PartContext);
    }
  }
  let digests: Vec<[u8; 32]> = parts.iter().map(part_digest).collect();
  if parts_root(&digests) == header.ciphertext_hash.to_bytes() {
    Ok(())
  } else {
    Err(CheckpointError::Root)
  }
}
