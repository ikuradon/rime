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
//! 6. Server → D2: a storage challenge
//!    ([`ServerEnrollment::storage_challenge`]); D2 stores `d'` through its
//!    share store and answers with the **read-back** share
//!    ([`crate::storage_check::store_and_respond`]): a proof of
//!    knowledge of `d'` bound to `ctx`, and a test signature share over a
//!    domain-separated check message (not a Nostr event).
//! 7. server ([`ServerEnrollment::activate`]): checks `D' = D + Δ + ε·G`
//!    and the proof (in every state); for a pending record also the test
//!    signature with its pending `s'`; then asks the registry whether the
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

use k256::elliptic_curve::{Field, Group};
use k256::{ProjectivePoint, Scalar};
use rand_core::{CryptoRng, RngCore};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::persist::{ConsumedCheckNonce, PersistedCheckNonce};
use crate::point;
use crate::share::{KeyPurpose, PairId, PairShare, PublicKey, Role};
use crate::storage_check::{
  self, EnrollmentBinding, ServerCheckNonce, StorageChallenge, StorageCheck,
};
use crate::wire::{Reader, Wire, Writer};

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

  /// What the storage check of this enrollment is bound to.
  pub fn binding(&self) -> EnrollmentBinding {
    EnrollmentBinding::new(
      self.digest(),
      self.purpose,
      self.group_key,
      self.enrollment_id,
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
  pub(crate) ctx_digest: [u8; 32],
  pub(crate) hash: [u8; 32],
}

/// Server state between steps 1 and 4. Not `Clone`: one `ε` per enrollment.
pub struct ServerCommitState {
  ctx: EnrollmentContext,
  epsilon: Zeroizing<Scalar>,
}

/// D1 → D2 (secret, end-to-end encrypted to `ctx.new_device_key`).
pub struct ForNewDevice {
  pub(crate) ctx: EnrollmentContext,
  pub(crate) blinded: Zeroizing<Scalar>,
  pub(crate) delta_point: ProjectivePoint,
  pub(crate) source_device: ProjectivePoint,
  pub(crate) source_server: ProjectivePoint,
  pub(crate) server_commitment: ServerCommitment,
  pub(crate) known_device_shares: Vec<[u8; 33]>,
}

impl ForNewDevice {
  /// The context D1 built this message for. D2 compares it with what it
  /// expects (its own key, the enrollment id it learned, the purpose; see
  /// [`crate::channel::PairingSession`]) **before** finishing; the account
  /// and group key it names are what D2 shows the user. Only a claim of D1
  /// until [`new_device_finish`] has checked the message against it.
  pub const fn context(&self) -> &EnrollmentContext {
    &self.ctx
  }
}

/// D1 → server (secret, encrypted to the server; D2 must not see it).
pub struct ForServer {
  pub(crate) ctx_digest: [u8; 32],
  pub(crate) delta: Zeroizing<Scalar>,
}

/// Server → D2 (secret, end-to-end encrypted to D2; D1 must not see it).
pub struct ServerToNewDevice {
  pub(crate) ctx_digest: [u8; 32],
  pub(crate) epsilon: Zeroizing<Scalar>,
  pub(crate) server_share: ProjectivePoint,
}

/// The server's new share before activation (inside [`ServerEnrollment`]),
/// and the nonce of the outstanding storage challenge, if any.
struct PendingServerShare {
  binding: EnrollmentBinding,
  group_key: ProjectivePoint,
  secret: Zeroizing<Scalar>,
  expected_device_share: ProjectivePoint,
  check: Option<ServerCheckNonce>,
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
  let enrollment = ServerEnrollment::new_pending(
    ctx.account,
    Some(ctx.source_pair),
    PendingServerShare {
      binding: ctx.binding(),
      group_key: old.group_point()?,
      secret,
      expected_device_share,
      check: None,
    },
  )?;
  Ok((
    enrollment,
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

impl PendingServerShare {
  fn server_share(&self) -> ProjectivePoint {
    ProjectivePoint::GENERATOR * *self.secret
  }

  fn result_pair(&self) -> Result<PairId> {
    PairId::derive(
      self.binding.purpose(),
      self.binding.group_key(),
      &self.expected_device_share,
      &self.server_share(),
    )
  }

  /// The pending pair as a server share, only to sign the storage check
  /// message inside this module. Never returned.
  fn check_share(&self) -> Result<PairShare> {
    PairShare::from_parts(
      self.binding.purpose(),
      Role::Server,
      &self.secret,
      &self.expected_device_share,
      &self.server_share(),
      &self.group_key,
    )
  }

  fn prepare(&self, info: &EnrollmentInfo) -> Result<PreparedActivation> {
    let prepared = PreparedActivation {
      purpose: self.binding.purpose(),
      enrollment_id: info.enrollment_id,
      ctx_digest: *self.binding.ctx_digest(),
      result_pair: info.result_pair,
      secret: self.secret.clone(),
      device_share: self.expected_device_share,
      server_share: self.server_share(),
      group_key: self.group_key,
    };
    prepared.check()?;
    Ok(prepared)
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
  /// The pair this enrollment was derived from; `None` for the first pair of
  /// an imported key ([`crate::import`]), which has no source pair.
  pub source_pair: Option<PairId>,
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
  /// The source pair is revoked (always `false` when there is none).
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
/// returns a [`PreparedActivation`] **without** leaving pending. It is not a
/// usable [`PairShare`], and its storage form is not one either (separate
/// domain tag; [`PairShare::import_secret`] rejects it): the caller writes
/// [`PreparedActivation::storage_bytes`] and the active state in one
/// transaction, and only then calls [`ServerEnrollment::mark_stored`], which
/// checks that the prepared activation belongs to this enrollment and
/// returns the share. Later loads go through
/// [`ServerEnrollment::open_stored`] on the active record; stored bytes can
/// never complete a pending record (that needs the proof and the registry
/// check of `activate`). If storing fails, drop the prepared activation; the
/// record is still pending and the next attempt prepares the same share.
/// Once active, a retry (e.g. the device lost the answer) only reports the
/// existing pair id and never returns the secret again.
///
/// Storage check: a pending record activates only after the new device has
/// signed a test message with the share it **read back from its storage**
/// ([`crate::storage_check`]). [`ServerEnrollment::storage_challenge`] puts
/// one nonce in the pending record (a new challenge replaces it), and
/// [`ServerEnrollment::activate`] takes it out before checking anything, so
/// every challenge is answered at most once, successful or not; after a
/// failure (a bad check, a failed registry lookup, a failed store) the
/// device asks for a new challenge. The server never sends its signature
/// share, so nothing it releases during the check depends on the pending
/// secret except the nonce commitment.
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

/// A verified activation whose share has not been committed yet.
///
/// It holds the server's new secret share but cannot sign or run ECDH: it
/// is not a [`PairShare`], and its storage form ([`storage_bytes`]) has its
/// own domain tag and version, carries the enrollment id, context digest and
/// result pair, and is rejected by [`PairShare::import_secret`]. A usable
/// share comes out only through the enrollment it belongs to:
/// [`ServerEnrollment::mark_stored`] (pending → active, only with the value
/// `activate` returned) or, when loading a committed record later,
/// [`ServerEnrollment::open_stored`] with the stored bytes (active only).
/// There is no public way to build one from bytes:
///
/// ```compile_fail
/// // Private: stored bytes cannot become a value for `mark_stored`.
/// let _ = rime_core::reshare::PreparedActivation::from_storage_bytes(&[]);
/// ```
/// Do not log it or send it anywhere but the store.
///
/// [`storage_bytes`]: PreparedActivation::storage_bytes
pub struct PreparedActivation {
  purpose: KeyPurpose,
  enrollment_id: [u8; 32],
  ctx_digest: [u8; 32],
  result_pair: PairId,
  secret: Zeroizing<Scalar>,
  device_share: ProjectivePoint,
  server_share: ProjectivePoint,
  group_key: ProjectivePoint,
}

/// Domain tag and version of [`PreparedActivation::storage_bytes`]. Distinct
/// from [`PairShare::export_secret`]'s.
const PREPARED_MAGIC: &[u8; 8] = b"rimeprp1";
const PREPARED_LEN: usize = 8 + 1 + 32 + 32 + 32 + 32 + 33 + 33 + 33;

impl PreparedActivation {
  /// The storage form, to be written (by the store, encrypted) in the same
  /// transaction as the active state:
  /// `"rimeprp1" | purpose | enrollment_id | ctx_digest | result_pair |
  /// secret | D' | S' | A` (fixed length; points compressed SEC1).
  ///
  /// # Errors
  ///
  /// Fails only for an identity point, which a verified activation never has.
  pub fn storage_bytes(&self) -> Result<Zeroizing<Vec<u8>>> {
    let mut out = Zeroizing::new(Vec::with_capacity(PREPARED_LEN));
    out.extend_from_slice(PREPARED_MAGIC);
    out.push(match self.purpose {
      KeyPurpose::User => 1,
      KeyPurpose::Signer => 2,
    });
    out.extend_from_slice(&self.enrollment_id);
    out.extend_from_slice(&self.ctx_digest);
    out.extend_from_slice(&self.result_pair.to_bytes());
    out.extend_from_slice(Zeroizing::new(self.secret.to_bytes()).as_slice());
    for p in [&self.device_share, &self.server_share, &self.group_key] {
      out.extend_from_slice(&point::encode_point(p)?);
    }
    Ok(out)
  }

  /// Parses [`PreparedActivation::storage_bytes`]. Private on purpose: only
  /// [`ServerEnrollment::open_stored`] (active records) decodes stored data,
  /// so a value read back from storage can never be passed to
  /// [`ServerEnrollment::mark_stored`], which accepts only what `activate`
  /// returned after verifying the proof and asking the registry.
  fn from_storage_bytes(bytes: &[u8]) -> Result<Self> {
    if bytes.len() != PREPARED_LEN {
      return Err(Error::Encoding("prepared activation length"));
    }
    let rest = bytes
      .strip_prefix(PREPARED_MAGIC)
      .ok_or(Error::Encoding("not a prepared activation"))?;
    let (purpose, rest) = rest.split_at(1);
    let purpose = match purpose[0] {
      1 => KeyPurpose::User,
      2 => KeyPurpose::Signer,
      _ => return Err(Error::Encoding("bad purpose")),
    };
    let take32 = |b: &[u8]| -> [u8; 32] { b[..32].try_into().unwrap_or([0; 32]) };
    let (enrollment_id, rest) = (take32(rest), &rest[32..]);
    let (ctx_digest, rest) = (take32(rest), &rest[32..]);
    let (result_pair, rest) = (take32(rest), &rest[32..]);
    let secret = point::scalar_from_be(&rest[..32])?;
    let rest = &rest[32..];
    let device_share = point::decode_point(&rest[..33])?;
    let server_share = point::decode_point(&rest[33..66])?;
    let group_key = point::decode_point(&rest[66..99])?;
    let prepared = Self {
      purpose,
      enrollment_id,
      ctx_digest,
      result_pair: PairId::from_bytes(result_pair),
      secret,
      device_share,
      server_share,
      group_key,
    };
    prepared.check()?;
    Ok(prepared)
  }

  /// The pair this activation produces.
  pub const fn pair_id(&self) -> PairId {
    self.result_pair
  }

  /// Internal consistency: the secret matches `S'`, the shares add up to
  /// `A`, `A` has even y, and the parts re-derive `result_pair`.
  fn check(&self) -> Result<()> {
    if ProjectivePoint::GENERATOR * *self.secret != self.server_share {
      return Err(Error::Reshare("prepared secret does not match its share"));
    }
    check_sum(&self.device_share, &self.server_share, &self.group_key)?;
    if !point::has_even_y(&self.group_key) {
      return Err(Error::Reshare("group key must have even y"));
    }
    let key = PublicKey::from_bytes(point::x_only(&self.group_key))?;
    if PairId::derive(self.purpose, key, &self.device_share, &self.server_share)?
      != self.result_pair
    {
      return Err(Error::Reshare(
        "prepared parts do not match the result pair",
      ));
    }
    Ok(())
  }

  /// Checks that this activation is the given enrollment's.
  fn matches(&self, info: &EnrollmentInfo, ctx_digest: &[u8; 32]) -> bool {
    self.enrollment_id == info.enrollment_id
      && bool::from(self.ctx_digest.ct_eq(ctx_digest))
      && self.result_pair == info.result_pair
      && self.purpose == info.purpose
      && point::x_only(&self.group_key) == info.group_key.to_bytes()
  }

  fn into_share(self) -> Result<PairShare> {
    let share = PairShare::from_parts(
      self.purpose,
      Role::Server,
      &self.secret,
      &self.device_share,
      &self.server_share,
      &self.group_key,
    )?;
    if share.pair_id() != self.result_pair {
      return Err(Error::Reshare(
        "prepared parts do not match the result pair",
      ));
    }
    Ok(share)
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
  /// The record is already active: the proof of knowledge was verified
  /// again (the test signature is not, its nonce is gone), and this is the
  /// pair id. No secret is returned.
  AlreadyActive(PairId),
}

/// Result of [`ServerEnrollment::issue_storage_challenge`].
#[derive(Debug)]
pub enum IssuedChallenge {
  /// The record is pending: send `challenge` to the new device and put
  /// `nonce` in the nonce table (keyed by enrollment and challenge id),
  /// never in the record.
  Check {
    /// For the device.
    challenge: Box<StorageChallenge>,
    /// For the nonce table only.
    nonce: PersistedCheckNonce,
  },
  /// The record is already active: this is the pair id.
  AlreadyActive(PairId),
}

/// Result of [`ServerEnrollment::storage_challenge`].
#[derive(Debug)]
pub enum Challenge {
  /// The record is pending: send this to the new device.
  Check(Box<StorageChallenge>),
  /// The record is already active (e.g. the device lost the answer to its
  /// check): this is the pair id. Nothing else is released.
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
  fn new_pending(
    account: [u8; 32],
    source_pair: Option<PairId>,
    pending: PendingServerShare,
  ) -> Result<Self> {
    let info = EnrollmentInfo {
      enrollment_id: pending.binding.enrollment_id(),
      account,
      purpose: pending.binding.purpose(),
      group_key: pending.binding.group_key(),
      source_pair,
      result_pair: pending.result_pair()?,
    };
    Ok(Self {
      info,
      state: EnrollmentState::Pending(Box::new(pending)),
    })
  }

  /// A pending record for the first pair of a key (an import or a DKG: no
  /// source pair). The caller ([`crate::import`], [`crate::dkg`]) has checked
  /// the parts.
  pub(crate) fn pending_first(
    account: [u8; 32],
    binding: EnrollmentBinding,
    group_key: ProjectivePoint,
    secret: Zeroizing<Scalar>,
    device_share: ProjectivePoint,
  ) -> Result<Self> {
    let pending = PendingServerShare {
      binding,
      group_key,
      secret,
      expected_device_share: device_share,
      check: None,
    };
    let enrollment = Self::new_pending(account, None, pending)?;
    // The same checks as a prepared activation (secret, sum, even y, id).
    if let EnrollmentState::Pending(p) = &enrollment.state {
      p.check_share()?;
    }
    Ok(enrollment)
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

  /// Step 6, on the server: a storage challenge for the new device. The
  /// registry is asked first, with the same rule as
  /// [`ServerEnrollment::activate`] (so a pair the registry knows to be
  /// revoked is never reported as active, and the record moves to revoked).
  /// Then a pending record makes a fresh nonce (replacing any earlier,
  /// unanswered one) and keeps it; an active record answers with its pair
  /// id only.
  ///
  /// The nonce lives in this record. A server that answers the challenge in
  /// another request must persist it with the record (encrypted) and delete
  /// it before verifying the answer, like any signing nonce (see
  /// `docs/crypto-spike.md`).
  ///
  /// # Errors
  ///
  /// - [`Error::Lookup`] if the registry cannot answer (nothing changes).
  /// - [`Error::Reshare`] if the record is revoked, or the registry says it
  ///   is cancelled or revoked.
  pub fn storage_challenge<R: RngCore + CryptoRng>(
    &mut self,
    registry: &impl EnrollmentRegistry,
    rng: &mut R,
  ) -> Result<Challenge> {
    if self.is_revoked() {
      return Err(Error::Reshare("enrollment is revoked"));
    }
    self.check_registry(registry)?;
    match &mut self.state {
      EnrollmentState::Revoked => Err(Error::Reshare("enrollment is revoked")),
      EnrollmentState::Active { .. } => Ok(Challenge::AlreadyActive(self.info.result_pair)),
      EnrollmentState::Pending(pending) => {
        let share = pending.check_share()?;
        let mut challenge_id = [0u8; 32];
        rng.fill_bytes(&mut challenge_id);
        let (nonce, challenge) =
          storage_check::server_challenge(&share, &pending.binding, challenge_id, rng);
        pending.check = Some(nonce);
        Ok(Challenge::Check(Box::new(challenge)))
      }
    }
  }

  /// Step 6 for a server that keeps the record and the nonce apart (U1-b,
  /// `docs/architecture.md` 2.4): the same registry rule as
  /// [`ServerEnrollment::storage_challenge`], but the nonce is returned in
  /// its storage form, bound to this enrollment and `challenge_id` (chosen
  /// by the server, sent with the challenge), and nothing is kept in the
  /// record. Any nonce an earlier in-memory challenge left in the record is
  /// dropped. The answer is verified with
  /// [`ServerEnrollment::activate_with`].
  ///
  /// # Errors
  ///
  /// As [`ServerEnrollment::storage_challenge`].
  pub fn issue_storage_challenge<R: RngCore + CryptoRng>(
    &mut self,
    registry: &impl EnrollmentRegistry,
    challenge_id: [u8; 32],
    rng: &mut R,
  ) -> Result<IssuedChallenge> {
    if self.is_revoked() {
      return Err(Error::Reshare("enrollment is revoked"));
    }
    self.check_registry(registry)?;
    match &mut self.state {
      EnrollmentState::Revoked => Err(Error::Reshare("enrollment is revoked")),
      EnrollmentState::Active { .. } => Ok(IssuedChallenge::AlreadyActive(self.info.result_pair)),
      EnrollmentState::Pending(pending) => {
        pending.check = None;
        let share = pending.check_share()?;
        let (nonce, challenge) =
          storage_check::server_challenge(&share, &pending.binding, challenge_id, rng);
        let nonce = PersistedCheckNonce::new(self.info.enrollment_id, challenge_id, &nonce)?;
        Ok(IssuedChallenge::Check {
          challenge: Box::new(challenge),
          nonce,
        })
      }
    }
  }

  /// Step 7, on the server. A revoked record refuses at once.
  ///
  /// Pending: the outstanding challenge's nonce is taken out first (so it is
  /// used at most once, whatever happens next), then the check must answer
  /// that challenge, the proof of knowledge must verify for the expected
  /// device share, and the test signature (the device's share from its
  /// stored copy, plus the server's pending share) must verify under the
  /// group key. Then the registry is asked once (see the type docs for which
  /// answers refuse which state). Only then is a [`PreparedActivation`]
  /// returned; the record stays pending until [`ServerEnrollment::mark_stored`].
  ///
  /// Active: the proof of knowledge is verified with the same transcript,
  /// the registry is asked, and only the pair id is returned.
  ///
  /// # Errors
  ///
  /// - [`Error::Lookup`] if the registry cannot answer: nothing is released,
  ///   the record stays pending (its challenge is spent: ask for a new one).
  /// - [`Error::Reshare`] if cancelled/revoked (the record moves to revoked)
  ///   or the record is already revoked.
  /// - [`Error::Check`] / [`Error::InvalidProof`] for a check that does not
  ///   answer this enrollment's outstanding challenge, or does not verify
  ///   (the record stays pending, the challenge is spent).
  pub fn activate(
    &mut self,
    check: &StorageCheck,
    registry: &impl EnrollmentRegistry,
  ) -> Result<Activation> {
    let nonce = match &mut self.state {
      EnrollmentState::Pending(pending) => Some(
        pending
          .check
          .take()
          .ok_or(Error::Check("no outstanding storage challenge"))?,
      ),
      _ => None,
    };
    self.activate_inner(check, nonce, registry)
  }

  /// Step 7 with the challenge's nonce from the nonce table (U1-b): the
  /// same as [`ServerEnrollment::activate`], except that the nonce is the
  /// one passed in, used once, and the record (as persisted) holds none.
  /// The nonce must be this enrollment's and answer the challenge the check
  /// answers (`challenge_id`); otherwise it is dropped unused and the check
  /// refused. An active record ignores the nonce (it is dropped).
  ///
  /// # Errors
  ///
  /// As [`ServerEnrollment::activate`]; [`Error::Check`] for a nonce of
  /// another enrollment or challenge.
  pub fn activate_with(
    &mut self,
    check: &StorageCheck,
    nonce: ConsumedCheckNonce,
    registry: &impl EnrollmentRegistry,
  ) -> Result<Activation> {
    let nonce = match &self.state {
      EnrollmentState::Pending(_) => {
        if !bool::from(nonce.enrollment_id.ct_eq(&self.info.enrollment_id))
          || !bool::from(nonce.challenge_id.ct_eq(&check.challenge.challenge_id))
        {
          return Err(Error::Check("nonce is for another challenge"));
        }
        Some(nonce.nonce)
      }
      _ => None,
    };
    self.activate_inner(check, nonce, registry)
  }

  fn activate_inner(
    &mut self,
    check: &StorageCheck,
    nonce: Option<ServerCheckNonce>,
    registry: &impl EnrollmentRegistry,
  ) -> Result<Activation> {
    match &mut self.state {
      EnrollmentState::Revoked => return Err(Error::Reshare("enrollment is revoked")),
      EnrollmentState::Active {
        ctx_digest,
        device_share,
      } => {
        drop(nonce);
        storage_check::verify_confirmation(ctx_digest, device_share, &check.confirmation)?;
      }
      EnrollmentState::Pending(pending) => {
        let nonce = nonce.ok_or(Error::Check("no outstanding storage challenge"))?;
        storage_check::verify_confirmation(
          pending.binding.ctx_digest(),
          &pending.expected_device_share,
          &check.confirmation,
        )?;
        let share = pending.check_share()?;
        storage_check::server_verify(&share, &pending.binding, nonce, check)?;
      }
    }
    self.check_registry(registry)?;
    match &self.state {
      EnrollmentState::Pending(pending) => {
        Ok(Activation::Prepared(Box::new(pending.prepare(&self.info)?)))
      }
      _ => Ok(Activation::AlreadyActive(self.info.result_pair)),
    }
  }

  /// T2's record (`docs/architecture.md` 4.1): the storage form of this
  /// record **as it will be** once `prepared` is committed (active), so the
  /// store can write it together with [`PreparedActivation::storage_bytes`]
  /// in one transaction, before [`ServerEnrollment::mark_stored`] makes the
  /// share usable in memory. Nothing changes here and no share is
  /// returned. After a restart the committed pair loads with
  /// [`ServerEnrollment::open_stored`] on this record; if T2 does not
  /// commit, the stored record is still the pending one.
  ///
  /// # Errors
  ///
  /// Fails unless the record is pending and `prepared` is this
  /// enrollment's activation.
  pub fn active_record_bytes(&self, prepared: &PreparedActivation) -> Result<Zeroizing<Vec<u8>>> {
    let EnrollmentState::Pending(pending) = &self.state else {
      return Err(Error::Reshare("enrollment is not pending"));
    };
    let ctx_digest = *pending.binding.ctx_digest();
    if !prepared.matches(&self.info, &ctx_digest)
      || prepared.device_share != pending.expected_device_share
    {
      return Err(Error::Reshare(
        "prepared activation is for another enrollment",
      ));
    }
    Self {
      info: self.info.clone(),
      state: EnrollmentState::Active {
        ctx_digest,
        device_share: pending.expected_device_share,
      },
    }
    .to_bytes()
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
    let ctx_digest = *pending.binding.ctx_digest();
    if !prepared.matches(&self.info, &ctx_digest) {
      return Err(Error::Reshare(
        "prepared activation is for another enrollment",
      ));
    }
    let device_share = pending.expected_device_share;
    let share = prepared.into_share()?;
    self.state = EnrollmentState::Active {
      ctx_digest,
      device_share,
    };
    Ok(share)
  }

  /// Opens a committed share from its stored bytes (the
  /// [`PreparedActivation::storage_bytes`] written with the active state).
  /// Decoding happens only here, and only while this record is active and
  /// for its own activation; a pending or revoked record refuses.
  ///
  /// # Errors
  ///
  /// Fails unless the record is active and the bytes are a valid stored
  /// activation of this enrollment.
  pub fn open_stored(&self, stored: &[u8]) -> Result<PairShare> {
    let EnrollmentState::Active {
      ctx_digest,
      device_share,
    } = &self.state
    else {
      return Err(Error::Reshare("enrollment is not active"));
    };
    let prepared = PreparedActivation::from_storage_bytes(stored)?;
    if !prepared.matches(&self.info, ctx_digest) || prepared.device_share != *device_share {
      return Err(Error::Reshare(
        "stored activation is for another enrollment",
      ));
    }
    prepared.into_share()
  }

  /// Moves this record to revoked (from any state); the public facts stay.
  /// The server must also record the revocation in the registry and delete
  /// everything listed under revocation in `docs/crypto-spike.md`.
  pub fn revoke(&mut self) {
    self.state = EnrollmentState::Revoked;
  }
}

const STATE_PENDING: u8 = 1;
const STATE_ACTIVE: u8 = 2;
const STATE_REVOKED: u8 = 3;

impl ServerEnrollment {
  /// `info ‖ state ‖ state data` (see [`crate::persist`]). A pending
  /// record writes its pending secret, never a check nonce.
  pub(crate) fn write_record(&self, w: &mut Writer) -> Result<()> {
    let info = &self.info;
    w.bytes(&info.enrollment_id);
    w.bytes(&info.account);
    w.purpose(info.purpose);
    w.bytes(&info.group_key.to_bytes());
    match info.source_pair {
      Some(pair) => {
        w.u8(1);
        w.bytes(&pair.to_bytes());
      }
      None => w.u8(0),
    }
    w.bytes(&info.result_pair.to_bytes());
    match &self.state {
      EnrollmentState::Pending(pending) => {
        w.u8(STATE_PENDING);
        w.bytes(pending.binding.ctx_digest());
        w.scalar(&pending.secret);
        w.point(&pending.expected_device_share)?;
      }
      EnrollmentState::Active {
        ctx_digest,
        device_share,
      } => {
        w.u8(STATE_ACTIVE);
        w.bytes(ctx_digest);
        w.point(device_share)?;
      }
      EnrollmentState::Revoked => w.u8(STATE_REVOKED),
    }
    Ok(())
  }

  /// Inverse of [`ServerEnrollment::write_record`], with the record's
  /// checks: a pending share rebuilds into a valid server share (secret,
  /// sum, even y) whose pair id is the record's result pair.
  pub(crate) fn read_record(r: &mut Reader<'_>) -> Result<Self> {
    let enrollment_id: [u8; 32] = r.array()?;
    let account: [u8; 32] = r.array()?;
    let purpose = r.purpose()?;
    let group_key = r.public_key()?;
    let source_pair = if r.bool()? { Some(r.pair_id()?) } else { None };
    let result_pair = r.pair_id()?;
    let info = EnrollmentInfo {
      enrollment_id,
      account,
      purpose,
      group_key,
      source_pair,
      result_pair,
    };
    let state = match r.u8()? {
      STATE_PENDING => {
        let ctx_digest: [u8; 32] = r.array()?;
        let secret = r.scalar()?;
        let expected_device_share = r.point()?;
        let pending = PendingServerShare {
          binding: EnrollmentBinding::new(ctx_digest, purpose, group_key, enrollment_id),
          group_key: group_key.point()?,
          secret,
          expected_device_share,
          check: None,
        };
        pending.check_share()?;
        if pending.result_pair()? != result_pair {
          return Err(Error::Persist("pending share is not the record's pair"));
        }
        EnrollmentState::Pending(Box::new(pending))
      }
      STATE_ACTIVE => EnrollmentState::Active {
        ctx_digest: r.array()?,
        device_share: r.point()?,
      },
      STATE_REVOKED => EnrollmentState::Revoked,
      _ => return Err(Error::Encoding("bad enrollment state")),
    };
    Ok(Self { info, state })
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
  use super::{ForNewDevice, ForServer, ServerToNewDevice};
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
