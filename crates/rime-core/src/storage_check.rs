//! Storage check: before the server activates a new pair, the new device
//! shows that the share it **stored** (read back from its storage, not the
//! copy still in memory) works with the server's pending share.
//!
//! **REVIEW: own construction (small), on top of FROST signing.**
//!
//! Flow, for an enrollment the server holds as pending (a reshare,
//! [`crate::reshare`], or the first pair of an imported key,
//! [`crate::import`]):
//!
//! 1. server → device: [`StorageChallenge`] from
//!    [`ServerEnrollment::storage_challenge`]: the server's FROST nonce
//!    commitment for a test signature, bound to the enrollment. The server
//!    keeps the nonce in the pending record (one outstanding challenge; a new
//!    challenge replaces the old one), or, when records and nonces live in
//!    separate tables, gets it in its storage form instead
//!    ([`ServerEnrollment::issue_storage_challenge`], answered with
//!    [`ServerEnrollment::activate_with`]; see [`crate::persist`]).
//! 2. device: [`store_and_respond`] with its share and its [`ShareStore`].
//!    It writes the share (`PairShare::export_secret`) through the store,
//!    fails unless the write succeeded, drops the exported bytes, reads the
//!    share back from the same store and answers **only with the read-back
//!    copy**: it decodes it with the normal import (every consistency check,
//!    the expected purpose and group key), checks that it is the pair being
//!    enrolled, and returns a [`StorageCheck`]: a proof of knowledge of the
//!    device share bound to the enrollment, and the device's FROST signature
//!    share over the check message. There is no public way to answer from
//!    raw bytes.
//! 3. server: [`ServerEnrollment::activate`] verifies the proof, signs the
//!    check message with its pending share, aggregates and verifies the
//!    BIP-340 signature under the group key. Only then does it ask the
//!    registry and prepare the activation (see [`ServerEnrollment`]).
//!
//! The check message is
//! `tagged_hash("rime/storage-check/v1/message", purpose, ctx digest,
//! group key, result pair)`. It is computed by both sides from the
//! enrollment; no caller can pass a message in, so this is not a "sign any
//! hash" entry point. It is not a Nostr event id (that would need a SHA-256
//! preimage of the form `[0,...]`). The server's signature share and the
//! aggregate signature never leave the server, so the device never holds a
//! complete signature. The server could keep one (it has both shares), but
//! it is a BIP-340 signature by A over a Rime-specific tagged hash: not an
//! event, and not a message of any other protocol unless SHA-256 is broken.
//!
//! The signing functions for the check are crate-private; there is no
//! public way to sign a 32-byte hash:
//!
//! ```compile_fail
//! let _ = rime_core::sign::sign_check;
//! ```
//!
//! [`ServerEnrollment`]: crate::reshare::ServerEnrollment
//! [`ServerEnrollment::storage_challenge`]: crate::reshare::ServerEnrollment::storage_challenge
//! [`ServerEnrollment::activate`]: crate::reshare::ServerEnrollment::activate
//! [`ServerEnrollment::issue_storage_challenge`]: crate::reshare::ServerEnrollment::issue_storage_challenge
//! [`ServerEnrollment::activate_with`]: crate::reshare::ServerEnrollment::activate_with

use dleq::DLEqProof;
use flexible_transcript::{RecommendedTranscript, Transcript};
use k256::ProjectivePoint;
use rand_core::{CryptoRng, RngCore};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::share::{KeyPurpose, PairId, PairShare, PublicKey, Role};
use crate::sign::{self, Commitment, Nonce, SignatureShare};

/// What a storage check is bound to: one enrollment (a reshare or an
/// import). Public; get it from
/// [`EnrollmentContext::binding`](crate::reshare::EnrollmentContext::binding)
/// or [`ImportContext::binding`](crate::import::ImportContext::binding).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EnrollmentBinding {
  ctx_digest: [u8; 32],
  purpose: KeyPurpose,
  group_key: PublicKey,
  enrollment_id: [u8; 32],
}

impl EnrollmentBinding {
  pub(crate) const fn new(
    ctx_digest: [u8; 32],
    purpose: KeyPurpose,
    group_key: PublicKey,
    enrollment_id: [u8; 32],
  ) -> Self {
    Self {
      ctx_digest,
      purpose,
      group_key,
      enrollment_id,
    }
  }

  /// A or B.
  pub const fn purpose(&self) -> KeyPurpose {
    self.purpose
  }

  /// The group key.
  pub const fn group_key(&self) -> PublicKey {
    self.group_key
  }

  /// The one-time enrollment id.
  pub const fn enrollment_id(&self) -> [u8; 32] {
    self.enrollment_id
  }

  pub(crate) const fn ctx_digest(&self) -> &[u8; 32] {
    &self.ctx_digest
  }

  fn same_enrollment(&self, ctx_digest: &[u8; 32]) -> bool {
    bool::from(self.ctx_digest.ct_eq(ctx_digest))
  }
}

/// The only message a storage check signs. Only this module can build one,
/// so the crate-private signing functions in `sign` cannot be pointed at an
/// arbitrary hash.
pub(crate) struct CheckMessage([u8; 32]);

impl CheckMessage {
  fn new(binding: &EnrollmentBinding, result_pair: PairId) -> Self {
    Self(point::tagged_hash(
      "rime/storage-check/v1/message",
      &[
        binding.purpose.label(),
        &binding.ctx_digest,
        &binding.group_key.to_bytes(),
        &result_pair.to_bytes(),
      ],
    ))
  }

  pub(crate) const fn as_bytes(&self) -> &[u8; 32] {
    &self.0
  }
}

/// Server → device (public): the server's nonce commitment for one test
/// signature of one enrollment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageChallenge {
  pub(crate) challenge_id: [u8; 32],
  pub(crate) ctx_digest: [u8; 32],
  pub(crate) result_pair: PairId,
  pub(crate) server: Commitment,
}

impl StorageChallenge {
  /// Which challenge this is (chosen by the server; the answer carries it
  /// back, and a persisted nonce is bound to it).
  pub const fn challenge_id(&self) -> [u8; 32] {
    self.challenge_id
  }

  /// The pair being enrolled (the device's stored share must be this pair's).
  pub const fn pair_id(&self) -> PairId {
    self.result_pair
  }
}

/// Proof of knowledge of the device share, bound to the enrollment (serai
/// `dleq` with one generator, i.e. a Schnorr proof).
#[derive(Clone, Debug)]
pub(crate) struct Confirmation {
  pub(crate) ctx_digest: [u8; 32],
  pub(crate) device_share: ProjectivePoint,
  pub(crate) proof: DLEqProof<ProjectivePoint>,
}

/// Device → server (public): made from the stored share. Can be resent as is
/// (e.g. the answer was lost); a pending record accepts it only once, for the
/// outstanding challenge.
#[derive(Clone, Debug)]
pub struct StorageCheck {
  pub(crate) challenge: StorageChallenge,
  pub(crate) confirmation: Confirmation,
  pub(crate) device: Commitment,
  pub(crate) share: SignatureShare,
}

impl StorageCheck {
  /// The challenge id this check answers.
  pub const fn challenge_id(&self) -> [u8; 32] {
    self.challenge.challenge_id
  }

  /// Whether this check answers exactly `challenge` (id, enrollment, pair
  /// and the server's commitment). The server compares the decoded answer
  /// with its **current** challenge before it takes the nonce out (T1 of
  /// `docs/architecture.md` 4.1), so an answer that names the current id but
  /// carries an older challenge never consumes the current nonce.
  pub fn answers(&self, challenge: &StorageChallenge) -> bool {
    self.challenge == *challenge
  }
}

/// The server's one-time nonce for an outstanding challenge. Not `Clone`.
pub(crate) struct ServerCheckNonce {
  pub(crate) nonce: Nonce,
  pub(crate) commitment: Commitment,
}

impl std::fmt::Debug for ServerCheckNonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("ServerCheckNonce(<redacted>)")
  }
}

fn pok_transcript(
  ctx_digest: &[u8; 32],
  device_share: &ProjectivePoint,
) -> Result<RecommendedTranscript> {
  let mut t = RecommendedTranscript::new(b"rime/storage-check/v1/pok");
  t.append_message(b"context", ctx_digest);
  t.append_message(b"device_share", point::encode_point(device_share)?);
  Ok(t)
}

fn prove<R: RngCore + CryptoRng>(
  share: &PairShare,
  ctx_digest: &[u8; 32],
  rng: &mut R,
) -> Result<Confirmation> {
  let device_share = share.verifying_point(Role::Device)?;
  let secret = share.secret_scalar()?;
  let proof = DLEqProof::prove(
    rng,
    &mut pok_transcript(ctx_digest, &device_share)?,
    &[ProjectivePoint::GENERATOR],
    &secret,
  );
  Ok(Confirmation {
    ctx_digest: *ctx_digest,
    device_share,
    proof,
  })
}

/// Checks the proof of knowledge against an enrollment: context, expected
/// device share, proof (same transcript in every state).
pub(crate) fn verify_confirmation(
  ctx_digest: &[u8; 32],
  expected_device_share: &ProjectivePoint,
  confirmation: &Confirmation,
) -> Result<()> {
  if !bool::from(ctx_digest.ct_eq(&confirmation.ctx_digest)) {
    return Err(Error::Check("proof belongs to another enrollment"));
  }
  if confirmation.device_share != *expected_device_share {
    return Err(Error::Check(
      "not the device share this enrollment produced",
    ));
  }
  confirmation
    .proof
    .verify(
      &mut pok_transcript(ctx_digest, &confirmation.device_share)?,
      &[ProjectivePoint::GENERATOR],
      &[confirmation.device_share],
    )
    .map_err(|_| Error::InvalidProof)
}

/// The device's storage for its shares (`IndexedDB` in the WebApp).
/// [`store_and_respond`] writes through it and answers the check only with
/// what it reads back.
///
/// Slots are keyed by the pair: every call names the [`PairId`] of the share
/// it is about, and an implementation must map each pair id to its own slot
/// (e.g. use the id's bytes as the key) and never let one pair's write land
/// in another pair's slot. The core also reads the slot before every write
/// and writes only into an empty slot or over this pair's own valid share,
/// so a store that maps ids wrongly fails instead of overwriting anything
/// (another pair's share, or damaged bytes someone might still recover).
/// The core never deletes anything: clearing leftovers (an interrupted
/// write, damaged bytes) is the storage layer's job, with an atomic
/// compare-and-delete (see `docs/nsec-import.md`).
///
/// Implementations must report a write as successful only once it is
/// committed, and read from the same place the write went to (no in-memory
/// cache of the written bytes). Errors carry no detail on purpose.
pub trait ShareStore {
  /// Writes `bytes` (the output of `PairShare::export_secret` for `pair`)
  /// into `pair`'s slot, replacing what that slot held.
  ///
  /// # Errors
  ///
  /// [`StoreError`] if the write was not committed.
  fn write(&mut self, pair: PairId, bytes: &[u8]) -> core::result::Result<(), StoreError>;

  /// Reads `pair`'s slot: `None` if it is empty.
  ///
  /// # Errors
  ///
  /// [`StoreError`] if the slot cannot be read.
  fn read(&self, pair: PairId) -> core::result::Result<Option<Zeroizing<Vec<u8>>>, StoreError>;
}

/// A [`ShareStore`] write or read failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoreError;

/// Step 2, on the new device: stores `share` through `store`, reads it
/// back from the same store, and answers `challenge` with the read-back
/// copy only. The exported bytes are dropped (zeroized) before the read, and
/// the read-back bytes when this returns; copies the store itself makes
/// (browser storage, caches) are the store's concern.
/// `binding` is what the device itself agreed to (its enrollment context),
/// not something from the server. This is the only public way to answer a
/// storage check. Safe to call again with a new challenge (it rewrites the
/// same share).
///
/// # Errors
///
/// - [`Error::Storage`] if the write or the read fails, or the slot reads
///   back empty.
/// - [`Error::Storage`], **with nothing written**, unless the slot is empty
///   or holds a valid share of this same pair (a retry). Anything else in
///   the slot — another pair's share, bytes that do not decode (a damaged
///   share that might still be recovered, or an interrupted write), or a
///   slot that cannot be read — is left as it is. Clearing it is the
///   storage layer's decision, outside the core.
/// - [`Error::Check`] if the challenge is for another enrollment, `share` is
///   not the pair being enrolled, or the store returned another pair's
///   share.
/// - Any decoding error if the store returned bytes that are not a valid
///   device share of the expected purpose and group key.
pub fn store_and_respond<S: ShareStore, R: RngCore + CryptoRng>(
  share: &PairShare,
  store: &mut S,
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
  rng: &mut R,
) -> Result<StorageCheck> {
  let pair = check_target(share, binding, challenge)?;
  let existing = store
    .read(pair)
    .map_err(|_| Error::Storage("read before write failed"))?;
  check_slot(pair, existing.as_deref().map(Vec::as_slice))?;
  {
    let exported = share.export_secret()?;
    store
      .write(pair, &exported)
      .map_err(|_| Error::Storage("write failed"))?;
  }
  let stored = store
    .read(pair)
    .map_err(|_| Error::Storage("read failed"))?
    .ok_or(Error::Storage("nothing was stored"))?;
  respond(&stored, binding, challenge, rng)
}

/// The asynchronous form of [`ShareStore`], for storage that only has an
/// asynchronous API (`IndexedDB` behind `rime-wasm`). Same contract as
/// [`ShareStore`]: slots keyed by [`PairId`], a write reported as successful
/// only once committed, reads from the same place, no cache of the written
/// bytes, no deletion. The futures need not be `Send` (browser storage is
/// single-threaded).
pub trait AsyncShareStore {
  /// Writes `bytes` into `pair`'s slot. See [`ShareStore::write`].
  fn write(
    &mut self,
    pair: PairId,
    bytes: &[u8],
  ) -> impl Future<Output = core::result::Result<(), StoreError>>;

  /// Reads `pair`'s slot: `None` if it is empty. See [`ShareStore::read`].
  fn read(
    &self,
    pair: PairId,
  ) -> impl Future<Output = core::result::Result<Option<Zeroizing<Vec<u8>>>, StoreError>>;
}

/// [`store_and_respond`] over an [`AsyncShareStore`]: the same steps in the
/// same order (check the target, read the slot, refuse anything but an empty
/// slot or this pair's own share, write, read back, answer only from the
/// read-back copy) and the same errors. The bytes read back never leave the
/// core; there is no entry point that takes them from the caller.
///
/// # Errors
///
/// As [`store_and_respond`].
pub async fn store_and_respond_async<S: AsyncShareStore, R: RngCore + CryptoRng>(
  share: &PairShare,
  store: &mut S,
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
  rng: &mut R,
) -> Result<StorageCheck> {
  let pair = check_target(share, binding, challenge)?;
  let existing = store
    .read(pair)
    .await
    .map_err(|_| Error::Storage("read before write failed"))?;
  check_slot(pair, existing.as_deref().map(Vec::as_slice))?;
  {
    let exported = share.export_secret()?;
    store
      .write(pair, &exported)
      .await
      .map_err(|_| Error::Storage("write failed"))?;
  }
  let stored = store
    .read(pair)
    .await
    .map_err(|_| Error::Storage("read failed"))?
    .ok_or(Error::Storage("nothing was stored"))?;
  respond(&stored, binding, challenge, rng)
}

/// The challenge must be for `binding`, and `share` the device share of the
/// pair being enrolled. Returns that pair (the slot to use).
fn check_target(
  share: &PairShare,
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
) -> Result<PairId> {
  check_challenge(binding, challenge)?;
  if share.role() != Role::Device || share.pair_id() != challenge.result_pair {
    return Err(Error::Check("not the device share being enrolled"));
  }
  Ok(share.pair_id())
}

/// Overwrite only an empty slot or this pair's own valid share.
fn check_slot(pair: PairId, existing: Option<&[u8]>) -> Result<()> {
  if let Some(existing) = existing
    && !PairShare::exported_pair_id(existing).is_ok_and(|held| held == pair)
  {
    return Err(Error::Storage(
      "slot is not empty and not this pair's share",
    ));
  }
  Ok(())
}

fn check_challenge(binding: &EnrollmentBinding, challenge: &StorageChallenge) -> Result<()> {
  if !binding.same_enrollment(&challenge.ctx_digest) {
    return Err(Error::Check("challenge belongs to another enrollment"));
  }
  if challenge.server.role() != Role::Server {
    return Err(Error::WrongRole(
      "challenge must carry the server's commitment",
    ));
  }
  Ok(())
}

/// Answers a challenge from stored bytes. Private: only
/// [`store_and_respond`] calls it, with what the store read back.
fn respond<R: RngCore + CryptoRng>(
  stored: &[u8],
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
  rng: &mut R,
) -> Result<StorageCheck> {
  check_challenge(binding, challenge)?;
  let loaded = PairShare::import_secret(stored, binding.purpose, binding.group_key)?;
  if loaded.role() != Role::Device {
    return Err(Error::WrongRole(
      "only the new device answers a storage check",
    ));
  }
  if loaded.pair_id() != challenge.result_pair {
    return Err(Error::Check("stored share is not the pair being enrolled"));
  }
  let confirmation = prove(&loaded, &binding.ctx_digest, rng)?;
  let (nonce, device) = sign::commit(&loaded, rng);
  let message = CheckMessage::new(binding, challenge.result_pair);
  let share = sign::sign_check(&loaded, nonce, &message, &device, &challenge.server)?;
  Ok(StorageCheck {
    challenge: challenge.clone(),
    confirmation,
    device,
    share,
  })
}

/// Step 2, on the server, with the pending pair's server share (never
/// returned to anyone).
pub(crate) fn server_challenge<R: RngCore + CryptoRng>(
  pending: &PairShare,
  binding: &EnrollmentBinding,
  challenge_id: [u8; 32],
  rng: &mut R,
) -> (ServerCheckNonce, StorageChallenge) {
  let (nonce, commitment) = sign::commit(pending, rng);
  let challenge = StorageChallenge {
    challenge_id,
    ctx_digest: binding.ctx_digest,
    result_pair: pending.pair_id(),
    server: commitment.clone(),
  };
  (ServerCheckNonce { nonce, commitment }, challenge)
}

/// Step 4, on the server: the check must answer the outstanding challenge,
/// and the test signature must verify under the group key. Consumes the
/// nonce. The server's signature share and the signature are dropped here.
pub(crate) fn server_verify(
  pending: &PairShare,
  binding: &EnrollmentBinding,
  nonce: ServerCheckNonce,
  check: &StorageCheck,
) -> Result<()> {
  let ServerCheckNonce { nonce, commitment } = nonce;
  if !binding.same_enrollment(&check.challenge.ctx_digest)
    || check.challenge.result_pair != pending.pair_id()
    || check.challenge.server != commitment
  {
    return Err(Error::Check("not the outstanding challenge"));
  }
  let message = CheckMessage::new(binding, pending.pair_id());
  let server_share = sign::sign_check(pending, nonce, &message, &check.device, &commitment)?;
  sign::verify_check(
    pending,
    &message,
    &check.device,
    &commitment,
    &check.share,
    &server_share,
  )
  .map_err(|_| Error::Check("test signature does not verify"))
}

/// Test hooks that model a misbehaving device.
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod testing {
  #![allow(clippy::unwrap_used, reason = "test hooks")]
  use rand_core::OsRng;

  use super::{CheckMessage, EnrollmentBinding, StorageChallenge, StorageCheck, prove};
  use crate::share::PairShare;
  use crate::sign;

  /// Like [`super::store_and_respond`], but with an in-memory share and none of the
  /// device-side checks (a device that answers with whatever it likes).
  pub(crate) fn respond_with_share(
    share: &PairShare,
    binding: &EnrollmentBinding,
    challenge: &StorageChallenge,
  ) -> StorageCheck {
    let confirmation = prove(share, binding.ctx_digest(), &mut OsRng).unwrap();
    let (nonce, device) = sign::commit(share, &mut OsRng);
    let message = CheckMessage::new(binding, challenge.result_pair);
    let share = sign::sign_check(share, nonce, &message, &device, &challenge.server).unwrap();
    StorageCheck {
      challenge: challenge.clone(),
      confirmation,
      device,
      share,
    }
  }

  impl StorageCheck {
    /// This check's signature with another check's proof of knowledge.
    pub(crate) fn with_proof_of(&self, other: &Self) -> Self {
      let mut out = self.clone();
      out.confirmation.proof = other.confirmation.proof;
      out
    }

    /// This check's proof with another check's signature share.
    pub(crate) fn with_signature_of(&self, other: &Self) -> Self {
      let mut out = self.clone();
      out.device = other.device.clone();
      out.share = other.share.clone();
      out
    }
  }
}
