//! Adding a device: build a new pair (D2, server) from an existing pair
//! (D1, server) without anyone assembling the full key, and without D1 or the
//! server learning D2's share.
//!
//! **REVIEW: this module is our own construction, not taken from a library.**
//! FROST's `refresh` keeps the participant set, and `repairable` puts the new
//! share on the *same* polynomial (so D1 and D2 together could rebuild the
//! key, and the server share would be shared between pairs). Published
//! resharing / redistribution schemes with an active-security analysis
//! (verifiable redistribution, CHURP, dynamic proactive secret sharing)
//! assume an honest majority of the old and new committees and a broadcast
//! channel; with two parties, either of whom may be malicious, those
//! assumptions do not hold, so none is adopted as is (see
//! `docs/crypto-spike.md`).
//!
//! # Construction (v2)
//!
//! A pair is a degree-1 sharing `f(z) = x + c·z` with the device at `z = 1`
//! and the server at `z = 2`: `d = f(1)`, `s = f(2)`, `x = λ_D·d + λ_S·s` with
//! `λ_D = 2`, `λ_S = -1`. The new pair is `f'(z) = f(z) + r·z`:
//!
//! ```text
//! d' = d + r          s' = s + 2r          r = δ + ε
//! ```
//!
//! Everything is bound to an [`EnrollmentContext`] (account, purpose, group
//! key, source pair, one-time enrollment id, new device's key) whose digest is
//! in every message and in every hash and proof below.
//!
//! 1. server → D1: `h = H(ctx, ε)`. The server commits to `ε` **before** it
//!    sees `δ`, so it cannot pick `ε = -δ` (no update) or aim `r` at another
//!    pair's share. ([`server_commit`])
//! 2. D1 → D2: `ctx, u = d + δ, Δ = δ·G, D = d·G, S = s·G, h`, and the trusted
//!    list of every device verifying share D1 knows for this key (active and
//!    revoked pairs). ([`ForNewDevice`]; end-to-end encrypted to D2's key
//!    from `ctx`, which D2 handed to D1 out of band, e.g. as a QR code.)
//! 3. D1 → server: `ctx, δ`. ([`ForServer`]; D2 must not see it.)
//! 4. server → D2: `ε` and `S' = s'·G`. ([`ServerToNewDevice`]; D1 must not see
//!    it.)
//! 5. D2 ([`new_device_finish`]): checks that `D, S` re-derive
//!    `ctx.source_pair` and interpolate to `A`, that the list matches
//!    `ctx.known_shares`, `H(ctx, ε) = h`, `u·G = D + Δ`,
//!    `S' = S + 2(Δ + ε·G)`, `λ_D·D' + λ_S·S' = A`, that `D' = d'·G` differs
//!    from every share in the trusted list (the update really happened), then
//!    stores `d'`.
//! 6. D2 → server, after storing: `D'` and a proof of knowledge of `d'` bound
//!    to `ctx` ([`enrollment_confirmation`]). Can be regenerated and resent.
//! 7. server ([`ServerEnrollment::activate`]): checks `D' = D + Δ + ε·G`
//!    and the proof (in every state), then asks the registry whether the
//!    enrollment id is cancelled or the source or result pair revoked. A
//!    pending record returns the share to store and stays pending until
//!    [`ServerEnrollment::mark_stored`]; the record moves one way, pending →
//!    active → revoked. A retry after activation returns only the existing
//!    pair's id, never the share. Nothing about the old pair is deleted here.
//!
//! What each side learns (secrets delivered confidentially, no collusion):
//! D1 knows `d, δ` but not `ε`; the server knows `s, δ, ε` but not `d`; D2
//! learns `u` (masked by the uniform `δ`) and `ε`. A malicious server commits
//! to `ε` before learning `δ`, so `r` is uniform unless D1 and the server
//! collude; a reused share is caught by the shared list either way. A
//! malicious D1 is *not* trusted: it cannot cancel the server's committed,
//! still-unknown `ε`, so it cannot choose `d'`. But each contribution is
//! only as secret as its author makes it, and no check here can detect a
//! bad one: a predictable or leaked `ε` lets D1 compute the **new** device
//! share `d' = u + ε`; a predictable or leaked `δ` lets D2 compute the
//! **old** device share `d = u − δ` (on top of its own new one). The checks detect an inconsistent update; they do not say
//! who cheated.
//!
//! The list of known device shares is bound into the context by its digest,
//! so D1 and the server must agree on the same list (a stale list on either
//! side aborts the enrollment). It is still only as complete as what both
//! sides know; see `docs/crypto-spike.md`.

use dleq::DLEqProof;
use flexible_transcript::{RecommendedTranscript, Transcript};
use k256::elliptic_curve::{Field, Group};
use k256::{ProjectivePoint, Scalar};
use rand_core::{CryptoRng, RngCore};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::share::{KeyPurpose, PairId, PairShare, PublicKey, Role};

/// Everything one enrollment is bound to. All fields are public; the
/// `enrollment_id` must be fresh (random) for every attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnrollmentContext {
  /// The account's opaque id.
  pub account: [u8; 32],
  /// A or B.
  pub purpose: KeyPurpose,
  /// The group key (A or B).
  pub group_key: PublicKey,
  /// The pair the new one is derived from.
  pub source_pair: PairId,
  /// One-time id of this enrollment attempt.
  pub enrollment_id: [u8; 32],
  /// The new device's own (non-FROST) public key that its secrets are
  /// encrypted to. D2 gives it to D1 directly, not through the server.
  pub new_device_key: PublicKey,
  /// [`known_shares_digest`] of the device verifying shares of every pair of
  /// this key, active and revoked, including the source pair's.
  pub known_shares: [u8; 32],
}

/// Most entries a list of known device shares may have (one per pair ever
/// made for the key, active or revoked). Bounds the work done on untrusted
/// input before any check.
pub const MAX_KNOWN_SHARES: usize = 1024;

/// Digest of a set of device verifying shares (order and duplicates do not
/// matter).
///
/// # Errors
///
/// Fails if there are more than [`MAX_KNOWN_SHARES`] entries, or an entry is
/// not a valid compressed point (the identity included).
pub fn known_shares_digest(shares: &[[u8; 33]]) -> Result<[u8; 32]> {
  if shares.len() > MAX_KNOWN_SHARES {
    return Err(Error::Reshare("too many known shares"));
  }
  let mut sorted = shares.to_vec();
  for s in &sorted {
    point::decode_point(s)?;
  }
  sorted.sort_unstable();
  sorted.dedup();
  let parts: Vec<&[u8]> = sorted.iter().map(<[u8; 33]>::as_slice).collect();
  Ok(point::tagged_hash("rime/reshare/v2/known-shares", &parts))
}

/// Checks a list against the context and decodes it.
fn check_known(
  ctx: &EnrollmentContext,
  shares: &[[u8; 33]],
  source: &ProjectivePoint,
) -> Result<Vec<ProjectivePoint>> {
  if !bool::from(known_shares_digest(shares)?.ct_eq(&ctx.known_shares)) {
    return Err(Error::Reshare(
      "list of known shares differs from the context",
    ));
  }
  let points = shares
    .iter()
    .map(|b| point::decode_point(b))
    .collect::<Result<Vec<_>>>()?;
  if !points.contains(source) {
    return Err(Error::Reshare("list of known shares lacks the source pair"));
  }
  Ok(points)
}

impl EnrollmentContext {
  fn digest(&self) -> [u8; 32] {
    point::tagged_hash(
      "rime/reshare/v2/context",
      &[
        &self.account,
        self.purpose.label(),
        &self.group_key.to_bytes(),
        &self.source_pair.to_bytes(),
        &self.enrollment_id,
        &self.new_device_key.to_bytes(),
        &self.known_shares,
      ],
    )
  }

  fn check_source(&self, share: &PairShare) -> Result<()> {
    if self.purpose != share.purpose() {
      return Err(Error::PurposeMismatch);
    }
    if self.group_key != share.public_key() || self.source_pair != share.pair_id() {
      return Err(Error::Reshare("context does not name this pair"));
    }
    Ok(())
  }
}

/// Factor `k` with `d' = d + r`, `s' = s + k·r`: `k = -λ_D / λ_S` (= 2).
fn server_factor() -> Result<Scalar> {
  let inv = Option::<Scalar>::from(point::lagrange(Role::Server).invert())
    .ok_or(Error::Reshare("lagrange coefficient is zero"))?;
  Ok(-point::lagrange(Role::Device) * inv)
}

fn epsilon_commitment(ctx_digest: &[u8; 32], epsilon: &Scalar) -> [u8; 32] {
  let bytes = Zeroizing::new(epsilon.to_bytes());
  point::tagged_hash("rime/reshare/v2/epsilon", &[ctx_digest, bytes.as_slice()])
}

fn check_digest(expected: &[u8; 32], got: &[u8; 32]) -> Result<()> {
  if bool::from(expected.ct_eq(got)) {
    Ok(())
  } else {
    Err(Error::Reshare("message belongs to another enrollment"))
  }
}

/// Step 1, server → D1 (public): commitment to the server's contribution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ServerCommitment {
  ctx_digest: [u8; 32],
  hash: [u8; 32],
}

/// Server state between steps 1 and 4. Not `Clone`: one `ε` per enrollment.
pub struct ServerCommitState {
  ctx: EnrollmentContext,
  epsilon: Zeroizing<Scalar>,
}

/// D1 → D2 (secret, end-to-end encrypted to `ctx.new_device_key`).
pub struct ForNewDevice {
  ctx: EnrollmentContext,
  blinded: Zeroizing<Scalar>,
  delta_point: ProjectivePoint,
  source_device: ProjectivePoint,
  source_server: ProjectivePoint,
  server_commitment: ServerCommitment,
  known_device_shares: Vec<[u8; 33]>,
}

/// D1 → server (secret, encrypted to the server; D2 must not see it).
pub struct ForServer {
  ctx_digest: [u8; 32],
  delta: Zeroizing<Scalar>,
}

/// Server → D2 (secret, end-to-end encrypted to D2; D1 must not see it).
pub struct ServerToNewDevice {
  ctx_digest: [u8; 32],
  epsilon: Zeroizing<Scalar>,
  server_share: ProjectivePoint,
}

/// The server's new share before activation (inside [`ServerEnrollment`]).
struct PendingServerShare {
  ctx: EnrollmentContext,
  group_key: ProjectivePoint,
  secret: Zeroizing<Scalar>,
  expected_device_share: ProjectivePoint,
}

/// D2 → server (public): D2's verifying share with a proof that D2 knows the
/// matching secret, bound to the enrollment.
#[derive(Clone, Debug)]
pub struct NewDeviceConfirmation {
  ctx_digest: [u8; 32],
  device_share: ProjectivePoint,
  proof: DLEqProof<ProjectivePoint>,
}

macro_rules! redacted_debug {
  ($($t:ty),*) => {$(
    impl std::fmt::Debug for $t {
      fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(concat!(stringify!($t), "(<redacted>)"))
      }
    }
  )*};
}
redacted_debug!(
  ServerCommitState,
  ForNewDevice,
  ForServer,
  ServerToNewDevice,
  PendingServerShare
);

/// Step 1, on the server, with its share of the source pair and its own
/// record of the key's device shares (`ledger`, active and revoked).
///
/// Call this once per enrollment id and persist the result: retries must
/// resend the same commitment, never make a new one (see
/// `docs/crypto-spike.md`, requirements for production).
///
/// # Errors
///
/// Fails unless `old` is a server share of the pair named in `ctx`, or if
/// `ledger` does not match the context's list.
pub fn server_commit<R: RngCore + CryptoRng>(
  old: &PairShare,
  ctx: &EnrollmentContext,
  ledger: &[[u8; 33]],
  rng: &mut R,
) -> Result<(ServerCommitState, ServerCommitment)> {
  if old.role() != Role::Server {
    return Err(Error::WrongRole("server commit needs the server share"));
  }
  ctx.check_source(old)?;
  check_known(ctx, ledger, &old.verifying_point(Role::Device)?)?;
  let epsilon = Zeroizing::new(Scalar::random(&mut *rng));
  let ctx_digest = ctx.digest();
  let commitment = ServerCommitment {
    ctx_digest,
    hash: epsilon_commitment(&ctx_digest, &epsilon),
  };
  Ok((
    ServerCommitState {
      ctx: ctx.clone(),
      epsilon,
    },
    commitment,
  ))
}

/// Steps 2-3, on D1. `known_device_shares` is D1's own record of the device
/// verifying shares of every pair of this key, active and revoked (encoded
/// as [`PairShare::verifying_share`] returns them); it must not come from the
/// server alone, and must match the context's digest.
///
/// Call this once per enrollment id and persist `δ`: retries resend the same
/// messages, never a fresh `δ` against the same commitment.
///
/// # Errors
///
/// Fails unless `old` is a device share of the pair named in `ctx`, or if the
/// commitment is for another enrollment or the list does not match.
pub fn device_start<R: RngCore + CryptoRng>(
  old: &PairShare,
  ctx: &EnrollmentContext,
  server_commitment: ServerCommitment,
  known_device_shares: &[[u8; 33]],
  rng: &mut R,
) -> Result<(ForNewDevice, ForServer)> {
  if old.role() != Role::Device {
    return Err(Error::WrongRole("reshare starts on the old device"));
  }
  ctx.check_source(old)?;
  let ctx_digest = ctx.digest();
  check_digest(&ctx_digest, &server_commitment.ctx_digest)?;
  let source_device = old.verifying_point(Role::Device)?;
  check_known(ctx, known_device_shares, &source_device)?;
  let known = known_device_shares.to_vec();
  let delta = Zeroizing::new(Scalar::random(&mut *rng));
  let blinded = Zeroizing::new(*old.secret_scalar()? + *delta);
  Ok((
    ForNewDevice {
      ctx: ctx.clone(),
      blinded,
      delta_point: ProjectivePoint::GENERATOR * *delta,
      source_device,
      source_server: old.verifying_point(Role::Server)?,
      server_commitment,
      known_device_shares: known,
    },
    ForServer { ctx_digest, delta },
  ))
}

/// Step 4, on the server. Returns the enrollment record (pending) to persist
/// and the message for D2.
///
/// # Errors
///
/// Fails if the message is for another enrollment or the update is zero.
pub fn server_respond(
  old: &PairShare,
  state: ServerCommitState,
  from_device: ForServer,
) -> Result<(ServerEnrollment, ServerToNewDevice)> {
  let ServerCommitState { ctx, epsilon } = state;
  let ForServer { ctx_digest, delta } = from_device;
  if old.role() != Role::Server {
    return Err(Error::WrongRole("server step needs the server share"));
  }
  ctx.check_source(old)?;
  let own_digest = ctx.digest();
  check_digest(&own_digest, &ctx_digest)?;
  let r = Zeroizing::new(*delta + *epsilon);
  if bool::from(r.is_zero()) {
    return Err(Error::Reshare("zero update"));
  }
  let secret = Zeroizing::new(*old.secret_scalar()? + server_factor()? * *r);
  let server_share = ProjectivePoint::GENERATOR * *secret;
  let expected_device_share = old.verifying_point(Role::Device)? + ProjectivePoint::GENERATOR * *r;
  let pending = PendingServerShare {
    ctx,
    group_key: old.group_point()?,
    secret,
    expected_device_share,
  };
  Ok((
    ServerEnrollment::new_pending(pending)?,
    ServerToNewDevice {
      ctx_digest: own_digest,
      epsilon,
      server_share,
    },
  ))
}

/// Step 5, on D2. `expected` is the context D2 itself agreed to (its own
/// device key and the enrollment id it showed to D1); `from_old` must have
/// arrived from D1 over a channel authenticated independently of the server.
///
/// # Errors
///
/// Fails if any message belongs to another enrollment, the server's `ε` does
/// not open its commitment, the shares are inconsistent, or the new share is
/// one already known for this key.
pub fn new_device_finish(
  expected: &EnrollmentContext,
  from_old: ForNewDevice,
  from_server: ServerToNewDevice,
) -> Result<PairShare> {
  let ForNewDevice {
    ctx,
    blinded,
    delta_point,
    source_device,
    source_server,
    server_commitment,
    known_device_shares,
  } = from_old;
  let ServerToNewDevice {
    ctx_digest,
    epsilon,
    server_share,
  } = from_server;
  if ctx != *expected {
    return Err(Error::Reshare(
      "old device's message is for another enrollment",
    ));
  }
  let digest = ctx.digest();
  check_digest(&digest, &server_commitment.ctx_digest)?;
  check_digest(&digest, &ctx_digest)?;
  let group = ctx.group_key.point()?;
  // The source pair D1 used must be the one the context names: its two
  // verifying shares must be valid points, re-derive `source_pair`, and
  // interpolate to the group key.
  if bool::from(source_device.is_identity()) || bool::from(source_server.is_identity()) {
    return Err(Error::Reshare("source verifying share is the identity"));
  }
  if PairId::derive(ctx.purpose, ctx.group_key, &source_device, &source_server)? != ctx.source_pair
  {
    return Err(Error::Reshare(
      "source verifying shares do not match the source pair",
    ));
  }
  check_sum(&source_device, &source_server, &group)?;
  let known = check_known(&ctx, &known_device_shares, &source_device)?;
  if !bool::from(epsilon_commitment(&digest, &epsilon).ct_eq(&server_commitment.hash)) {
    return Err(Error::Reshare(
      "server's contribution does not match its commitment",
    ));
  }
  let g = ProjectivePoint::GENERATOR;
  if g * *blinded != source_device + delta_point {
    return Err(Error::Reshare("old device's blinded share is inconsistent"));
  }
  let update = delta_point + g * *epsilon;
  if bool::from(update.is_identity()) {
    return Err(Error::Reshare("zero update"));
  }
  if server_share != source_server + update * server_factor()? {
    return Err(Error::Reshare("server share does not follow the update"));
  }
  let secret = Zeroizing::new(*blinded + *epsilon);
  let device_share = g * *secret;
  check_sum(&device_share, &server_share, &group)?;
  if known.contains(&device_share) {
    return Err(Error::Reshare("new share equals a known share of this key"));
  }
  PairShare::from_parts(
    ctx.purpose,
    Role::Device,
    &secret,
    &device_share,
    &server_share,
    &group,
  )
}

fn pok_transcript(
  ctx_digest: &[u8; 32],
  device_share: &ProjectivePoint,
) -> Result<RecommendedTranscript> {
  let mut t = RecommendedTranscript::new(b"rime/reshare/v2/pok");
  t.append_message(b"context", ctx_digest);
  t.append_message(b"device_share", point::encode_point(device_share)?);
  Ok(t)
}

/// Step 6, on D2, after the share is stored: proof of knowledge of the new
/// share bound to the enrollment. Safe to call again for a retry.
///
/// # Errors
///
/// Fails unless `share` is a device share for the key in `ctx`.
pub fn enrollment_confirmation<R: RngCore + CryptoRng>(
  share: &PairShare,
  ctx: &EnrollmentContext,
  rng: &mut R,
) -> Result<NewDeviceConfirmation> {
  if share.role() != Role::Device {
    return Err(Error::WrongRole("only the new device confirms"));
  }
  if share.purpose() != ctx.purpose || share.public_key() != ctx.group_key {
    return Err(Error::PurposeMismatch);
  }
  let ctx_digest = ctx.digest();
  let device_share = share.verifying_point(Role::Device)?;
  let secret = share.secret_scalar()?;
  let proof = DLEqProof::prove(
    rng,
    &mut pok_transcript(&ctx_digest, &device_share)?,
    &[ProjectivePoint::GENERATOR],
    &secret,
  );
  Ok(NewDeviceConfirmation {
    ctx_digest,
    device_share,
    proof,
  })
}

/// Checks a confirmation against an enrollment: context, expected point and
/// the proof of knowledge (same transcript in every state).
fn verify_confirmation(
  ctx_digest: &[u8; 32],
  expected_device_share: &ProjectivePoint,
  confirmation: &NewDeviceConfirmation,
) -> Result<()> {
  check_digest(ctx_digest, &confirmation.ctx_digest)?;
  if confirmation.device_share != *expected_device_share {
    return Err(Error::Reshare(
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

impl PendingServerShare {
  fn server_share(&self) -> ProjectivePoint {
    ProjectivePoint::GENERATOR * *self.secret
  }

  fn result_pair(&self) -> Result<PairId> {
    PairId::derive(
      self.ctx.purpose,
      self.ctx.group_key,
      &self.expected_device_share,
      &self.server_share(),
    )
  }

  fn build_share(&self) -> Result<PairShare> {
    let server_share = self.server_share();
    check_sum(&self.expected_device_share, &server_share, &self.group_key)?;
    PairShare::from_parts(
      self.ctx.purpose,
      Role::Server,
      &self.secret,
      &self.expected_device_share,
      &server_share,
      &self.group_key,
    )
  }
}

/// Public facts about one enrollment, kept in every state (also after
/// revocation), so the store can be queried by enrollment id and by pair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnrollmentInfo {
  /// The one-time enrollment id.
  pub enrollment_id: [u8; 32],
  /// The account.
  pub account: [u8; 32],
  /// A or B.
  pub purpose: KeyPurpose,
  /// The group key.
  pub group_key: PublicKey,
  /// The pair this enrollment was derived from.
  pub source_pair: PairId,
  /// The pair this enrollment produces (computable from public data before
  /// activation).
  pub result_pair: PairId,
}

/// The registry lookup failed (store unavailable, timeout, ...). Nothing is
/// released; the caller may retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LookupError;

/// One consistent answer from the registry about an enrollment.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RegistryStatus {
  /// The enrollment id was cancelled (aborted or superseded).
  pub enrollment_cancelled: bool,
  /// The source pair is revoked.
  pub source_revoked: bool,
  /// The result pair is revoked.
  pub result_revoked: bool,
}

/// The server's authoritative records, queried right before anything is
/// released. It must be the same store (and, in production, the same
/// transaction) that holds the enrollment state and the shares.
pub trait EnrollmentRegistry {
  /// Everything known about this enrollment, read at one point in time (one
  /// query or one snapshot of the same transaction), so that the decision
  /// is made on a consistent view.
  ///
  /// # Errors
  ///
  /// [`LookupError`] if the store cannot answer.
  fn status(&self, info: &EnrollmentInfo) -> core::result::Result<RegistryStatus, LookupError>;
}

/// Server-side lifecycle of one enrollment id. It only moves forward:
/// pending → active → revoked (or pending → revoked). The server persists it
/// (encrypted) and must never restore an older state over a newer one; the
/// registry checks in [`ServerEnrollment::activate`] are the safety net when
/// that fails.
///
/// What revokes what: a **pending** enrollment is refused if its id was
/// cancelled, its source pair revoked, or its result pair revoked. An
/// **active** enrollment's pair is an independent device pair: only the
/// revocation of that result pair revokes it. Revoking the source pair
/// later (e.g. retiring the recovery kit the device was enrolled from) does
/// not touch it — each device can be revoked on its own.
///
/// Storage contract: [`ServerEnrollment::activate`] on a pending record
/// returns a [`PreparedActivation`] **without** leaving pending. It holds no
/// usable [`PairShare`]: the caller gets only the bytes to store
/// ([`PreparedActivation::storage_bytes`]), writes them and the active state
/// in one transaction, and only then calls [`ServerEnrollment::mark_stored`],
/// which checks that the prepared activation belongs to this enrollment and
/// returns the share. If storing fails, drop the prepared activation; the
/// record is still pending and the next attempt prepares the same share.
/// Once active, a retry (e.g. the device lost the answer) only reports the
/// existing pair id and never returns the secret again.
pub struct ServerEnrollment {
  info: EnrollmentInfo,
  state: EnrollmentState,
}

enum EnrollmentState {
  Pending(Box<PendingServerShare>),
  Active {
    ctx_digest: [u8; 32],
    device_share: ProjectivePoint,
  },
  Revoked,
}

/// A verified activation whose share has not been stored yet. It cannot
/// sign or run ECDH: the share comes out only through
/// [`ServerEnrollment::mark_stored`] on the same enrollment. Do not log it
/// or send it anywhere but the store.
pub struct PreparedActivation {
  enrollment_id: [u8; 32],
  ctx_digest: [u8; 32],
  result_pair: PairId,
  share: PairShare,
}

impl PreparedActivation {
  /// The share as [`PairShare::export_secret`] bytes, to be written (by the
  /// store, encrypted) in the same transaction as the active state. The
  /// bytes are valid only once that transaction commits.
  ///
  /// # Errors
  ///
  /// Fails if FROST cannot serialise the share.
  pub fn storage_bytes(&self) -> Result<Zeroizing<Vec<u8>>> {
    self.share.export_secret()
  }

  /// The pair this activation produces.
  pub const fn pair_id(&self) -> PairId {
    self.result_pair
  }
}

impl std::fmt::Debug for PreparedActivation {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("PreparedActivation")
      .field("pair", &self.result_pair)
      .finish_non_exhaustive()
  }
}

/// Result of [`ServerEnrollment::activate`].
#[derive(Debug)]
pub enum Activation {
  /// The record is pending: store [`PreparedActivation::storage_bytes`], then
  /// call [`ServerEnrollment::mark_stored`] (it stays pending until then).
  Prepared(Box<PreparedActivation>),
  /// The record is already active: the confirmation was verified again, and
  /// this is the pair id. No secret is returned.
  AlreadyActive(PairId),
}

impl std::fmt::Debug for ServerEnrollment {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    let state = match &self.state {
      EnrollmentState::Pending(_) => "pending",
      EnrollmentState::Active { .. } => "active",
      EnrollmentState::Revoked => "revoked",
    };
    f.debug_struct("ServerEnrollment")
      .field("info", &self.info)
      .field("state", &state)
      .finish_non_exhaustive()
  }
}

impl ServerEnrollment {
  fn new_pending(pending: PendingServerShare) -> Result<Self> {
    let info = EnrollmentInfo {
      enrollment_id: pending.ctx.enrollment_id,
      account: pending.ctx.account,
      purpose: pending.ctx.purpose,
      group_key: pending.ctx.group_key,
      source_pair: pending.ctx.source_pair,
      result_pair: pending.result_pair()?,
    };
    Ok(Self {
      info,
      state: EnrollmentState::Pending(Box::new(pending)),
    })
  }

  /// The public facts of this enrollment (in every state).
  pub const fn info(&self) -> &EnrollmentInfo {
    &self.info
  }

  /// Whether the record is active.
  pub const fn is_active(&self) -> bool {
    matches!(self.state, EnrollmentState::Active { .. })
  }

  /// Whether the record is revoked.
  pub const fn is_revoked(&self) -> bool {
    matches!(self.state, EnrollmentState::Revoked)
  }

  /// Asks the registry once and applies the rule for the current state.
  /// A failed lookup changes nothing.
  fn check_registry(&mut self, registry: &impl EnrollmentRegistry) -> Result<()> {
    let status = registry.status(&self.info).map_err(|_| Error::Lookup)?;
    let refuse = match self.state {
      EnrollmentState::Pending(_) => {
        status.enrollment_cancelled || status.source_revoked || status.result_revoked
      }
      // An established pair stands on its own.
      EnrollmentState::Active { .. } => status.result_revoked,
      EnrollmentState::Revoked => true,
    };
    if refuse {
      self.revoke();
      return Err(Error::Reshare("enrollment cancelled or pair revoked"));
    }
    Ok(())
  }

  /// Step 7, on the server. A revoked record refuses at once. Otherwise
  /// the confirmation (context, expected share, proof of knowledge) is
  /// verified with the same transcript whether the record is pending or
  /// active, then the registry is asked once (see the type docs for which
  /// answers refuse which state). Only then does a pending record return a
  /// [`PreparedActivation`].
  ///
  /// # Errors
  ///
  /// - [`Error::Lookup`] if the registry cannot answer: nothing is released,
  ///   the state is unchanged, retry later.
  /// - [`Error::Reshare`] if cancelled/revoked (the record moves to revoked)
  ///   or the record is already revoked.
  /// - [`Error::Reshare`] / [`Error::InvalidProof`] for a confirmation that
  ///   does not belong to this enrollment (the state is unchanged).
  pub fn activate(
    &mut self,
    confirmation: &NewDeviceConfirmation,
    registry: &impl EnrollmentRegistry,
  ) -> Result<Activation> {
    match &self.state {
      EnrollmentState::Revoked => return Err(Error::Reshare("enrollment is revoked")),
      EnrollmentState::Active {
        ctx_digest,
        device_share,
      } => {
        verify_confirmation(ctx_digest, device_share, confirmation)?;
      }
      EnrollmentState::Pending(pending) => {
        verify_confirmation(
          &pending.ctx.digest(),
          &pending.expected_device_share,
          confirmation,
        )?;
      }
    }
    self.check_registry(registry)?;
    match &self.state {
      EnrollmentState::Pending(pending) => {
        let share = pending.build_share()?;
        Ok(Activation::Prepared(Box::new(PreparedActivation {
          enrollment_id: self.info.enrollment_id,
          ctx_digest: pending.ctx.digest(),
          result_pair: self.info.result_pair,
          share,
        })))
      }
      _ => Ok(Activation::AlreadyActive(self.info.result_pair)),
    }
  }

  /// Call after the storage bytes and the active state are committed. Checks
  /// that `prepared` came from this enrollment (enrollment id, context
  /// digest, result pair) and that the record is still pending, moves
  /// pending → active (dropping the pending secret) and returns the share,
  /// now usable.
  ///
  /// # Errors
  ///
  /// Fails if `prepared` is not this enrollment's, or the record is not
  /// pending (e.g. revoked meanwhile).
  pub fn mark_stored(&mut self, prepared: PreparedActivation) -> Result<PairShare> {
    let EnrollmentState::Pending(pending) = &self.state else {
      return Err(Error::Reshare("enrollment is not pending"));
    };
    let ctx_digest = pending.ctx.digest();
    if prepared.enrollment_id != self.info.enrollment_id
      || !bool::from(prepared.ctx_digest.ct_eq(&ctx_digest))
      || prepared.result_pair != self.info.result_pair
      || prepared.share.pair_id() != self.info.result_pair
    {
      return Err(Error::Reshare(
        "prepared activation is for another enrollment",
      ));
    }
    self.state = EnrollmentState::Active {
      ctx_digest,
      device_share: pending.expected_device_share,
    };
    Ok(prepared.share)
  }

  /// Moves this record to revoked (from any state); the public facts stay.
  /// The server must also record the revocation in the registry and delete
  /// everything listed under revocation in `docs/crypto-spike.md`.
  pub fn revoke(&mut self) {
    self.state = EnrollmentState::Revoked;
  }
}

/// `λ_D·D' + λ_S·S' = A`.
fn check_sum(
  device: &ProjectivePoint,
  server: &ProjectivePoint,
  group: &ProjectivePoint,
) -> Result<()> {
  let sum = *device * point::lagrange(Role::Device) + *server * point::lagrange(Role::Server);
  if sum == *group {
    Ok(())
  } else {
    Err(Error::Reshare("new shares do not add up to the group key"))
  }
}

/// Test hooks that model malicious parties.
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod testing {
  #![allow(clippy::unwrap_used, reason = "test hooks")]
  use super::{ForNewDevice, ForServer, NewDeviceConfirmation, ServerToNewDevice};
  use crate::point;
  use k256::{ProjectivePoint, Scalar};

  impl ForNewDevice {
    pub(crate) fn blinded_for_tests(&self) -> Scalar {
      *self.blinded
    }
    /// The device share this enrollment will produce, given the server's ε.
    pub(crate) fn would_be_share(&self, eps: &ServerToNewDevice) -> ProjectivePoint {
      ProjectivePoint::GENERATOR * (*self.blinded + *eps.epsilon)
    }
    /// Models a world in which the context's list already contained the
    /// share this run will produce: list, context and both commitments are
    /// rewritten consistently. Returns the context D2 should expect.
    pub(crate) fn list_would_be_share_for_tests(
      &mut self,
      eps: &mut ServerToNewDevice,
    ) -> super::EnrollmentContext {
      let share = point::encode_point(&self.would_be_share(eps)).unwrap();
      self.known_device_shares.push(share);
      self.ctx.known_shares = super::known_shares_digest(&self.known_device_shares).unwrap();
      let digest = self.ctx.digest();
      self.server_commitment.ctx_digest = digest;
      self.server_commitment.hash = super::epsilon_commitment(&digest, &eps.epsilon);
      eps.ctx_digest = digest;
      self.ctx.clone()
    }

    /// Swaps in other source verifying shares while keeping every update
    /// equation true: `D + T`, `Δ - T`, `S + 2T`.
    pub(crate) fn shift_source_for_tests(&mut self, t: ProjectivePoint) {
      self.source_device += t;
      self.delta_point -= t;
      self.source_server += t + t;
    }

    /// Replaces the list D1 sends (e.g. with a stale one).
    pub(crate) fn replace_list_for_tests(&mut self, list: Vec<[u8; 33]>) {
      self.known_device_shares = list;
    }
  }

  impl NewDeviceConfirmation {
    /// This confirmation's share with another confirmation's proof.
    pub(crate) fn with_proof_of(&self, other: &Self) -> Self {
      Self {
        ctx_digest: self.ctx_digest,
        device_share: self.device_share,
        proof: other.proof,
      }
    }
  }

  impl ForServer {
    pub(crate) fn delta_for_tests(&self) -> Scalar {
      *self.delta
    }
  }

  impl ServerToNewDevice {
    /// A server that picks its contribution after seeing δ.
    pub(crate) fn replace_epsilon_for_tests(&mut self, eps: Scalar, server_share: ProjectivePoint) {
      *self.epsilon = eps;
      self.server_share = server_share;
    }
    pub(crate) fn tamper_epsilon_for_tests(&mut self) {
      *self.epsilon += Scalar::ONE;
    }
  }
}
