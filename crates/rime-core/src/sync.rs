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
use crate::share::PublicKey;
use crate::wire::{HEADER_LEN, Kind, Reader, Writer};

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
/// Most publishers of one epoch (the account's active browser devices).
pub const MAX_PUBLISHERS: usize = 128;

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
  HEADER_LEN + PUBLISHERS_MAX_LEN + nip44::sealed_len(MAX_CHECKPOINT_PLAINTEXT)
}

/// The public publisher list at the start of a checkpoint's data.
const PUBLISHERS_MAX_LEN: usize = 2 + 32 * MAX_PUBLISHERS;

/// Sorted, unique, non-empty, at most [`MAX_PUBLISHERS`].
fn normalized_publishers(publishers: &[PublicKey]) -> Result<Vec<PublicKey>> {
  if publishers.is_empty() || publishers.len() > MAX_PUBLISHERS {
    return Err(Error::Sync("publisher count"));
  }
  let mut out = publishers.to_vec();
  out.sort_unstable_by_key(|k| k.to_bytes());
  out.dedup();
  Ok(out)
}

fn read_publishers(r: &mut Reader<'_>) -> Result<Vec<PublicKey>> {
  let count = usize::from(r.u16()?);
  if count == 0 || count > MAX_PUBLISHERS || r.remaining() < count * 32 {
    return Err(Error::Sync("publisher list"));
  }
  let mut out = Vec::with_capacity(count);
  for _ in 0..count {
    out.push(r.public_key()?);
  }
  if !out.windows(2).all(|w| w[0].to_bytes() < w[1].to_bytes()) {
    return Err(Error::Sync("publisher list is not sorted and unique"));
  }
  Ok(out)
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

/// The digest an author signs: `rime/sync/v1/header` over account, seq,
/// previous hash, author, time, epoch, the tag count and tags, and the
/// ciphertext hash (every field but the signature).
pub fn header_digest(h: &SyncRecordHeader) -> [u8; 32] {
  let count = u32::try_from(h.unique_tags.len()).unwrap_or(u32::MAX);
  let tags: Vec<u8> = h.unique_tags.iter().flat_map(Hex32::to_bytes).collect();
  point::tagged_hash(
    "rime/sync/v1/header",
    &[
      &h.account_id.to_bytes(),
      &h.seq.to_be_bytes(),
      &h.prev_hash.to_bytes(),
      &h.author_key.to_bytes(),
      &h.created_at.to_be_bytes(),
      &h.epoch.to_be_bytes(),
      &count.to_be_bytes(),
      &tags,
      &h.ciphertext_hash.to_bytes(),
    ],
  )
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
  if count == 0 || count > MAX_EPOCH_WRAPS as usize || r.remaining() < count * 32 {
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
  publishers: Vec<PublicKey>,
}

impl SealedCheckpoint {
  /// The author's trust anchor after publishing this checkpoint.
  pub fn anchor(&self) -> TrustAnchor {
    TrustAnchor {
      account: self.keys.account,
      epoch: self.keys.epoch,
      head: head_of(&self.header),
      publishers: self.publishers.clone(),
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
  let (account, epoch) = (keys.account, keys.epoch);
  let mut members = draft.members.to_vec();
  members.sort_unstable_by_key(|k| k.to_bytes());
  members.dedup();
  if members.is_empty() || members.len() > MAX_EPOCH_WRAPS as usize {
    return Err(Error::Sync("member count"));
  }
  check_member(&members, author.public_key())?;
  let publishers = normalized_publishers(draft.publishers)?;
  if publishers.iter().any(|p| !members.contains(p)) {
    return Err(Error::Sync("a publisher is not a member"));
  }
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
  body_len(members.len(), draft.provisional, draft.state.len(), 0)?;
  let wraps = members
    .iter()
    .map(|m| wrap_keys(author, *m, &keys, rng))
    .collect::<Result<Vec<_>>>()?;
  let root = wraps_root(&wraps);

  let tag_parts = draft.carried_tags.len().div_ceil(MAX_EPOCH_PART_TAGS);
  let encrypt = |pad: u32, rng: &mut R| -> Result<Zeroizing<Vec<u8>>> {
    let body_len = body_len(members.len(), draft.provisional, draft.state.len(), pad)?;
    let mut w = Writer::new(Kind::CheckpointBody, body_len);
    write_body(
      &mut w,
      &root,
      draft.member_version,
      &members,
      draft.provisional,
      draft.state,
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
      HEADER_LEN + 2 + 32 * publishers.len() + sealed.len(),
    );
    w.u16(u16::try_from(publishers.len()).map_err(|_| Error::Sync("publisher count"))?);
    for p in &publishers {
      w.bytes(&p.to_bytes());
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
  let mut pad = 0u32;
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
    publishers,
  })
}

/// Bounds to check on the server's `CheckpointInfo` **before** fetching
/// parts and wraps (the counts are only the server's claim until
/// [`open_checkpoint`]).
///
/// # Errors
///
/// [`Error::Sync`] for a part count outside `1..=MAX_EPOCH_PARTS` or a wrap
/// count outside `1..=MAX_EPOCH_WRAPS`.
pub fn check_checkpoint_info(info: &CheckpointInfo) -> Result<()> {
  if !(1..=MAX_EPOCH_PARTS).contains(&info.part_count)
    || !(1..=MAX_EPOCH_WRAPS).contains(&info.wrap_count)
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
  /// Device keys whose checkpoint this device accepts: the members of the
  /// previous epoch from this device's own verified log. A reader without
  /// that history uses what it learned outside the server's answer: a new
  /// device the sender of its pairing boxes (`channel::OpenedBundle::sender`,
  /// authenticated by the QR code's secret), a recovery kit the key of the
  /// device that made it (written in the kit file), the first device its
  /// own key.
  pub authors: &'a [PublicKey],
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
  AtOrAfter(&'a SyncHead),
}

fn check_base(rule: BaseRule<'_>, base: &SyncHead) -> Result<()> {
  let ok = match rule {
    BaseRule::Any => true,
    BaseRule::Exactly(known) => base == known,
    BaseRule::AtOrAfter(known) => {
      base.seq > known.seq || (base.seq == known.seq && base.hash == known.hash)
    }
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
  publishers: Vec<PublicKey>,
  /// The parts' data, joined (the publisher list, then the ciphertext).
  data: Zeroizing<Vec<u8>>,
  /// Where the sealed body starts in `data`.
  sealed_at: usize,
}

/// Sizes, the parts against the signed header, the account, the author
/// among `authors`, the signature, and the public publisher list.
fn check_public(
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  authors: &[PublicKey],
  base: BaseRule<'_>,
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
  if !authors.contains(&author) {
    return Err(Error::Sync(
      "checkpoint author is not trusted by this device",
    ));
  }
  verify_header(header)?;
  let mut data = Zeroizing::new(Vec::with_capacity(total));
  for part in parts {
    data.extend_from_slice(&from_b64(&part.data, MAX_EPOCH_PART_BYTES)?);
  }
  let mut r = Reader::open(&data, Kind::CheckpointData, max_checkpoint_ciphertext())?;
  let publishers = read_publishers(&mut r)?;
  let sealed_at = data.len() - r.remaining();
  Ok(PublicCheckpoint {
    author,
    publishers,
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
    trust.authors,
    base,
  )
}

#[allow(clippy::too_many_arguments, reason = "the reader's inputs, all needed")]
fn open_with(
  own: &DeviceKey,
  account: &[u8; 32],
  header: &SyncRecordHeader,
  info: &CheckpointInfo,
  parts: &[EpochPart],
  wraps: &[SyncKeyWrap],
  authors: &[PublicKey],
  base: BaseRule<'_>,
) -> Result<OpenedCheckpoint> {
  if u32::try_from(wraps.len()).ok() != Some(info.wrap_count) {
    return Err(Error::Sync("counts differ from the checkpoint info"));
  }
  if wraps
    .iter()
    .any(|w| w.sealed.as_str().len() > b64_len(MAX_WRAP_SEALED_BYTES))
  {
    return Err(Error::Sync("wrap exceeds the limits"));
  }
  let public = check_public(account, header, info, parts, authors, base)?;
  let author = public.author;
  // The wraps: one per recipient, this epoch, all sealed by the author.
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
  let fetched_root = wraps_root(wraps);
  if !bool::from(fetched_root.ct_eq(&info.wraps_root.to_bytes())) {
    return Err(Error::Sync("wraps do not match the server's root"));
  }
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
  let body = read_body(&plaintext)?;
  if !bool::from(body.wraps_root.ct_eq(&fetched_root))
    || body.member_version != info.member_version
    || body.members != recipients
  {
    return Err(Error::Sync(
      "the author's members differ from the fetched wraps",
    ));
  }
  check_member(&body.members, own.public_key())?;
  check_member(&body.members, author)?;
  if public.publishers.iter().any(|p| !body.members.contains(p)) {
    return Err(Error::Sync("a publisher is not a member"));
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
      publishers: public.publishers.clone(),
    },
    keys,
    author,
    body,
    carried_tags,
    head,
    publishers: public.publishers,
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
/// From an anchor, the reader walks every checkpoint after it in order
/// (epoch + 1 each time): [`TrustAnchor::open`] for an epoch it is a member
/// of, [`TrustAnchor::follow`] (public data only) for one it is not (an
/// epoch published before it joined). Each checkpoint must be authored by
/// a publisher of the previous one, so a key that only reads (a kit) or a
/// device removed from the publishers is never accepted as an author, and
/// a skipped checkpoint is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustAnchor {
  account: [u8; 32],
  epoch: u64,
  head: SyncHead,
  publishers: Vec<PublicKey>,
}

const ANCHOR_MAX_LEN: usize = HEADER_LEN + 32 + 8 + 8 + 32 + PUBLISHERS_MAX_LEN;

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
      publishers: vec![device],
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

  /// The head after the last verified checkpoint.
  pub const fn head(&self) -> &SyncHead {
    &self.head
  }

  /// Who may author the next checkpoint.
  pub fn publishers(&self) -> &[PublicKey] {
    &self.publishers
  }

  fn check_next(&self, info: &CheckpointInfo) -> Result<()> {
    if Some(info.epoch) != self.epoch.checked_add(1) {
      return Err(Error::Sync("checkpoint is not the next epoch"));
    }
    Ok(())
  }

  /// Follows a checkpoint this device cannot open (it is not a member of
  /// that epoch) from its public data only: the next epoch, taken at or
  /// after this anchor's head, by one of its publishers, with a valid
  /// signature over all parts. Returns the next anchor.
  ///
  /// # Errors
  ///
  /// [`Error::Sync`], [`Error::InvalidSignature`] on the first mismatch.
  pub fn follow(
    &self,
    header: &SyncRecordHeader,
    info: &CheckpointInfo,
    parts: &[EpochPart],
  ) -> Result<Self> {
    self.check_next(info)?;
    let public = check_public(
      &self.account,
      header,
      info,
      parts,
      &self.publishers,
      BaseRule::AtOrAfter(&self.head),
    )?;
    Ok(Self {
      account: self.account,
      epoch: info.epoch,
      head: head_of(header),
      publishers: public.publishers,
    })
  }

  /// Opens the next checkpoint (an epoch this device is a member of) as
  /// [`open_checkpoint`] does, with the author among this anchor's
  /// publishers and the base at or after its head. The result carries the
  /// next anchor ([`OpenedCheckpoint::anchor`]).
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
      &self.publishers,
      BaseRule::AtOrAfter(&self.head),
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
    w.u16(u16::try_from(self.publishers.len()).map_err(|_| Error::Sync("publisher count"))?);
    for p in &self.publishers {
      w.bytes(&p.to_bytes());
    }
    Ok(())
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
      publishers: read_publishers(r)?,
    })
  }
}
