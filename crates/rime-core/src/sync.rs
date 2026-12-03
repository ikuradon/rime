//! The permission log's cryptography (`docs/architecture.md` 4.4.5, U1-h):
//! epoch keys, their wraps to each member's device key, records encrypted
//! for the account's devices and signed by the author's device key, keyed
//! unique tags, and the checkpoint that opens each epoch.
//!
//! The server stores and orders what this module produces but cannot read
//! it: it sees the header (`rime_api::SyncRecordHeader`) and checks its
//! signature ([`verify_header`]) and chain ([`header_hash`]). Everything
//! here is plain Rust (JS/WASM through `rime-wasm`), not `WebCrypto`, so a
//! locked iPhone's Service Worker can open it.
//!
//! **REVIEW: own construction, from standard parts.**
//!
//! - **Epoch keys** ([`EpochKeys`]): two random 32-byte keys per account and
//!   epoch, one for encryption, one for tags.
//! - **Wraps** ([`wrap_keys`], [`open_wrap`]): the epoch keys sealed from the
//!   author's device key to each member's, with `HKDF-SHA256(salt =
//!   "rime/sync/v1/wrap", ikm = x(k_author·K_member), info = account ‖ epoch
//!   ‖ author ‖ member)` as the key of the NIP-44 v2 construction
//!   (`nip44::seal_raw`). The sealed plaintext repeats account and epoch.
//! - **Records** ([`seal_record`], [`open_record`]): content encrypted with
//!   a key derived from the epoch's encryption key and the record's place
//!   (`HKDF-expand(enc, "rime/sync/v1/record" ‖ account ‖ epoch ‖ seq ‖
//!   author)`), so a ciphertext opens only under its own header. The header
//!   is signed by the author's device key over [`header_digest`]
//!   (`rime/sync/v1/header`: every header field) and chained by
//!   [`header_hash`] (`rime/sync/v1/header-hash`: digest and signature).
//! - **Unique tags** ([`EpochKeys::unique_tag`]): `HMAC-SHA256(tag key,
//!   "rime/sync/v1/tag" ‖ label ‖ parts)`, length-prefixed. The server sees
//!   only the 32 bytes; a new epoch's tag key makes other tags for the same
//!   events, which is why a checkpoint carries the window's tags re-made.
//! - **Checkpoints** ([`seal_checkpoint`], [`open_checkpoint`]): the
//!   complete state when an epoch opens, encrypted under the new epoch's key
//!   for its place (`rime/sync/v1/checkpoint` ‖ account ‖ epoch ‖ seq ‖
//!   author ‖ candidate) and split into `EpochPart`s with the carried-over
//!   tags. The decrypted body starts with the author's `wraps_root`, member
//!   version and member keys ([`CheckpointBody`]); a reader checks them
//!   against the wraps it fetched and the server's `CheckpointInfo`, after
//!   `rime_api::verify_checkpoint` and the header's signature.
//! - **Provisional records across a checkpoint** (Issue #7): a widening
//!   change starts as a provisional record whose confirmation takes effect
//!   at the provisional record's position, so any narrowing change after it
//!   wins. A checkpoint keeps each unresolved provisional record with its
//!   original position ([`Provisional::origin_seq`]); a device that reads
//!   only the new epoch still places a late confirmation before a later
//!   logout. (The fold itself is the WebApp's, U8.)

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand_core::{CryptoRng, RngCore};
use rime_api::{
  B64, CandidateId, CheckpointInfo, EpochPart, Hex32, Hex64, MAX_EPOCH_PART_BYTES,
  MAX_EPOCH_PART_TAGS, MAX_EPOCH_PARTS, MAX_EPOCH_WRAPS, MAX_WRAP_SEALED_BYTES, PublishEpoch,
  SyncHead, SyncKeyWrap, SyncRecord, SyncRecordHeader, part_digest, parts_root, verify_checkpoint,
  wraps_root,
};
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::device_key::{self, DeviceKey, DeviceKeyMessage};
use crate::error::{Error, Result};
use crate::nip44;
use crate::point;
use crate::reshare::EnrollmentContext;
use crate::share::{KeyPurpose, PairId, PublicKey};
use crate::wire::{ENROLLMENT_CONTEXT_LEN, HEADER_LEN, Kind, Reader, Wire as _, Writer};

mod repair;
mod rules;
pub use repair::{
  PublishedRepairBoundary, RepairBoundary, RepairCheckpoint, RepairEnrollment, RepairEntry,
  RepairGrantDraft, RepairRound, VerifiedRepairRange, check_repair_range, grant_log_repair,
};
pub use rules::{SyncRules, current_sync_rules, known_sync_rules};

/// Most plaintext bytes of one record. Its base64 stays well under the
/// API's body limit.
pub const MAX_RECORD_PLAINTEXT: usize = 32 * 1024;
/// Most unique tags on one record.
pub const MAX_RECORD_TAGS: usize = 16;
/// Most plaintext bytes of a checkpoint body (NIP-44's own limit).
pub const MAX_CHECKPOINT_PLAINTEXT: usize = nip44::MAX_PLAINTEXT;
/// Most unresolved provisional records a checkpoint carries.
pub const MAX_PROVISIONAL: usize = 4096;
/// Most bytes of one provisional record's content.
pub const MAX_PROVISIONAL_BYTES: usize = 4096;
/// Most publishers of one epoch — and the account-wide limit on active
/// browser devices: every checkpoint lists them all as publishers (M2), so
/// the server admits no browser beyond this ([`admit`],
/// `docs/architecture.md` 4.5).
pub const MAX_PUBLISHERS: usize = 128;
/// The account-wide limit on active browsers (= [`MAX_PUBLISHERS`]).
pub const MAX_BROWSERS: usize = MAX_PUBLISHERS;
/// Most members of one epoch: every active browser and every kit that can
/// recover (M1). Well within the API's [`MAX_EPOCH_WRAPS`].
pub const MAX_MEMBERS: usize = MAX_BROWSERS + MAX_RECOVERERS;
const _: () = assert!(MAX_MEMBERS <= MAX_EPOCH_WRAPS as usize);

/// What a slot of the account's limits is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotKind {
  /// An active browser ([`MAX_BROWSERS`]).
  Browser,
  /// A recovery kit that can recover ([`MAX_RECOVERERS`]).
  Kit,
}

impl SlotKind {
  /// The limit of this kind.
  pub const fn limit(self) -> usize {
    match self {
      Self::Browser => MAX_BROWSERS,
      Self::Kit => MAX_RECOVERERS,
    }
  }
}

/// The server's admission rule for the account limits, counted in **device
/// keys**: one slot per device key of the kind, whether the device is
/// active or only reserved (an admitted enrollment not yet finished,
/// cancelled or expired). `occupied` is every such key of the account
/// (active and reserved, `key` itself included once it is reserved). A
/// device's A and B enrollments, their retries and the activation (T2)
/// all use the device's one slot.
///
/// - Start of an enrollment (A, or B): admitted if `key` already holds a
///   slot, else if a slot is free; then `key` is reserved.
/// - Activation (T2), atomically with it: admitted if `key` holds a slot
///   and the occupied slots are within the limit; then the reservation
///   becomes the active device. A failed or expired enrollment releases
///   the slot (when no other enrollment of that key holds it).
///
/// So the device that takes the last free slot activates, and another key
/// asking for it meanwhile is refused; the member version never reaches a
/// set that no checkpoint can list.
///
/// # Errors
///
/// [`Error::Sync`] when the limit has no slot for `key`.
pub fn admit(kind: SlotKind, occupied: &[PublicKey], key: PublicKey) -> Result<()> {
  let mut keys = occupied.to_vec();
  keys.sort_unstable_by_key(|k| k.to_bytes());
  keys.dedup();
  let fits = if keys.contains(&key) {
    keys.len() <= kind.limit()
  } else {
    keys.len() < kind.limit()
  };
  if fits {
    Ok(())
  } else {
    Err(Error::Sync("no free slot under the account limit"))
  }
}

/// A record's plaintext is below NIP-44's extended-prefix threshold, so its
/// ciphertext is header, nonce, 2-byte prefix, padded plaintext (its
/// largest padding is itself: 32 KiB) and MAC.
const MAX_RECORD_CIPHERTEXT: usize = HEADER_LEN + 32 + 2 + MAX_RECORD_PLAINTEXT + 32;
/// Inner plaintext of a wrap (104 bytes: account, epoch, two keys).
const WRAP_PLAINTEXT: usize = 32 + 8 + 32 + 32;
/// A wrap on the wire: header, nonce, 2-byte prefix, 104 bytes padded to
/// 128, MAC = 200 bytes (the API allows 256).
const WRAP_LEN: usize = HEADER_LEN + 32 + 2 + 128 + 32;

/// Longest checkpoint ciphertext: header and the NIP-44 construction over
/// the largest body, extended length prefix included. The writer refuses
/// a larger body, the reader a longer ciphertext, from the same number.
pub fn max_checkpoint_ciphertext() -> usize {
  HEADER_LEN + PUBLIC_MAX_LEN + nip44::sealed_len(MAX_CHECKPOINT_PLAINTEXT)
}

/// Most recovery kits that may hand the publishing right to a recovered
/// device ([`RecoveryGrant`]) — and the account-wide limit on kits that
/// can recover (`active` and `revocation_pending` before `revocation_at`):
/// the server refuses a new kit while this many can recover, so every
/// checkpoint can list them all as recoverers (`docs/architecture.md` 4.5).
pub const MAX_RECOVERERS: usize = 16;

/// The public lists at the start of a checkpoint's data.
const PUBLISHERS_MAX_LEN: usize = 2 + 32 * MAX_PUBLISHERS;
const RECOVERERS_MAX_LEN: usize = 2 + 32 * MAX_RECOVERERS;
const GRANT_BODY_LEN: usize = 32 + EVIDENCE_LEN + 64;
const GRANT_MAX_LEN: usize = GRANT_BODY_LEN + repair::REPAIR_GRANT_MAX_LEN;
const PUBLIC_MAX_LEN: usize = PUBLISHERS_MAX_LEN + RECOVERERS_MAX_LEN + 32 + 1 + GRANT_MAX_LEN;

/// Sorted, unique, between `min` and `max` keys.
fn normalized_keys(keys: &[PublicKey], min: usize, max: usize) -> Result<Vec<PublicKey>> {
  let mut out = keys.to_vec();
  out.sort_unstable_by_key(|k| k.to_bytes());
  out.dedup();
  if out.len() < min || out.len() > max {
    return Err(Error::Sync("key list count"));
  }
  Ok(out)
}

fn write_keys(w: &mut Writer, keys: &[PublicKey]) -> Result<()> {
  w.u16(u16::try_from(keys.len()).map_err(|_| Error::Sync("key list count"))?);
  for k in keys {
    w.bytes(&k.to_bytes());
  }
  Ok(())
}

fn read_keys(r: &mut Reader<'_>, min: usize, max: usize) -> Result<Vec<PublicKey>> {
  let count = usize::from(r.u16()?);
  if count < min || count > max || r.remaining() < count * 32 {
    return Err(Error::Sync("key list"));
  }
  let mut out = Vec::with_capacity(count);
  for _ in 0..count {
    out.push(r.public_key()?);
  }
  if !out.windows(2).all(|w| w[0].to_bytes() < w[1].to_bytes()) {
    return Err(Error::Sync("key list is not sorted and unique"));
  }
  Ok(out)
}

/// Who may author the next checkpoint, as the last verified one set it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Authority {
  publishers: Vec<PublicKey>,
  recoverers: Vec<PublicKey>,
}

/// What a recovery produced, as the kit (D1 of the recovery, 4.7) knows
/// it: the two enrollment contexts it built for the new device N (A and B,
/// each with one of the kit's own pairs as source) and the pairs they
/// produce (`EnrollmentReply::Accepted::pair_id`). The kit grants only once
/// both pairs are active (`DeviceList`, the kit's authenticated reading of
/// the server's registry); the server checks the same facts against its
/// records when the granted checkpoint is published
/// ([`TrustAnchor::check_publish`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoveryEvidence {
  /// The context of N's pair of A.
  pub user: EnrollmentContext,
  /// The context of N's pair of B.
  pub signer: EnrollmentContext,
  /// N's pair of A.
  pub user_pair: PairId,
  /// N's pair of B.
  pub signer_pair: PairId,
}

impl RecoveryEvidence {
  /// The recovered device (the contexts' `new_device_key`).
  pub const fn new_device(&self) -> PublicKey {
    self.user.new_device_key
  }

  /// One A and one B context of `account`, for one new device, from two
  /// different enrollments.
  fn check_shape(&self, account: &[u8; 32]) -> Result<()> {
    let (u, s) = (&self.user, &self.signer);
    if u.purpose != KeyPurpose::User
      || s.purpose != KeyPurpose::Signer
      || !bool::from(u.account.ct_eq(account))
      || !bool::from(s.account.ct_eq(account))
      || u.new_device_key != s.new_device_key
      || u.enrollment_id == s.enrollment_id
    {
      return Err(Error::Sync("not the evidence of one recovery"));
    }
    Ok(())
  }

  fn write(&self, w: &mut Writer) -> Result<()> {
    self.user.write(w)?;
    self.signer.write(w)?;
    w.bytes(&self.user_pair.to_bytes());
    w.bytes(&self.signer_pair.to_bytes());
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      user: EnrollmentContext::read(r)?,
      signer: EnrollmentContext::read(r)?,
      user_pair: r.pair_id()?,
      signer_pair: r.pair_id()?,
    })
  }
}

const EVIDENCE_LEN: usize = 2 * ENROLLMENT_CONTEXT_LEN + 2 * 32;

/// A recovery kit's grant of the publishing right to the device it
/// recovered (`docs/architecture.md` 4.7), for exactly one checkpoint: the
/// next epoch of `account`, taken at `base`, authored by the recovered
/// device, which must not keep the kit as a member (the kit is revoked
/// once the recovery is done). It carries the [`RecoveryEvidence`] and is
/// signed by the kit's device key over `rime/sync/v1/recovery-grant`
/// (account, epoch, base seq and hash, kit, evidence).
///
/// **The author rule** — one function applies it everywhere: the writer
/// (without the previous checkpoint, which it does not need), every reader
/// ([`TrustAnchor::open`], [`TrustAnchor::follow`]) and the server's
/// publish check ([`TrustAnchor::check_publish`], which adds R1–R4).
///
/// A checkpoint's author is accepted if the checkpoint carries no grant
/// and its author is a publisher of the previous checkpoint (P1), or if it
/// carries a grant with all of the following (a grant is never ignored,
/// even next to a previous publisher):
///
/// - G1 the grant is for this account, this epoch and this base;
/// - G2 its evidence is one A and one B enrollment of this account, from
///   two enrollments, for one new device;
/// - G3 that new device is the author;
/// - G4 the grantor is a recoverer of the previous checkpoint, and G5 the
///   author is not;
/// - G6 the author is a publisher of this checkpoint and not one of its
///   recoverers (it is a browser, not a kit);
/// - G7 the grantor is neither a publisher nor a recoverer of this
///   checkpoint, and G8 not among its recipients (it is revoked once the
///   recovery is done, so it gets no keys of the new epoch);
/// - G9 the grantor's signature verifies.
///
/// Every entry also requires W1: the wraps it fetched are the author's —
/// their root equals the `wraps_root` in the signed public part (not only
/// the server's `CheckpointInfo`), so a reader that cannot open the body
/// still knows the exact recipients (G8, and the members of the lists).
///
/// The server also requires, from its registry ([`PublishRegistry`]), for
/// every checkpoint: M1 the recipients are exactly the members of the
/// checkpoint's member version; M2 its publishers are exactly the active
/// browsers; M3 its recoverers are exactly the kits that can recover. And
/// for a grant: R1
/// both enrollments exist and match the evidence (account, purpose, the
/// grantor's device and pair as source, the author as new device, the
/// evidence's result pairs); R2 the new device is a browser; R3 both
/// result pairs are active; R4 the grantor could recover when they were
/// activated (a later self-revocation is fine).
#[derive(Clone, PartialEq, Eq)]
pub struct RecoveryGrant {
  account: [u8; 32],
  epoch: u64,
  base: SyncHead,
  grantor: PublicKey,
  evidence: RecoveryEvidence,
  sig: [u8; 64],
  repair: Option<Box<repair::RepairGrant>>,
}

impl std::fmt::Debug for RecoveryGrant {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("RecoveryGrant")
      .field("epoch", &self.epoch)
      .field("grantor", &self.grantor)
      .field("grantee", &self.evidence.new_device())
      .finish_non_exhaustive()
  }
}

fn grant_digest(
  account: &[u8; 32],
  epoch: u64,
  base: &SyncHead,
  grantor: PublicKey,
  evidence: &RecoveryEvidence,
) -> Result<[u8; 32]> {
  let mut w = Writer::new(Kind::RecoveryGrant, HEADER_LEN + EVIDENCE_LEN);
  evidence.write(&mut w)?;
  let evidence_bytes = w.finish();
  Ok(point::tagged_hash(
    "rime/sync/v1/recovery-grant",
    &[
      account,
      &epoch.to_be_bytes(),
      &base.seq.to_be_bytes(),
      &base.hash.to_bytes(),
      &grantor.to_bytes(),
      &evidence_bytes,
    ],
  ))
}

/// On the recovery kit, once both pairs of the recovered device are active:
/// the grant that lets it publish the epoch after `anchor` (the kit's
/// verified anchor, at the current head). `own_pairs` are the kit's pairs
/// of A and B: the evidence's contexts must have them as sources. The kit
/// must be one of the anchor's recoverers, and the new device neither the
/// kit nor another recoverer.
///
/// # Errors
///
/// [`Error::Sync`] for anything else.
pub fn grant_recovery<R: RngCore + CryptoRng>(
  kit: &DeviceKey,
  anchor: &TrustAnchor,
  own_pairs: (PairId, PairId),
  evidence: &RecoveryEvidence,
  rng: &mut R,
) -> Result<RecoveryGrant> {
  let mut grant = prepare_grant(kit.public_key(), anchor, own_pairs, evidence)?;
  grant.sig = kit.sign_digest(&DeviceKeyMessage::recovery_grant(grant.digest()?), rng)?;
  Ok(grant)
}

fn prepare_grant(
  grantor: PublicKey,
  anchor: &TrustAnchor,
  own_pairs: (PairId, PairId),
  evidence: &RecoveryEvidence,
) -> Result<RecoveryGrant> {
  if !anchor.authority.recoverers.contains(&grantor) {
    return Err(Error::Sync("only a recoverer of the anchor grants"));
  }
  evidence.check_shape(&anchor.account)?;
  if evidence.user.source_pair != own_pairs.0 || evidence.signer.source_pair != own_pairs.1 {
    return Err(Error::Sync("the recovery is not from this kit's pairs"));
  }
  let grantee = evidence.new_device();
  if grantee == grantor || anchor.authority.recoverers.contains(&grantee) {
    return Err(Error::Sync("a recoverer cannot be granted the right"));
  }
  let epoch = anchor
    .epoch
    .checked_add(1)
    .ok_or(Error::Sync("epoch overflow"))?;
  Ok(RecoveryGrant {
    account: anchor.account,
    epoch,
    base: anchor.head.clone(),
    grantor,
    evidence: evidence.clone(),
    sig: [0; 64],
    repair: None,
  })
}

/// TEST ONLY: a grant over any evidence, without the kit's checks (a
/// misbehaving kit), to show that readers and the server refuse it.
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) fn grant_unchecked_for_tests<R: RngCore + CryptoRng>(
  kit: &DeviceKey,
  anchor: &TrustAnchor,
  evidence: &RecoveryEvidence,
  rng: &mut R,
) -> RecoveryGrant {
  let epoch = anchor.epoch + 1;
  let grantor = kit.public_key();
  let digest = grant_digest(&anchor.account, epoch, &anchor.head, grantor, evidence)
    .unwrap_or_else(|_| unreachable!());
  let sig = kit
    .sign_digest(&DeviceKeyMessage::recovery_grant(digest), rng)
    .unwrap_or_else(|_| unreachable!());
  RecoveryGrant {
    account: anchor.account,
    epoch,
    base: anchor.head.clone(),
    grantor,
    evidence: evidence.clone(),
    sig,
    repair: None,
  }
}

/// What the server's registry says about one recovery enrollment (U3 reads
/// it in the publish transaction).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecoveryFacts {
  /// The account.
  pub account: [u8; 32],
  /// A or B.
  pub purpose: KeyPurpose,
  /// The kit's device key (the enrollment's source device).
  pub source_device: PublicKey,
  /// The kit's pair the enrollment was derived from.
  pub source_pair: PairId,
  /// The new device's key.
  pub new_device: PublicKey,
  /// The pair it produced.
  pub result_pair: PairId,
  /// The result pair is active now.
  pub result_active: bool,
  /// The kit could recover (`active`, or `revocation_pending` before
  /// `revocation_at`) when the result pair was activated (T2). A kit that
  /// revoked itself **after** that, as 4.7 does, still counts.
  pub source_could_recover_at_activation: bool,
  /// The enrollment's new device is a browser (`new_device_kind:
  /// browser`), not a recovery kit: a kit replacing a kit is a reshare
  /// from a kit too, and never grants the publishing right.
  pub new_device_is_browser: bool,
}

/// The roles of an account's members for one member version, from the
/// server's registry: the browsers that may publish (active devices) and
/// the kits that can recover (`active`, or `revocation_pending` before
/// `revocation_at`). Together they are exactly the members.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MemberRoles {
  /// Active browser devices.
  pub browsers: Vec<PublicKey>,
  /// Recovery kits that can recover.
  pub kits: Vec<PublicKey>,
}

/// The server's records the publish check reads (U3, in the publish
/// transaction).
pub trait PublishRegistry {
  /// The roles of `account`'s members at `member_version` (the current
  /// one: an older version is not publishable).
  ///
  /// # Errors
  ///
  /// [`LookupError`](crate::reshare::LookupError) if the store cannot
  /// answer, or the version is not the current one.
  fn roles(
    &self,
    account: &[u8; 32],
    member_version: u64,
  ) -> core::result::Result<MemberRoles, crate::reshare::LookupError>;

  /// The facts of one enrollment, `None` if there is no such enrollment
  /// (or it never completed).
  ///
  /// # Errors
  ///
  /// [`LookupError`](crate::reshare::LookupError) if the store cannot
  /// answer.
  fn recovery(
    &self,
    enrollment_id: &[u8; 32],
  ) -> core::result::Result<Option<RecoveryFacts>, crate::reshare::LookupError>;
}

/// The registry's side of the grant rule (R1–R4 in [`authorize_author`]'s
/// list), for the server's [`TrustAnchor::check_publish`] only.
fn check_registry(grant: &RecoveryGrant, registry: &impl PublishRegistry) -> Result<()> {
  let e = &grant.evidence;
  for (ctx, pair) in [(&e.user, e.user_pair), (&e.signer, e.signer_pair)] {
    let facts = registry
      .recovery(&ctx.enrollment_id)
      .map_err(|_| Error::Lookup)?
      .ok_or(Error::Sync("no such recovery enrollment"))?;
    let matches = bool::from(facts.account.ct_eq(&grant.account))
      && facts.purpose == ctx.purpose
      && facts.source_device == grant.grantor
      && facts.source_pair == ctx.source_pair
      && facts.new_device == ctx.new_device_key
      && facts.result_pair == pair;
    if !matches {
      return Err(Error::Sync("the grant does not match the recovery"));
    }
    if !facts.new_device_is_browser {
      return Err(Error::Sync("the recovered device is not a browser"));
    }
    if !facts.result_active {
      return Err(Error::Sync("the recovered pair is not active"));
    }
    if !facts.source_could_recover_at_activation {
      return Err(Error::Sync("the kit could not recover at activation"));
    }
  }
  Ok(())
}

/// M1–M3: the new epoch's recipients are exactly the registry's members
/// of that version, its publishers exactly the active browsers, its
/// recoverers exactly the kits that can recover.
fn check_roles(
  account: &[u8; 32],
  member_version: u64,
  recipients: &[PublicKey],
  next: &Authority,
  registry: &impl PublishRegistry,
) -> Result<()> {
  let roles = registry
    .roles(account, member_version)
    .map_err(|_| Error::Lookup)?;
  let sorted = |keys: &[PublicKey]| {
    let mut v = keys.to_vec();
    v.sort_unstable_by_key(|k| k.to_bytes());
    v.dedup();
    v
  };
  let browsers = sorted(&roles.browsers);
  let kits = sorted(&roles.kits);
  if browsers.len() > MAX_BROWSERS || kits.len() > MAX_RECOVERERS {
    return Err(Error::Sync("the registry exceeds the account limits"));
  }
  let mut members = browsers.clone();
  members.extend_from_slice(&kits);
  let members = sorted(&members);
  if members != recipients {
    return Err(Error::Sync("the recipients are not the members"));
  }
  if next.publishers != browsers {
    return Err(Error::Sync("the publishers are not the active browsers"));
  }
  if next.recoverers != kits {
    return Err(Error::Sync(
      "the recoverers are not the kits that can recover",
    ));
  }
  Ok(())
}

/// Where a checkpoint's author got its right.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Authorization {
  /// A publisher of the previous checkpoint.
  Publisher,
  /// The device a recoverer of the previous checkpoint recovered.
  Granted(Box<RecoveryGrant>),
}

/// **The** rule for a checkpoint's author, shared by the writer
/// (`previous` unknown: `None`), every reader ([`TrustAnchor::open`],
/// [`TrustAnchor::follow`]) and the server's publish check
/// ([`TrustAnchor::check_publish`], which adds R1–R4 from its registry).
/// `next` is the checkpoint's own public lists and `recipients` its wraps'
/// recipients (= its members).
///
/// The conditions are listed once, in [`RecoveryGrant`]'s documentation.
#[allow(clippy::too_many_arguments, reason = "every input of the rule, named")]
fn authorize_author(
  account: &[u8; 32],
  epoch: u64,
  base: &SyncHead,
  author: PublicKey,
  previous: Option<&Authority>,
  next: &Authority,
  recipients: &[PublicKey],
  grant: Option<&RecoveryGrant>,
) -> Result<Authorization> {
  const BAD: Error = Error::Sync("checkpoint author is not trusted by this device");
  // A checkpoint either carries no grant and its author is a previous
  // publisher (P1), or carries a grant that must hold in full (an extra
  // grant is never ignored).
  let Some(g) = grant else {
    return if previous.is_none_or(|p| p.publishers.contains(&author)) {
      Ok(Authorization::Publisher)
    } else {
      Err(BAD)
    };
  };
  let g1 = bool::from(g.account.ct_eq(account)) && g.epoch == epoch && g.base == *base;
  let g2 = g.evidence.check_shape(account).is_ok();
  let g3 = g.grantee() == author;
  let (g4, g5) = previous.map_or((true, true), |p| {
    (
      p.recoverers.contains(&g.grantor),
      !p.recoverers.contains(&author),
    )
  });
  let g6 = next.publishers.contains(&author) && !next.recoverers.contains(&author);
  let g7 = !next.publishers.contains(&g.grantor) && !next.recoverers.contains(&g.grantor);
  let g8 = !recipients.contains(&g.grantor);
  if !(g1 && g2 && g3 && g4 && g5 && g6 && g7 && g8) {
    return Err(BAD);
  }
  g.check_signature().map_err(|_| BAD)?; // G9
  Ok(Authorization::Granted(Box::new(g.clone())))
}

impl RecoveryGrant {
  /// The device it lets publish.
  pub const fn grantee(&self) -> PublicKey {
    self.evidence.new_device()
  }

  /// The kit that signed it.
  pub const fn grantor(&self) -> PublicKey {
    self.grantor
  }

  /// The recovery it rests on.
  pub const fn evidence(&self) -> &RecoveryEvidence {
    &self.evidence
  }

  fn write_body(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.grantor.to_bytes());
    self.evidence.write(w)?;
    w.bytes(&self.sig);
    if let Some(repair) = &self.repair {
      repair.write(w)?;
    }
    Ok(())
  }

  fn read_body(
    r: &mut Reader<'_>,
    account: [u8; 32],
    epoch: u64,
    base: SyncHead,
    has_repair: bool,
  ) -> Result<Self> {
    Ok(Self {
      account,
      epoch,
      base,
      grantor: r.public_key()?,
      evidence: RecoveryEvidence::read(r)?,
      sig: r.array()?,
      repair: has_repair
        .then(|| repair::RepairGrant::read(r).map(Box::new))
        .transpose()?,
    })
  }

  fn digest(&self) -> Result<[u8; 32]> {
    let digest = grant_digest(
      &self.account,
      self.epoch,
      &self.base,
      self.grantor,
      &self.evidence,
    )?;
    let Some(repair) = &self.repair else {
      return Ok(digest);
    };
    let mut w = Writer::new(
      Kind::RecoveryGrant,
      HEADER_LEN + repair::REPAIR_GRANT_MAX_LEN,
    );
    repair.write(&mut w)?;
    Ok(point::tagged_hash(
      "rime/sync/v1/log-repair-grant",
      &[&digest, &w.finish()],
    ))
  }

  fn check_signature(&self) -> Result<()> {
    device_key::verify_digest(self.grantor, &self.digest()?, &self.sig)
      .map_err(|_| Error::Sync("recovery grant signature"))
  }
}

impl crate::wire::Wire for RecoveryGrant {
  const KIND: Kind = Kind::RecoveryGrant;
  const MAX_LEN: usize = HEADER_LEN + 32 + 8 + 8 + 32 + GRANT_MAX_LEN;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.account);
    w.u64(self.epoch);
    w.u64(self.base.seq);
    w.bytes(&self.base.hash.to_bytes());
    self.write_body(w)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let account: [u8; 32] = r.array()?;
    let epoch = r.u64()?;
    let seq = r.u64()?;
    let hash: [u8; 32] = r.array()?;
    let has_repair = r.remaining() > GRANT_BODY_LEN;
    Self::read_body(
      r,
      account,
      epoch,
      SyncHead {
        seq,
        hash: Hex32::from_bytes(&hash),
      },
      has_repair,
    )
  }
}

/// Unpadded base64url characters of `bytes` bytes.
const fn b64_len(bytes: usize) -> usize {
  (bytes * 4).div_ceil(3)
}

/// Bytes an unpadded base64url string of `chars` characters decodes to.
const fn decoded_len(chars: usize) -> usize {
  chars * 3 / 4
}

/// Unpadded base64url, the API's canonical form.
fn to_b64(bytes: &[u8]) -> Result<B64> {
  B64::try_from(URL_SAFE_NO_PAD.encode(bytes)).map_err(|_| Error::Encoding("base64url"))
}

/// Decodes a `B64` (canonical by construction) after a length bound.
fn from_b64(b64: &B64, max_bytes: usize) -> Result<Zeroizing<Vec<u8>>> {
  if b64.as_str().len() > b64_len(max_bytes) {
    return Err(Error::Sync("too long"));
  }
  URL_SAFE_NO_PAD
    .decode(b64.as_str())
    .map(Zeroizing::new)
    .map_err(|_| Error::Encoding("base64url"))
}

fn public_key(hex: &Hex32) -> Result<PublicKey> {
  PublicKey::from_bytes(hex.to_bytes())
}

/// One epoch's keys for one account. Zeroized on drop; not `Clone` (open
/// the wrap again to get another copy).
pub struct EpochKeys {
  account: [u8; 32],
  epoch: u64,
  enc: Zeroizing<[u8; 32]>,
  tag: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for EpochKeys {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("EpochKeys")
      .field("epoch", &self.epoch)
      .finish_non_exhaustive()
  }
}

impl EpochKeys {
  /// Fresh keys for `epoch` of `account` (the first device, or the device
  /// that publishes the next epoch).
  pub fn generate<R: RngCore + CryptoRng>(account: [u8; 32], epoch: u64, rng: &mut R) -> Self {
    let mut enc = Zeroizing::new([0u8; 32]);
    let mut tag = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(enc.as_mut_slice());
    rng.fill_bytes(tag.as_mut_slice());
    Self {
      account,
      epoch,
      enc,
      tag,
    }
  }

  /// The epoch.
  pub const fn epoch(&self) -> u64 {
    self.epoch
  }

  /// The account.
  pub const fn account(&self) -> [u8; 32] {
    self.account
  }

  /// A keyed hash of something that may happen only once, under this
  /// epoch's tag key: `HMAC-SHA256(tag key, "rime/sync/v1/tag" ‖ label ‖
  /// parts)`, each part length-prefixed. The server learns nothing from it
  /// but equality.
  pub fn unique_tag(&self, label: &str, parts: &[&[u8]]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(self.tag.as_slice())
      .unwrap_or_else(|_| unreachable!("HMAC takes any key length"));
    let mut put = |b: &[u8]| {
      let len = u32::try_from(b.len()).unwrap_or(u32::MAX);
      mac.update(&len.to_be_bytes());
      mac.update(b);
    };
    put(b"rime/sync/v1/tag");
    put(label.as_bytes());
    for part in parts {
      put(part);
    }
    mac.finalize().into_bytes().into()
  }

  /// `H_tag("req" ‖ client ‖ request id)`: one decision per request.
  pub fn request_tag(&self, client: PublicKey, request_id: &str) -> [u8; 32] {
    self.unique_tag("req", &[&client.to_bytes(), request_id.as_bytes()])
  }

  /// `H_tag("secret" ‖ secret)`: a bunker secret is consumed once.
  pub fn secret_tag(&self, secret: &[u8]) -> [u8; 32] {
    self.unique_tag("secret", &[secret])
  }

  /// `H_tag("retry" ‖ job)`: one successor per job that closed unanswered.
  pub fn retry_tag(&self, job_id: &[u8; 32]) -> [u8; 32] {
    self.unique_tag("retry", &[job_id])
  }

  fn derived(&self, label: &[u8], parts: &[&[u8]]) -> Result<Zeroizing<[u8; 32]>> {
    let hk = Hkdf::<Sha256>::from_prk(self.enc.as_slice()).map_err(|_| Error::Sync("prk"))?;
    let mut info = Vec::with_capacity(64 + 32 * parts.len());
    info.extend_from_slice(label);
    info.extend_from_slice(&self.account);
    info.extend_from_slice(&self.epoch.to_be_bytes());
    for part in parts {
      info.extend_from_slice(part);
    }
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(&info, key.as_mut_slice())
      .map_err(|_| Error::Sync("key derivation"))?;
    Ok(key)
  }
}

fn wrap_key(
  own: &DeviceKey,
  peer: PublicKey,
  account: &[u8; 32],
  epoch: u64,
  sender: PublicKey,
  recipient: PublicKey,
) -> Result<Zeroizing<[u8; 32]>> {
  // A device's own copy is a wrap to itself: the ECDH of a key with itself
  // is as secret as the key.
  let shared = own.ecdh_x(peer)?;
  let hk = Hkdf::<Sha256>::new(Some(b"rime/sync/v1/wrap"), shared.as_slice());
  let mut info = Vec::with_capacity(32 + 8 + 64);
  info.extend_from_slice(account);
  info.extend_from_slice(&epoch.to_be_bytes());
  info.extend_from_slice(&sender.to_bytes());
  info.extend_from_slice(&recipient.to_bytes());
  let mut key = Zeroizing::new([0u8; 32]);
  hk.expand(&info, key.as_mut_slice())
    .map_err(|_| Error::Sync("key derivation"))?;
  Ok(key)
}

/// Seals `keys` from `from` to the member `to`.
///
/// # Errors
///
/// Only on internal failures (encryption, encoding).
pub fn wrap_keys<R: RngCore + CryptoRng>(
  from: &DeviceKey,
  to: PublicKey,
  keys: &EpochKeys,
  rng: &mut R,
) -> Result<SyncKeyWrap> {
  let sender = from.public_key();
  let key = wrap_key(from, to, &keys.account, keys.epoch, sender, to)?;
  let mut plaintext = Zeroizing::new(Vec::with_capacity(WRAP_PLAINTEXT));
  plaintext.extend_from_slice(&keys.account);
  plaintext.extend_from_slice(&keys.epoch.to_be_bytes());
  plaintext.extend_from_slice(keys.enc.as_slice());
  plaintext.extend_from_slice(keys.tag.as_slice());
  let mut nonce = [0u8; 32];
  rng.fill_bytes(&mut nonce);
  let sealed = nip44::seal_raw(&key, &plaintext, &nonce).map_err(|_| Error::Sync("encryption"))?;
  let mut w = Writer::new(Kind::SyncKeyWrap, WRAP_LEN);
  w.bytes(&sealed);
  let bytes = w.finish();
  debug_assert!(bytes.len() <= MAX_WRAP_SEALED_BYTES);
  Ok(SyncKeyWrap {
    epoch: keys.epoch,
    recipient_key: device_key::key_hex(to),
    sender_key: device_key::key_hex(sender),
    sealed: to_b64(&bytes)?,
  })
}

/// Opens this device's wrap of an epoch of `account`.
///
/// # Errors
///
/// [`Error::Sync`] if the wrap is for another device, account or epoch, or
/// does not open (another sender, changed bytes).
pub fn open_wrap(own: &DeviceKey, account: &[u8; 32], wrap: &SyncKeyWrap) -> Result<EpochKeys> {
  const FAIL: Error = Error::Sync("wrap does not open");
  if public_key(&wrap.recipient_key)? != own.public_key() {
    return Err(Error::Sync("wrap is for another device"));
  }
  let sender = public_key(&wrap.sender_key)?;
  let bytes = from_b64(&wrap.sealed, WRAP_LEN)?;
  let mut r = Reader::open(&bytes, Kind::SyncKeyWrap, WRAP_LEN).map_err(|_| FAIL)?;
  let body = r.take(r.remaining()).map_err(|_| FAIL)?;
  let key = wrap_key(own, sender, account, wrap.epoch, sender, own.public_key())?;
  let plaintext = nip44::open_raw(&key, body).map_err(|_| FAIL)?;
  if plaintext.len() != WRAP_PLAINTEXT {
    return Err(FAIL);
  }
  let mut r = Reader::raw(plaintext.as_slice());
  let inner_account: [u8; 32] = r.array()?;
  let inner_epoch = r.u64()?;
  if !bool::from(inner_account.ct_eq(account)) || inner_epoch != wrap.epoch {
    return Err(FAIL);
  }
  let mut enc = Zeroizing::new([0u8; 32]);
  enc.copy_from_slice(r.take(32)?);
  let mut tag = Zeroizing::new([0u8; 32]);
  tag.copy_from_slice(r.take(32)?);
  Ok(EpochKeys {
    account: *account,
    epoch: wrap.epoch,
    enc,
    tag,
  })
}

/// The digest an author signs. Marked headers use their own signing domain
/// and append the rule ID to the original fixed layout.
pub fn header_digest(h: &SyncRecordHeader) -> [u8; 32] {
  let count = u32::try_from(h.unique_tags.len()).unwrap_or(u32::MAX);
  let tags: Vec<u8> = h.unique_tags.iter().flat_map(Hex32::to_bytes).collect();
  let fields: [&[u8]; 9] = [
    &h.account_id.to_bytes(),
    &h.seq.to_be_bytes(),
    &h.prev_hash.to_bytes(),
    &h.author_key.to_bytes(),
    &h.created_at.to_be_bytes(),
    &h.epoch.to_be_bytes(),
    &count.to_be_bytes(),
    &tags,
    &h.ciphertext_hash.to_bytes(),
  ];
  if let Some(id) = &h.rules_id {
    let id = id.to_bytes();
    let marked: Vec<_> = fields.into_iter().chain([id.as_slice()]).collect();
    point::tagged_hash("rime/sync/v2/header", &marked)
  } else {
    point::tagged_hash("rime/sync/v1/header", &fields)
  }
}

/// The header's hash in the chain (`prev_hash` of the next record, and
/// `SyncHead::hash`): `rime/sync/v1/header-hash` over the signed digest and
/// the signature.
pub fn header_hash(h: &SyncRecordHeader) -> [u8; 32] {
  point::tagged_hash(
    "rime/sync/v1/header-hash",
    &[&header_digest(h), &h.sig.to_bytes()],
  )
}

/// `ciphertext_hash` of an ordinary record: SHA-256 of the ciphertext bytes.
///
/// # Errors
///
/// Fails on a ciphertext longer than any record's.
pub fn ciphertext_hash(ciphertext: &B64) -> Result<[u8; 32]> {
  let bytes = from_b64(ciphertext, MAX_RECORD_CIPHERTEXT)?;
  Ok(Sha256::digest(bytes.as_slice()).into())
}

/// The server's check of a header (and every reader's): the author's
/// signature over [`header_digest`].
///
/// # Errors
///
/// [`Error::InvalidSignature`] (or a key error).
pub fn verify_header(h: &SyncRecordHeader) -> Result<()> {
  // The writer's bound, before the digest copies the tags.
  if h.unique_tags.len() > MAX_RECORD_TAGS {
    return Err(Error::Sync("too many tags"));
  }
  if h
    .rules_id
    .as_ref()
    .is_some_and(|id| known_sync_rules(id).is_none())
  {
    return Err(Error::Sync("unknown sync rules"));
  }
  device_key::verify_digest(
    public_key(&h.author_key)?,
    &header_digest(h),
    &h.sig.to_bytes(),
  )
}

fn sign_header<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  h: &mut SyncRecordHeader,
  rng: &mut R,
) -> Result<()> {
  let digest = header_digest(h);
  let sig = author.sign_digest(&DeviceKeyMessage::sync_header(digest), rng)?;
  h.sig = Hex64::from_bytes(&sig);
  Ok(())
}

/// The head after `h` (what the next record chains from).
pub fn head_of(h: &SyncRecordHeader) -> SyncHead {
  SyncHead {
    seq: h.seq,
    hash: Hex32::from_bytes(&header_hash(h)),
  }
}

/// What a device appends.
pub struct RecordDraft<'a> {
  /// The head it decided on (the record goes at `after.seq + 1`).
  pub after: &'a SyncHead,
  /// The author's clock.
  pub created_at: u64,
  /// Its unique tags (made with the same epoch's keys).
  pub unique_tags: Vec<[u8; 32]>,
  /// The content (the WebApp's encoding, opaque here).
  pub plaintext: &'a [u8],
}

impl std::fmt::Debug for RecordDraft<'_> {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("RecordDraft")
      .field("after", self.after)
      .field("tags", &self.unique_tags.len())
      .finish_non_exhaustive()
  }
}

fn record_place(author: PublicKey, seq: u64) -> Vec<u8> {
  let mut v = seq.to_be_bytes().to_vec();
  v.extend_from_slice(&author.to_bytes());
  v
}

/// Encrypts and signs a record for the current epoch.
///
/// # Errors
///
/// [`Error::Sync`] for an empty or too long plaintext, too many tags, or a
/// head at `u64::MAX`.
pub fn seal_record<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: &EpochKeys,
  draft: &RecordDraft<'_>,
  rng: &mut R,
) -> Result<SyncRecord> {
  seal_record_with_mark(author, keys, draft, None, rng)
}

/// Encrypts and signs a record with the current release's rule ID.
///
/// # Errors
///
/// As in [`seal_record`].
pub fn seal_marked_record<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: &EpochKeys,
  draft: &RecordDraft<'_>,
  rng: &mut R,
) -> Result<SyncRecord> {
  seal_record_with_mark(
    author,
    keys,
    draft,
    Some(current_sync_rules().rules_id.clone()),
    rng,
  )
}

fn seal_record_with_mark<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: &EpochKeys,
  draft: &RecordDraft<'_>,
  rules_id: Option<Hex32>,
  rng: &mut R,
) -> Result<SyncRecord> {
  if draft.plaintext.is_empty() || draft.plaintext.len() > MAX_RECORD_PLAINTEXT {
    return Err(Error::Sync("record length"));
  }
  if draft.unique_tags.len() > MAX_RECORD_TAGS {
    return Err(Error::Sync("too many tags"));
  }
  let seq = draft
    .after
    .seq
    .checked_add(1)
    .ok_or(Error::Sync("log is full"))?;
  let key = keys.derived(
    b"rime/sync/v1/record",
    &[&record_place(author.public_key(), seq)],
  )?;
  let mut nonce = [0u8; 32];
  rng.fill_bytes(&mut nonce);
  let sealed =
    nip44::seal_raw(&key, draft.plaintext, &nonce).map_err(|_| Error::Sync("encryption"))?;
  let mut w = Writer::new(Kind::SyncRecord, HEADER_LEN + sealed.len());
  w.bytes(&sealed);
  let ciphertext = w.finish();
  let mut header = SyncRecordHeader {
    account_id: Hex32::from_bytes(&keys.account),
    seq,
    prev_hash: draft.after.hash.clone(),
    author_key: device_key::key_hex(author.public_key()),
    created_at: draft.created_at,
    epoch: keys.epoch,
    unique_tags: draft.unique_tags.iter().map(Hex32::from_bytes).collect(),
    ciphertext_hash: Hex32::from_bytes(&Sha256::digest(ciphertext.as_slice()).into()),
    rules_id,
    sig: Hex64::from_bytes(&[0; 64]),
  };
  sign_header(author, &mut header, rng)?;
  Ok(SyncRecord {
    header,
    ciphertext: to_b64(&ciphertext)?,
  })
}

/// A record checked and decrypted.
pub struct OpenedRecord {
  /// Its position.
  pub seq: u64,
  /// Its author (a member of the epoch).
  pub author: PublicKey,
  /// The author's clock.
  pub created_at: u64,
  /// Its tags.
  pub unique_tags: Vec<[u8; 32]>,
  /// The content.
  pub plaintext: Zeroizing<Vec<u8>>,
  /// The head after it.
  pub head: SyncHead,
}

impl std::fmt::Debug for OpenedRecord {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("OpenedRecord")
      .field("seq", &self.seq)
      .field("author", &self.author)
      .finish_non_exhaustive()
  }
}

fn check_chain(after: &SyncHead, h: &SyncRecordHeader) -> Result<()> {
  if Some(h.seq) != after.seq.checked_add(1) || h.prev_hash != after.hash {
    return Err(Error::Sync("record does not follow the head"));
  }
  Ok(())
}

fn check_member(members: &[PublicKey], key: PublicKey) -> Result<()> {
  if members.contains(&key) {
    Ok(())
  } else {
    Err(Error::Sync("author is not a member of the epoch"))
  }
}

/// Checks a record read from the log right after `after` and decrypts it:
/// account, epoch, chain, author among `members` (the epoch's members, from
/// its checkpoint), ciphertext hash, the author's signature, and the
/// ciphertext under the record's own place. Nothing is returned unless
/// everything holds.
///
/// # Errors
///
/// [`Error::Sync`], [`Error::InvalidSignature`] on the first mismatch.
pub fn open_record(
  keys: &EpochKeys,
  after: &SyncHead,
  members: &[PublicKey],
  record: &SyncRecord,
) -> Result<OpenedRecord> {
  let h = &record.header;
  // Bounds first: the writer's limits, before anything is decoded or hashed.
  if h.unique_tags.len() > MAX_RECORD_TAGS
    || record.ciphertext.as_str().len() > b64_len(MAX_RECORD_CIPHERTEXT)
  {
    return Err(Error::Sync("record exceeds the limits"));
  }
  if !bool::from(h.account_id.to_bytes().ct_eq(&keys.account)) {
    return Err(Error::Sync("record is for another account"));
  }
  if h.epoch != keys.epoch {
    return Err(Error::Sync("record is of another epoch"));
  }
  check_chain(after, h)?;
  let author = public_key(&h.author_key)?;
  check_member(members, author)?;
  let ciphertext = from_b64(&record.ciphertext, MAX_RECORD_CIPHERTEXT)?;
  let hash: [u8; 32] = Sha256::digest(ciphertext.as_slice()).into();
  if !bool::from(hash.ct_eq(&h.ciphertext_hash.to_bytes())) {
    return Err(Error::Sync("ciphertext does not match its header"));
  }
  verify_header(h)?;
  let mut r = Reader::open(&ciphertext, Kind::SyncRecord, MAX_RECORD_CIPHERTEXT)?;
  let body = r.take(r.remaining())?;
  let key = keys.derived(b"rime/sync/v1/record", &[&record_place(author, h.seq)])?;
  let plaintext = nip44::open_raw(&key, body).map_err(|_| Error::Sync("record does not open"))?;
  Ok(OpenedRecord {
    seq: h.seq,
    author,
    created_at: h.created_at,
    unique_tags: h.unique_tags.iter().map(Hex32::to_bytes).collect(),
    plaintext,
    head: head_of(h),
  })
}

/// A provisional record a checkpoint carries over unresolved, at its
/// original position. Its content is wiped on drop and not shown by
/// `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct Provisional {
  /// Where the provisional record is in the log (possibly in an earlier
  /// epoch): a confirmation takes effect here, so a narrowing change after
  /// this position wins over it.
  pub origin_seq: u64,
  /// The job it belongs to (the confirmation names it).
  pub job_id: [u8; 32],
  /// The provisional record's content (the WebApp's encoding).
  pub content: Zeroizing<Vec<u8>>,
}

impl std::fmt::Debug for Provisional {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Provisional")
      .field("origin_seq", &self.origin_seq)
      .finish_non_exhaustive()
  }
}

/// What a checkpoint's author puts in besides the header block.
pub struct CheckpointDraft<'a> {
  /// The member set it is for (`rotation_required`'s `member_version`).
  pub member_version: u64,
  /// Every member's device key (the author included).
  pub members: &'a [PublicKey],
  /// The members that may publish the **next** epoch: the account's
  /// active browser devices (not recovery kits, which only read). Public
  /// in the checkpoint's data and signed with it, so that a reader that
  /// cannot open this epoch can still follow who may author the next
  /// ([`TrustAnchor::follow`]).
  pub publishers: &'a [PublicKey],
  /// The members that are recovery kits allowed to grant the publishing
  /// right to a device they recover ([`grant_recovery`]); may be empty.
  /// Public like `publishers`, disjoint from them.
  pub recoverers: &'a [PublicKey],
  /// The grant this checkpoint is published under, when its author is a
  /// device recovered by a kit and not one of the previous publishers.
  pub grant: Option<&'a RecoveryGrant>,
  /// The head it is taken at.
  pub base: &'a SyncHead,
  /// The publishing attempt (random, [`new_candidate`]).
  pub candidate: [u8; 32],
  /// The author's clock.
  pub created_at: u64,
  /// Unresolved provisional records, with their positions.
  pub provisional: &'a [Provisional],
  /// The complete state (the WebApp's encoding, opaque here).
  pub state: &'a [u8],
  /// The window's one-time tags, re-made with **the new epoch's** keys
  /// (the [`EpochKeys`] passed to [`seal_checkpoint`]: make them with its
  /// `request_tag`, `secret_tag`, `retry_tag` before sealing).
  pub carried_tags: &'a [[u8; 32]],
}

impl std::fmt::Debug for CheckpointDraft<'_> {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("CheckpointDraft")
      .field("member_version", &self.member_version)
      .field("members", &self.members.len())
      .field("publishers", &self.publishers.len())
      .field("recoverers", &self.recoverers.len())
      .field("grant", &self.grant.is_some())
      .field("base", self.base)
      .field("provisional", &self.provisional.len())
      .field("carried_tags", &self.carried_tags.len())
      .finish_non_exhaustive()
  }
}

/// A random candidate id.
pub fn new_candidate<R: RngCore + CryptoRng>(rng: &mut R) -> [u8; 32] {
  let mut c = [0u8; 32];
  rng.fill_bytes(&mut c);
  c
}

/// The decrypted checkpoint. `Debug` shows neither the state nor the
/// provisional records' content.
pub struct CheckpointBody {
  /// The author's `wraps_root` of the epoch's wraps.
  pub wraps_root: [u8; 32],
  /// The member set.
  pub member_version: u64,
  /// Every member's device key, sorted.
  pub members: Vec<PublicKey>,
  /// Unresolved provisional records.
  pub provisional: Vec<Provisional>,
  /// The state.
  pub state: Zeroizing<Vec<u8>>,
}

impl std::fmt::Debug for CheckpointBody {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("CheckpointBody")
      .field("member_version", &self.member_version)
      .field("members", &self.members)
      .field("provisional", &self.provisional)
      .finish_non_exhaustive()
  }
}

/// The exact length of a body (header included), with checked sums: the
/// writer refuses a body over [`MAX_CHECKPOINT_PLAINTEXT`] before it
/// allocates anything.
fn body_len(members: usize, provisional: &[Provisional], state: usize, pad: u32) -> Result<usize> {
  const TOO_LARGE: Error = Error::Sync("checkpoint too large");
  let mut len = HEADER_LEN + 32 + 8 + 2 + 2 + 8 + 8;
  let add = |len: usize, n: usize| len.checked_add(n).ok_or(TOO_LARGE);
  len = add(len, members.checked_mul(32).ok_or(TOO_LARGE)?)?;
  for p in provisional {
    len = add(len, 8 + 32 + 2 + p.content.len())?;
  }
  len = add(len, state)?;
  len = add(len, usize::try_from(pad).map_err(|_| TOO_LARGE)?)?;
  if len > MAX_CHECKPOINT_PLAINTEXT {
    return Err(TOO_LARGE);
  }
  Ok(len)
}

fn write_body(
  w: &mut Writer,
  wraps_root: &[u8; 32],
  member_version: u64,
  members: &[PublicKey],
  provisional: &[Provisional],
  state: &[u8],
  pad: u32,
) -> Result<()> {
  w.bytes(wraps_root);
  w.u64(member_version);
  w.u16(u16::try_from(members.len()).map_err(|_| Error::Sync("too many members"))?);
  for m in members {
    w.bytes(&m.to_bytes());
  }
  w.u16(u16::try_from(provisional.len()).map_err(|_| Error::Sync("too many provisional"))?);
  for p in provisional {
    w.u64(p.origin_seq);
    w.bytes(&p.job_id);
    w.blob(&p.content)?;
  }
  w.u64(u64::try_from(state.len()).map_err(|_| Error::Sync("state too long"))?);
  w.bytes(state);
  w.u64(u64::from(pad));
  w.bytes(&vec![
    0;
    usize::try_from(pad).map_err(|_| Error::Sync("pad"))?
  ]);
  Ok(())
}

fn read_body(bytes: &[u8]) -> Result<CheckpointBody> {
  let mut r = Reader::open(bytes, Kind::CheckpointBody, MAX_CHECKPOINT_PLAINTEXT)?;
  let wraps_root: [u8; 32] = r.array()?;
  let member_version = r.u64()?;
  let count = usize::from(r.u16()?);
  if count == 0 || count > MAX_MEMBERS || r.remaining() < count * 32 {
    return Err(Error::Sync("member list"));
  }
  let mut members = Vec::with_capacity(count);
  for _ in 0..count {
    members.push(r.public_key()?);
  }
  if !members
    .windows(2)
    .all(|w| w[0].to_bytes() < w[1].to_bytes())
  {
    return Err(Error::Sync("member list is not sorted and unique"));
  }
  let count = usize::from(r.u16()?);
  if count > MAX_PROVISIONAL || r.remaining() < count * (8 + 32 + 2) {
    return Err(Error::Sync("provisional list"));
  }
  let mut provisional = Vec::with_capacity(count);
  for _ in 0..count {
    provisional.push(Provisional {
      origin_seq: r.u64()?,
      job_id: r.array()?,
      content: Zeroizing::new(r.blob(MAX_PROVISIONAL_BYTES)?.to_vec()),
    });
  }
  let state_len = usize::try_from(r.u64()?).map_err(|_| Error::Sync("state length"))?;
  let state = Zeroizing::new(r.take(state_len)?.to_vec());
  let pad = usize::try_from(r.u64()?).map_err(|_| Error::Sync("pad"))?;
  if r.take(pad)?.iter().any(|&b| b != 0) {
    return Err(Error::Sync("padding is not zero"));
  }
  r.finish()?;
  Ok(CheckpointBody {
    wraps_root,
    member_version,
    members,
    provisional,
    state,
  })
}

/// Everything a device publishes for a new epoch: stage `parts` and `wraps`
/// under the candidate, then publish ([`SealedCheckpoint::publish`]).
#[derive(Debug)]
pub struct SealedCheckpoint {
  /// The new epoch's keys (the author keeps using them).
  pub keys: EpochKeys,
  /// The signed checkpoint header (`ciphertext_hash` = `parts_root`).
  pub header: SyncRecordHeader,
  /// The parts, in index order.
  pub parts: Vec<EpochPart>,
  /// One wrap per member.
  pub wraps: Vec<SyncKeyWrap>,
  /// `rime_api::parts_root` of the parts.
  pub parts_root: [u8; 32],
  /// `rime_api::wraps_root` of the wraps.
  pub wraps_root: [u8; 32],
  member_version: u64,
  base: SyncHead,
  candidate: CandidateId,
  authority: Authority,
}

impl SealedCheckpoint {
  /// The author's trust anchor after publishing this checkpoint.
  pub fn anchor(&self) -> TrustAnchor {
    TrustAnchor {
      account: self.keys.account,
      epoch: self.keys.epoch,
      head: head_of(&self.header),
      authority: self.authority.clone(),
    }
  }

  /// The fixed-size publish request.
  pub fn publish(&self, op_id: [u8; 32]) -> PublishEpoch {
    PublishEpoch {
      op_id: Hex32::from_bytes(&op_id),
      epoch: self.keys.epoch,
      member_version: self.member_version,
      base: self.base.clone(),
      candidate: self.candidate.clone(),
      part_count: u32::try_from(self.parts.len()).unwrap_or(u32::MAX),
      parts_root: Hex32::from_bytes(&self.parts_root),
      wrap_count: u32::try_from(self.wraps.len()).unwrap_or(u32::MAX),
      wraps_root: Hex32::from_bytes(&self.wraps_root),
      checkpoint: self.header.clone(),
    }
  }
}

fn checkpoint_place(author: PublicKey, seq: u64, candidate: &[u8; 32]) -> Vec<u8> {
  let mut v = record_place(author, seq);
  v.extend_from_slice(candidate);
  v
}

/// Makes the checkpoint of the next epoch, whose fresh keys are `keys`
/// (`EpochKeys::generate(account, epoch, rng)`), sealed to exactly
/// `draft.members`, by `author` (a member). Two steps on purpose: the
/// carried-over tags must be made with `keys` (`draft.carried_tags`), so
/// that the same request arriving in the new epoch collides with them.
///
/// # Errors
///
/// [`Error::Sync`] if the author is not a member, there are too many
/// members, provisional records, tags or bytes for one checkpoint.
#[allow(clippy::too_many_lines, reason = "one construction, step by step")]
pub fn seal_checkpoint<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: EpochKeys,
  draft: &CheckpointDraft<'_>,
  rng: &mut R,
) -> Result<SealedCheckpoint> {
  seal_inner(author, keys, draft, CheckpointMark::Legacy, true, rng)
}

/// Seals a regular checkpoint with the current release's rule ID.
///
/// # Errors
///
/// As in [`seal_checkpoint`].
pub fn seal_marked_checkpoint<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: EpochKeys,
  draft: &CheckpointDraft<'_>,
  rng: &mut R,
) -> Result<SealedCheckpoint> {
  seal_inner(author, keys, draft, CheckpointMark::Current, true, rng)
}

/// Seals the granted repair state and its salt in the next checkpoint.
///
/// # Errors
///
/// As in [`seal_checkpoint`], or for a mismatched repair grant or state.
pub fn seal_repair_checkpoint<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: EpochKeys,
  draft: &CheckpointDraft<'_>,
  salt: &[u8; 32],
  rng: &mut R,
) -> Result<SealedCheckpoint> {
  seal_inner(author, keys, draft, CheckpointMark::Repair(salt), true, rng)
}

/// TEST ONLY: a writer that skips the grant rule, to model a misbehaving
/// author whose candidate readers and the server must refuse.
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) fn seal_checkpoint_unchecked_for_tests<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: EpochKeys,
  draft: &CheckpointDraft<'_>,
  rng: &mut R,
) -> Result<SealedCheckpoint> {
  seal_inner(author, keys, draft, CheckpointMark::Legacy, false, rng)
}

#[derive(Clone, Copy)]
enum CheckpointMark<'a> {
  Legacy,
  Current,
  Repair(&'a [u8; 32]),
}

#[allow(clippy::too_many_lines, reason = "one construction, step by step")]
fn seal_inner<R: RngCore + CryptoRng>(
  author: &DeviceKey,
  keys: EpochKeys,
  draft: &CheckpointDraft<'_>,
  mark: CheckpointMark<'_>,
  check_grant: bool,
  rng: &mut R,
) -> Result<SealedCheckpoint> {
  let (account, epoch) = (keys.account, keys.epoch);
  let mut members = draft.members.to_vec();
  members.sort_unstable_by_key(|k| k.to_bytes());
  members.dedup();
  if members.is_empty() || members.len() > MAX_MEMBERS {
    return Err(Error::Sync("member count"));
  }
  check_member(&members, author.public_key())?;
  let publishers = normalized_keys(draft.publishers, 1, MAX_PUBLISHERS)?;
  let recoverers = normalized_keys(draft.recoverers, 0, MAX_RECOVERERS)?;
  if publishers
    .iter()
    .chain(&recoverers)
    .any(|p| !members.contains(p))
  {
    return Err(Error::Sync("a publisher or recoverer is not a member"));
  }
  if publishers.iter().any(|p| recoverers.contains(p)) {
    return Err(Error::Sync("a recoverer cannot publish"));
  }
  // The grant rule, as far as the writer knows it (not the previous
  // checkpoint): the same function the readers and the server use.
  if check_grant && draft.grant.is_some() {
    authorize_author(
      &account,
      epoch,
      draft.base,
      author.public_key(),
      None,
      &Authority {
        publishers: publishers.clone(),
        recoverers: recoverers.clone(),
      },
      &members,
      draft.grant,
    )
    .map_err(|_| Error::Sync("the grant is not for this checkpoint"))?;
  }
  let rules_id =
    (!matches!(mark, CheckpointMark::Legacy)).then(|| current_sync_rules().rules_id.clone());
  let repair = draft.grant.and_then(|grant| grant.repair.as_deref());
  let repair_state = match (mark, repair) {
    (CheckpointMark::Repair(salt), Some(repair)) => {
      repair.check_public(
        draft.base,
        rules_id.as_ref(),
        draft.member_version,
        &Authority {
          publishers: publishers.clone(),
          recoverers: recoverers.clone(),
        },
        &members,
      )?;
      if !draft.provisional.is_empty() {
        return Err(Error::Sync(
          "repair checkpoint contains unresolved provisional records",
        ));
      }
      repair.check_state(salt, draft.state)?;
      let mut state = Zeroizing::new(Vec::with_capacity(salt.len() + draft.state.len()));
      state.extend_from_slice(salt);
      state.extend_from_slice(draft.state);
      Some(state)
    }
    (CheckpointMark::Repair(_), None) | (_, Some(_)) => {
      return Err(Error::Sync(
        "repair grant and capsule salt must be used together",
      ));
    }
    (_, None) => None,
  };
  let state = repair_state.as_deref().map_or(draft.state, Vec::as_slice);
  if draft.provisional.len() > MAX_PROVISIONAL
    || draft
      .provisional
      .iter()
      .any(|p| p.content.len() > MAX_PROVISIONAL_BYTES)
  {
    return Err(Error::Sync("too many or too long provisional records"));
  }
  let seq = draft
    .base
    .seq
    .checked_add(1)
    .ok_or(Error::Sync("log is full"))?;
  if draft.carried_tags.len() > MAX_EPOCH_PARTS as usize * MAX_EPOCH_PART_TAGS {
    return Err(Error::Sync("too many carried tags"));
  }
  // Fails early, before anything is encrypted, if the body cannot fit.
  let len = body_len(members.len(), draft.provisional, state.len(), 0)?;
  let wraps = members
    .iter()
    .map(|m| wrap_keys(author, *m, &keys, rng))
    .collect::<Result<Vec<_>>>()?;
  let root = wraps_root(&wraps);

  let tag_parts = draft.carried_tags.len().div_ceil(MAX_EPOCH_PART_TAGS);
  let encrypt = |pad: u32, rng: &mut R| -> Result<Zeroizing<Vec<u8>>> {
    let body_len = body_len(members.len(), draft.provisional, state.len(), pad)?;
    let mut w = Writer::new(Kind::CheckpointBody, body_len);
    write_body(
      &mut w,
      &root,
      draft.member_version,
      &members,
      draft.provisional,
      state,
      pad,
    )?;
    let body = w.finish();
    if body.len() != body_len {
      return Err(Error::Sync("checkpoint body length"));
    }
    let key = keys.derived(
      b"rime/sync/v1/checkpoint",
      &[&checkpoint_place(
        author.public_key(),
        seq,
        &draft.candidate,
      )],
    )?;
    let mut nonce = [0u8; 32];
    rng.fill_bytes(&mut nonce);
    let sealed = nip44::seal_raw(&key, &body, &nonce).map_err(|_| Error::Sync("encryption"))?;
    let mut w = Writer::new(
      Kind::CheckpointData,
      HEADER_LEN
        + 4
        + 32 * (publishers.len() + recoverers.len())
        + 32
        + 1
        + GRANT_MAX_LEN
        + sealed.len(),
    );
    write_keys(&mut w, &publishers)?;
    write_keys(&mut w, &recoverers)?;
    // The author's wraps root, in the signed public part: a reader that
    // cannot open the body still checks the wraps it fetched against it.
    w.bytes(&root);
    match draft.grant {
      Some(g) => {
        w.u8(if g.repair.is_some() { 2 } else { 1 });
        g.write_body(&mut w)?;
      }
      None => w.u8(0),
    }
    w.bytes(&sealed);
    let ciphertext = w.finish();
    // The reader's bound is the same number.
    if ciphertext.len() > max_checkpoint_ciphertext() {
      return Err(Error::Sync("checkpoint too large"));
    }
    Ok(ciphertext)
  };
  // Every part needs data: when the tags need more parts than the
  // ciphertext has bytes, pad the body (NIP-44's own padding may absorb
  // some of it, so grow until it fits; each round adds at least one byte).
  // The short and extended encrypted length prefixes differ by four bytes.
  // Fill the bucket that straddles the prefix change with authenticated
  // inner padding so the public ciphertext size reveals only the bucket.
  let extended = nip44::EXTENDED_PREFIX_THRESHOLD;
  let mut pad = if len < extended
    && nip44::padded_len(u64::try_from(len).map_err(|_| Error::Sync("pad"))?)
      == u64::try_from(extended).map_err(|_| Error::Sync("pad"))?
  {
    u32::try_from(extended - len).map_err(|_| Error::Sync("pad"))?
  } else {
    0
  };
  let mut ciphertext = encrypt(pad, rng)?;
  while ciphertext.len() < tag_parts {
    let missing = u32::try_from(tag_parts - ciphertext.len()).map_err(|_| Error::Sync("pad"))?;
    pad = pad.checked_add(missing).ok_or(Error::Sync("pad"))?;
    ciphertext = encrypt(pad, rng)?;
  }
  let part_count = ciphertext
    .len()
    .div_ceil(MAX_EPOCH_PART_BYTES)
    .max(tag_parts)
    .max(1);
  let total = u32::try_from(part_count).map_err(|_| Error::Sync("too many parts"))?;
  if total > MAX_EPOCH_PARTS {
    return Err(Error::Sync("too many parts"));
  }
  let candidate = Hex32::from_bytes(&draft.candidate);
  // Even split: the first `len % n` parts get one byte more. Every part
  // has data (`len >= n`) and at most MAX_EPOCH_PART_BYTES.
  let (base_len, longer) = (ciphertext.len() / part_count, ciphertext.len() % part_count);
  let mut parts = Vec::with_capacity(part_count);
  let mut tags = draft.carried_tags.chunks(MAX_EPOCH_PART_TAGS);
  let mut rest: &[u8] = &ciphertext;
  for index in 0..part_count {
    let (data, tail) = rest.split_at(base_len + usize::from(index < longer));
    rest = tail;
    parts.push(EpochPart {
      epoch,
      member_version: draft.member_version,
      base: draft.base.clone(),
      candidate: candidate.clone(),
      index: u32::try_from(index).map_err(|_| Error::Sync("too many parts"))?,
      total,
      data: to_b64(data)?,
      unique_tags: tags
        .next()
        .unwrap_or_default()
        .iter()
        .map(Hex32::from_bytes)
        .collect(),
    });
  }
  if !rest.is_empty() || tags.next().is_some() {
    return Err(Error::Sync("could not split the checkpoint"));
  }
  let digests: Vec<[u8; 32]> = parts.iter().map(part_digest).collect();
  let parts_root = parts_root(&digests);
  let mut header = SyncRecordHeader {
    account_id: Hex32::from_bytes(&account),
    seq,
    prev_hash: draft.base.hash.clone(),
    author_key: device_key::key_hex(author.public_key()),
    created_at: draft.created_at,
    epoch,
    unique_tags: Vec::new(),
    ciphertext_hash: Hex32::from_bytes(&parts_root),
    rules_id,
    sig: Hex64::from_bytes(&[0; 64]),
  };
  sign_header(author, &mut header, rng)?;
  Ok(SealedCheckpoint {
    keys,
    header,
    parts,
    wraps,
    parts_root,
    wraps_root: root,
    member_version: draft.member_version,
    base: draft.base.clone(),
    candidate,
    authority: Authority {
      publishers,
      recoverers,
    },
  })
}

/// Bounds to check on the server's `CheckpointInfo` **before** fetching
/// parts and wraps (the counts are only the server's claim until
/// [`open_checkpoint`]).
///
/// # Errors
///
/// [`Error::Sync`] for a part count outside `1..=MAX_EPOCH_PARTS` or a wrap
/// count outside `1..=MAX_MEMBERS` (an epoch's members, below the API's
/// `MAX_EPOCH_WRAPS`).
pub fn check_checkpoint_info(info: &CheckpointInfo) -> Result<()> {
  if !(1..=MAX_EPOCH_PARTS).contains(&info.part_count)
    || !(1..=MAX_MEMBERS).contains(&usize::try_from(info.wrap_count).unwrap_or(usize::MAX))
  {
    return Err(Error::Sync("checkpoint counts out of range"));
  }
  Ok(())
}

/// A checkpoint checked and decrypted by a reader.
#[derive(Debug)]
pub struct OpenedCheckpoint {
  /// The epoch's keys, from this device's wrap.
  pub keys: EpochKeys,
  /// The author.
  pub author: PublicKey,
  /// The decrypted body (members, provisional records, state).
  pub body: CheckpointBody,
  /// The carried-over tags (the parts' tags, in order).
  pub carried_tags: Vec<[u8; 32]>,
  /// The head after the checkpoint.
  pub head: SyncHead,
  /// Who may publish the next epoch, as this checkpoint's author set it.
  pub publishers: Vec<PublicKey>,
  /// The trust anchor after this checkpoint (keep it, for the next one).
  pub anchor: TrustAnchor,
}

/// What a reader trusts **outside** the checkpoint, to decide whether the
/// checkpoint's author may set the state and whether it continues this
/// device's own log. Without it, a checkpoint only proves that its author
/// signed it consistently; the author and its member list come from the
/// same candidate.
#[derive(Clone, Copy, Debug)]
pub struct CheckpointTrust<'a> {
  /// Device keys whose checkpoint this device accepts as authors (the
  /// previous checkpoint's publishers). Readers should not assemble this
  /// themselves: a [`TrustAnchor`] carries it from the last verified
  /// checkpoint, and [`TrustAnchor::open`] uses it.
  pub authors: &'a [PublicKey],
  /// Recovery kits whose [`RecoveryGrant`] makes another key an author
  /// (the previous checkpoint's recoverers).
  pub recoverers: &'a [PublicKey],
  /// The head this device has verified up to, if it has a log: the
  /// checkpoint must be taken exactly there (a stale or replayed
  /// candidate is refused). `None` for a reader starting from this
  /// checkpoint.
  pub known_head: Option<&'a SyncHead>,
}

/// How the checkpoint's base must relate to what the reader knows.
#[derive(Clone, Copy)]
enum BaseRule<'a> {
  Any,
  Exactly(&'a SyncHead),
}

fn check_base(rule: BaseRule<'_>, base: &SyncHead) -> Result<()> {
  let ok = match rule {
    BaseRule::Any => true,
    BaseRule::Exactly(known) => base == known,
  };
  if ok {
    Ok(())
  } else {
    Err(Error::Sync(
      "checkpoint does not continue this device's log",
    ))
  }
}

/// A checkpoint's public facts, checked without the epoch's keys.
struct PublicCheckpoint {
  author: PublicKey,
  authority: Authority,
  authorization: Authorization,
  /// The parts' data, joined (the publisher list, then the ciphertext).
  data: Zeroizing<Vec<u8>>,
  /// Where the sealed body starts in `data`.
  sealed_at: usize,
}

/// The parts' data joined (after the size checks of [`check_public`]).
fn join_parts(info: &CheckpointInfo, parts: &[EpochPart]) -> Result<(Zeroizing<Vec<u8>>, usize)> {
  if u32::try_from(parts.len()).ok() != Some(info.part_count) {
    return Err(Error::Sync("counts differ from the checkpoint info"));
  }
  let mut total = 0usize;
  for part in parts {
    let chars = part.data.as_str().len();
    if part.unique_tags.len() > MAX_EPOCH_PART_TAGS || chars > b64_len(MAX_EPOCH_PART_BYTES) {
      return Err(Error::Sync("part exceeds the limits"));
    }
    total = total.saturating_add(decoded_len(chars));
  }
  if total > max_checkpoint_ciphertext() {
    return Err(Error::Sync("checkpoint exceeds the limits"));
  }
  let mut data = Zeroizing::new(Vec::with_capacity(total));
  for part in parts {
    data.extend_from_slice(&from_b64(&part.data, MAX_EPOCH_PART_BYTES)?);
  }
  Ok((data, total))
}

type PublicLists = (
  Vec<PublicKey>,
  Vec<PublicKey>,
  [u8; 32],
  Option<RecoveryGrant>,
);

/// The public lists and the grant at the start of a checkpoint's data.
fn read_public(
  r: &mut Reader<'_>,
  account: &[u8; 32],
  info: &CheckpointInfo,
) -> Result<PublicLists> {
  let publishers = read_keys(r, 1, MAX_PUBLISHERS)?;
  let recoverers = read_keys(r, 0, MAX_RECOVERERS)?;
  if publishers.iter().any(|p| recoverers.contains(p)) {
    return Err(Error::Sync("a recoverer cannot publish"));
  }
  let wraps_root: [u8; 32] = r.array()?;
  let grant = match r.u8()? {
    0 => None,
    kind @ (1 | 2) => Some(RecoveryGrant::read_body(
      r,
      *account,
      info.epoch,
      info.base.clone(),
      kind == 2,
    )?),
    _ => return Err(Error::Sync("unknown checkpoint grant kind")),
  };
  Ok((publishers, recoverers, wraps_root, grant))
}

/// Sizes, the parts against the signed header, the account, the author
/// among `authors`, the signature, and the public publisher list.
fn check_public(
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  previous: Option<&Authority>,
  base: BaseRule<'_>,
  (recipients, fetched_root): (&[PublicKey], &[u8; 32]),
) -> Result<PublicCheckpoint> {
  // Sizes first.
  check_checkpoint_info(info)?;
  if u32::try_from(parts.len()).ok() != Some(info.part_count) {
    return Err(Error::Sync("counts differ from the checkpoint info"));
  }
  let mut total = 0usize;
  for part in parts {
    let chars = part.data.as_str().len();
    if part.unique_tags.len() > MAX_EPOCH_PART_TAGS || chars > b64_len(MAX_EPOCH_PART_BYTES) {
      return Err(Error::Sync("part exceeds the limits"));
    }
    total = total.saturating_add(decoded_len(chars));
  }
  if total > max_checkpoint_ciphertext() {
    return Err(Error::Sync("checkpoint exceeds the limits"));
  }
  // Where it continues this device's log, and who may author it.
  check_base(base, &info.base)?;
  verify_checkpoint(header, info, parts).map_err(|_| Error::Sync("parts do not match"))?;
  if !bool::from(header.account_id.to_bytes().ct_eq(account)) {
    return Err(Error::Sync("checkpoint is for another account"));
  }
  let author = public_key(&header.author_key)?;
  let (data, _) = join_parts(info, parts)?;
  let mut r = Reader::open(&data, Kind::CheckpointData, max_checkpoint_ciphertext())?;
  let (publishers, recoverers, signed_root, grant) = read_public(&mut r, account, info)?;
  // The fetched wraps are the ones the author sealed (W1): their root is
  // the signed one, not only the server's claim.
  if !bool::from(signed_root.ct_eq(fetched_root)) {
    return Err(Error::Sync("wraps differ from the author's"));
  }
  let sealed_at = data.len() - r.remaining();
  let next = Authority {
    publishers,
    recoverers,
  };
  // The author and the public lists are members (wrap recipients).
  if !recipients.contains(&author) {
    return Err(Error::Sync("the author is not a member"));
  }
  if next
    .publishers
    .iter()
    .chain(&next.recoverers)
    .any(|p| !recipients.contains(p))
  {
    return Err(Error::Sync("a publisher or recoverer is not a member"));
  }
  let authorization = authorize_author(
    account,
    info.epoch,
    &info.base,
    author,
    previous,
    &next,
    recipients,
    grant.as_ref(),
  )?;
  if let Some(repair) = grant.as_ref().and_then(|g| g.repair.as_deref()) {
    repair.check_public(
      &info.base,
      header.rules_id.as_ref(),
      info.member_version,
      &next,
      recipients,
    )?;
  }
  verify_header(header)?;
  Ok(PublicCheckpoint {
    author,
    authority: next,
    authorization,
    data,
    sealed_at,
  })
}

/// Checks and opens a checkpoint read back from the log, with only what
/// the read API returns (4.4.5 "読み取りと検証"): (1)
/// `rime_api::verify_checkpoint` on the parts; (2) the header's account and
/// signature; (3) this device's wrap, sealed by the author for this epoch,
/// opened; (4) the parts' data decrypted under the checkpoint's place; (5)
/// the body's `wraps_root`, member version and member keys equal to those
/// of the fetched wraps (exactly one per member, all by the author, this
/// epoch) and to the server's `CheckpointInfo`, this device among the
/// members, the public publishers among them; and (6) the author among
/// `trust.authors` and the base equal to `trust.known_head` when there is
/// one. Sizes are checked before any digest, signature or decoding.
///
/// Most readers should not build `trust` themselves but keep a
/// [`TrustAnchor`] and call [`TrustAnchor::open`]: it says who may author
/// the next checkpoint, whichever active device that is.
///
/// # Errors
///
/// [`Error::Sync`], [`Error::InvalidSignature`] on the first mismatch.
pub fn open_checkpoint(
  own: &DeviceKey,
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  wraps: &[SyncKeyWrap],
  trust: &CheckpointTrust<'_>,
) -> Result<OpenedCheckpoint> {
  let base = trust.known_head.map_or(BaseRule::Any, BaseRule::Exactly);
  open_with(
    own,
    account,
    header,
    info,
    parts,
    wraps,
    &Authority {
      publishers: trust.authors.to_vec(),
      recoverers: trust.recoverers.to_vec(),
    },
    base,
  )
}

/// The wraps against the info and the header (before any decoding): the
/// count and sizes, this epoch, all sealed by the header's author, one per
/// recipient, and their root the server's. Returns the sorted recipients
/// and the root.
fn check_wraps(
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  wraps: &[SyncKeyWrap],
) -> Result<(Vec<PublicKey>, [u8; 32])> {
  check_checkpoint_info(info)?;
  if u32::try_from(wraps.len()).ok() != Some(info.wrap_count) {
    return Err(Error::Sync("counts differ from the checkpoint info"));
  }
  if wraps.len() > MAX_MEMBERS {
    return Err(Error::Sync("more wraps than an epoch has members"));
  }
  if wraps
    .iter()
    .any(|w| w.sealed.as_str().len() > b64_len(MAX_WRAP_SEALED_BYTES))
  {
    return Err(Error::Sync("wrap exceeds the limits"));
  }
  let author = public_key(&header.author_key)?;
  let mut recipients = Vec::with_capacity(wraps.len());
  for wrap in wraps {
    if wrap.epoch != info.epoch || public_key(&wrap.sender_key)? != author {
      return Err(Error::Sync("wrap is not the author's for this epoch"));
    }
    recipients.push(public_key(&wrap.recipient_key)?);
  }
  recipients.sort_unstable_by_key(|k| k.to_bytes());
  if recipients.windows(2).any(|w| w[0] == w[1]) {
    return Err(Error::Sync("two wraps for one member"));
  }
  let root = wraps_root(wraps);
  if !bool::from(root.ct_eq(&info.wraps_root.to_bytes())) {
    return Err(Error::Sync("wraps do not match the server's root"));
  }
  Ok((recipients, root))
}

#[allow(clippy::too_many_arguments, reason = "the reader's inputs, all needed")]
fn open_with(
  own: &DeviceKey,
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  wraps: &[SyncKeyWrap],
  previous: &Authority,
  base: BaseRule<'_>,
) -> Result<OpenedCheckpoint> {
  let (recipients, fetched_root) = check_wraps(header, info, wraps)?;
  let public = check_public(
    account,
    header,
    info,
    parts,
    Some(previous),
    base,
    (&recipients, &fetched_root),
  )?;
  if let Authorization::Granted(grant) = &public.authorization
    && grant.repair.is_some()
  {
    return Err(Error::Sync(
      "repair checkpoint needs independently verified repair evidence",
    ));
  }
  open_body(
    own,
    account,
    header,
    info,
    parts,
    wraps,
    public,
    &recipients,
    &fetched_root,
  )
}

#[allow(
  clippy::too_many_arguments,
  reason = "public evidence already validated and shared by both readers"
)]
fn open_body(
  own: &DeviceKey,
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  wraps: &[SyncKeyWrap],
  public: PublicCheckpoint,
  recipients: &[PublicKey],
  fetched_root: &[u8; 32],
) -> Result<OpenedCheckpoint> {
  let author = public.author;
  let own_wrap = wraps
    .iter()
    .find(|w| w.recipient_key.to_bytes() == own.public_key().to_bytes())
    .ok_or(Error::Sync("no wrap for this device"))?;
  let keys = open_wrap(own, account, own_wrap)?;
  let key = keys.derived(
    b"rime/sync/v1/checkpoint",
    &[&checkpoint_place(
      author,
      header.seq,
      &info.candidate.to_bytes(),
    )],
  )?;
  let plaintext = nip44::open_raw(&key, &public.data[public.sealed_at..])
    .map_err(|_| Error::Sync("checkpoint does not open"))?;
  let mut body = read_body(&plaintext)?;
  if let Authorization::Granted(grant) = &public.authorization
    && let Some(repair) = &grant.repair
  {
    let (salt, state) = body
      .state
      .split_first_chunk::<32>()
      .ok_or(Error::Sync("missing repair salt"))?;
    repair.check_state(salt, state)?;
    if !body.provisional.is_empty() {
      return Err(Error::Sync(
        "repair checkpoint contains unresolved provisional records",
      ));
    }
    body.state = Zeroizing::new(state.to_vec());
  }
  if !bool::from(body.wraps_root.ct_eq(fetched_root))
    || body.member_version != info.member_version
    || body.members != recipients
  {
    return Err(Error::Sync(
      "the author's members differ from the fetched wraps",
    ));
  }
  check_member(&body.members, own.public_key())?;
  check_member(&body.members, author)?;
  if public
    .authority
    .publishers
    .iter()
    .chain(&public.authority.recoverers)
    .any(|p| !body.members.contains(p))
  {
    return Err(Error::Sync("a publisher or recoverer is not a member"));
  }
  let carried_tags = parts
    .iter()
    .flat_map(|p| p.unique_tags.iter().map(Hex32::to_bytes))
    .collect();
  let head = head_of(header);
  Ok(OpenedCheckpoint {
    anchor: TrustAnchor {
      account: *account,
      epoch: info.epoch,
      head: head.clone(),
      authority: public.authority.clone(),
    },
    keys,
    author,
    body,
    carried_tags,
    head,
    publishers: public.authority.publishers,
  })
}

/// Where a device's trust in the permission log stands: the last
/// checkpoint it verified (epoch and head) and the devices that may author
/// the next one. It is how a reader authenticates a checkpoint's author
/// without trusting the server's answer, whichever active device published
/// it (`docs/rime-core-u1.md` 7).
///
/// Where an anchor comes from, never from the server:
///
/// - the first device: [`TrustAnchor::first`] with its own key (it publishes
///   the first epoch);
/// - a device that publishes: [`SealedCheckpoint::anchor`];
/// - a device that reads: [`OpenedCheckpoint::anchor`] or
///   [`TrustAnchor::follow`];
/// - a new device or a recovery kit: the old device's anchor, sealed with
///   its `ForNewDevice` in the pairing box ([`crate::channel::seal_bundle`],
///   authenticated by the QR code's secret; [`crate::channel::OpenedBundle::anchor`]).
///   A kit keeps it in its file.
///
/// From an anchor, the reader walks the log in order: the ordinary records
/// of the epoch with [`TrustAnchor::extend`] (headers only: chain and
/// signatures), then the next checkpoint (epoch + 1, taken at exactly the
/// extended head) with [`TrustAnchor::open`] for an epoch it is a member of
/// or [`TrustAnchor::follow`] (public data only) for one it is not (an
/// epoch published before it joined). Each checkpoint must be authored by
/// a publisher of the previous one, or by the device a recoverer of the
/// previous one recovered and granted ([`RecoveryGrant`], after every
/// browser was lost). A key that only reads (a kit) or a device removed
/// from the publishers is never accepted as an author, a skipped
/// checkpoint is refused, and a checkpoint on another history than the
/// one the reader verified is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustAnchor {
  account: [u8; 32],
  epoch: u64,
  head: SyncHead,
  authority: Authority,
}

const ANCHOR_MAX_LEN: usize =
  HEADER_LEN + 32 + 8 + 8 + 32 + PUBLISHERS_MAX_LEN + RECOVERERS_MAX_LEN;

impl TrustAnchor {
  /// The first device's anchor, before the first epoch: the empty log, and
  /// itself as the only publisher.
  pub fn first(account: [u8; 32], device: PublicKey) -> Self {
    Self {
      account,
      epoch: 0,
      head: SyncHead {
        seq: 0,
        hash: Hex32::from_bytes(&[0; 32]),
      },
      authority: Authority {
        publishers: vec![device],
        recoverers: Vec::new(),
      },
    }
  }

  /// The account.
  pub const fn account(&self) -> [u8; 32] {
    self.account
  }

  /// The epoch of the last verified checkpoint (0 before the first).
  pub const fn epoch(&self) -> u64 {
    self.epoch
  }

  /// The last verified head: after the last checkpoint, or after the
  /// records [`TrustAnchor::extend`] verified since.
  pub const fn head(&self) -> &SyncHead {
    &self.head
  }

  /// Who may author the next checkpoint.
  pub fn publishers(&self) -> &[PublicKey] {
    &self.authority.publishers
  }

  /// Which recovery kits may grant the right to author it.
  pub fn recoverers(&self) -> &[PublicKey] {
    &self.authority.recoverers
  }

  /// Moves the anchor's head over ordinary records of its epoch, in order,
  /// from the read API's headers (no keys needed): each one the next
  /// `seq`, chained by `prev_hash` to the head before it, of this account
  /// and epoch, within the writer's tag limit, and signed by its author
  /// (one of `members` when the reader knows them, e.g. from the
  /// checkpoint it opened). The next checkpoint must then be taken at
  /// exactly the new head, so a checkpoint on another history is refused.
  ///
  /// # Errors
  ///
  /// [`Error::Sync`], [`Error::InvalidSignature`] on the first mismatch.
  pub fn extend(
    &self,
    headers: &[SyncRecordHeader],
    members: Option<&[PublicKey]>,
  ) -> Result<Self> {
    let mut head = self.head.clone();
    for h in headers {
      if !bool::from(h.account_id.to_bytes().ct_eq(&self.account)) || h.epoch != self.epoch {
        return Err(Error::Sync("record is not of this anchor's epoch"));
      }
      check_chain(&head, h)?;
      if let Some(members) = members {
        check_member(members, public_key(&h.author_key)?)?;
      }
      verify_header(h)?;
      head = head_of(h);
    }
    Ok(Self {
      head,
      ..self.clone()
    })
  }

  fn check_next(&self, info: &CheckpointInfo) -> Result<()> {
    if Some(info.epoch) != self.epoch.checked_add(1) {
      return Err(Error::Sync("checkpoint is not the next epoch"));
    }
    Ok(())
  }

  /// Follows a checkpoint this device cannot open (it is not a member of
  /// that epoch) from its public data and its wraps (`GET
  /// /v1/sync/checkpoints/{seq}/wraps`, which it cannot open): the next
  /// epoch, taken at exactly this anchor's head (extend it over the records
  /// in between first), the wraps, and the author rule of
  /// [`RecoveryGrant`], with a valid signature over all parts. The
  /// registry's facts about a grant (R1–R4) are the server's
  /// ([`TrustAnchor::check_publish`]). Returns the next anchor.
  ///
  /// # Errors
  ///
  /// [`Error::Sync`], [`Error::InvalidSignature`] on the first mismatch.
  pub fn follow(
    &self,
    header: &SyncRecordHeader,
    info: &CheckpointInfo,
    parts: &[EpochPart],
    wraps: &[SyncKeyWrap],
  ) -> Result<Self> {
    self.check_next(info)?;
    let (recipients, fetched_root) = check_wraps(header, info, wraps)?;
    let public = check_public(
      &self.account,
      header,
      info,
      parts,
      Some(&self.authority),
      BaseRule::Exactly(&self.head),
      (&recipients, &fetched_root),
    )?;
    if let Authorization::Granted(grant) = &public.authorization
      && grant.repair.is_some()
    {
      return Err(Error::Sync(
        "repair checkpoint needs independently verified repair evidence",
      ));
    }
    Ok(Self {
      account: self.account,
      epoch: info.epoch,
      head: head_of(header),
      authority: public.authority,
    })
  }

  /// The server's publish check (`POST /v1/sync/epochs`, U3), on the
  /// candidate it is about to publish, in the publish transaction: the same
  /// checks as a reader's [`TrustAnchor::follow`] (the next epoch, at the
  /// server's current `head`, the parts against the signed header, the
  /// wraps, and the author rule of [`RecoveryGrant`]), plus, when the
  /// author holds a grant, the registry's facts about the recovery (R1–R4).
  /// `self` is the anchor the server keeps for the account: `first` with
  /// the account's creator, then each result of this function. Returns the
  /// next anchor, to keep once the publication commits.
  ///
  /// # Errors
  ///
  /// As [`TrustAnchor::follow`]; [`Error::Sync`] / [`Error::Lookup`] for a
  /// grant the registry does not back.
  pub fn check_publish(
    &self,
    head: &SyncHead,
    header: &SyncRecordHeader,
    info: &CheckpointInfo,
    parts: &[EpochPart],
    wraps: &[SyncKeyWrap],
    registry: &impl PublishRegistry,
  ) -> Result<Self> {
    self.check_next(info)?;
    let (recipients, fetched_root) = check_wraps(header, info, wraps)?;
    let public = check_public(
      &self.account,
      header,
      info,
      parts,
      Some(&self.authority),
      BaseRule::Exactly(head),
      (&recipients, &fetched_root),
    )?;
    if let Authorization::Granted(grant) = &public.authorization {
      if grant.repair.is_some() {
        return Err(Error::Sync("repair grant requires the repair publish gate"));
      }
      check_registry(grant, registry)?;
    }
    check_roles(
      &self.account,
      info.member_version,
      &recipients,
      &public.authority,
      registry,
    )?;
    Ok(Self {
      account: self.account,
      epoch: info.epoch,
      head: head_of(header),
      authority: public.authority,
    })
  }

  /// Opens the next checkpoint (an epoch this device is a member of) as
  /// [`open_checkpoint`] does, with the author among this anchor's
  /// publishers (or granted by one of its recoverers) and the base exactly
  /// its head. The result carries the next anchor
  /// ([`OpenedCheckpoint::anchor`]).
  ///
  /// # Errors
  ///
  /// As [`open_checkpoint`]; [`Error::Sync`] for a checkpoint that is not
  /// the next epoch.
  pub fn open(
    &self,
    own: &DeviceKey,
    header: &SyncRecordHeader,
    info: &CheckpointInfo,
    parts: &[EpochPart],
    wraps: &[SyncKeyWrap],
  ) -> Result<OpenedCheckpoint> {
    self.check_next(info)?;
    open_with(
      own,
      &self.account,
      header,
      info,
      parts,
      wraps,
      &self.authority,
      BaseRule::Exactly(&self.head),
    )
  }
}

impl crate::wire::Wire for TrustAnchor {
  const KIND: Kind = Kind::TrustAnchor;
  const MAX_LEN: usize = ANCHOR_MAX_LEN;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.account);
    w.u64(self.epoch);
    w.u64(self.head.seq);
    w.bytes(&self.head.hash.to_bytes());
    write_keys(w, &self.authority.publishers)?;
    write_keys(w, &self.authority.recoverers)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let account: [u8; 32] = r.array()?;
    let epoch = r.u64()?;
    let seq = r.u64()?;
    let hash: [u8; 32] = r.array()?;
    Ok(Self {
      account,
      epoch,
      head: SyncHead {
        seq,
        hash: Hex32::from_bytes(&hash),
      },
      authority: Authority {
        publishers: read_keys(r, 1, MAX_PUBLISHERS)?,
        recoverers: read_keys(r, 0, MAX_RECOVERERS)?,
      },
    })
  }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "tests/sync_open_vector.rs"]
mod open_vector;
