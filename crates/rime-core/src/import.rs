//! Importing an existing Nostr key (`nsec`) as the first pair of key A.
//!
//! **REVIEW: own construction (a plain Shamir split by a trusted dealer, the
//! user's own device).**
//!
//! The split happens only on the user's trusted device (the WebApp), which
//! has the full key anyway: the user pasted it. Only the server's share
//! leaves the device ([`ForServerImport`], to be encrypted to the server);
//! the device keeps its [`PairShare`]. Nothing else about the `nsec`
//! survives the call.
//!
//! - **A is the original key, untweaked.** Unlike the DKG (whose result
//!   `frost-secp256k1-tr` tweaks in `post_dkg`), the split is built from the
//!   raw parts, so `A = x·G` exactly and the x-only key is the user's `npub`.
//! - **Even y.** If `x·G` has an odd y, the secret is negated first
//!   (`-x·G` has the same x coordinate), as the DKG path does with
//!   `into_even_y`. BIP-340 signers do the same; the `npub` does not change.
//! - **Split.** The pair is the line `f(z) = x + c·z` through the device at
//!   `z = 1` and the server at `z = 2`, like every pair: the device share
//!   `d = f(1)` is drawn uniformly at random and `s = f(2) = 2d − x`, so
//!   `λ_D·d + λ_S·s = 2d − s = x`. Each share on its own is uniform.
//! - **Only A.** The import makes key A. Key B (the NIP-46 transport key) is
//!   still made by its own DKG ([`crate::dkg`]).
//! - **Activation.** The server turns [`ForServerImport`] into a pending
//!   [`ServerEnrollment`] ([`server_accept_import`]) that activates through
//!   the same storage check as a reshare ([`crate::storage_check`]): the
//!   device stores its share, reads it back and signs the test message with
//!   it. After that the pair is an ordinary pair: devices are added, revoked
//!   and recovery kits made with [`crate::reshare`].
//!
//! Zeroization: see [`import_nsec`]. What is wiped is the input buffer and
//! every secret value this module names; compiler temporaries and copies
//! inside `k256`, FROST and bech32 are not (best effort).
//!
//! **Takeover proof** ([`TakeoverProof`], `docs/architecture.md` 4.2): while
//! the key is on the device, [`import_nsec`] also makes a proof of
//! knowledge of A's secret (serai `dleq` with the one generator `G`, i.e. a
//! Schnorr proof with a Blake2b transcript, label `rime/import/v1/takeover`)
//! bound to the server's origin, the account, the enrollment id, the import
//! context's digest and an expiry. If A turns out to be active in another
//! account, the device sends it to ask for a transfer. **It is not a BIP-340
//! signature**: its challenge is the transcript's, not
//! `BIP0340/challenge`, and its encoding has its own header and length. The
//! cooperative signing of A's pairs (`sign_event_id`, `sign_event`) only
//! makes BIP-340 signatures, so whoever can steer an existing pair of A
//! still cannot make this proof: it needs the whole secret.
//!
//! **Limit:** whoever knew the `nsec` before the import still knows it. They
//! can sign as A and decrypt A's messages without Rime, forever. The import
//! does not make a leaked key safe; the UI must say so (see
//! `docs/crypto-spike.md`).

use dleq::DLEqProof;
use flexible_transcript::{RecommendedTranscript, Transcript};
use k256::elliptic_curve::Field;
use k256::{ProjectivePoint, Scalar};
use rand_core::{CryptoRng, RngCore};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::reshare::ServerEnrollment;
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};
use crate::storage_check::EnrollmentBinding;
use crate::wire::{self, HEADER_LEN, Kind, Reader, Wire, Writer};

/// NIP-19 prefix of a secret key.
const NSEC_HRP: &str = "nsec";

/// Everything an import is bound to. Public. The `account` and the one-time
/// `enrollment_id` come from the server before the import; the group key is
/// the imported key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportContext {
  /// The account's opaque id.
  pub account: [u8; 32],
  /// One-time id of this import, issued by the server.
  pub enrollment_id: [u8; 32],
  /// The imported key: the user's `npub` (x-only), untweaked.
  pub group_key: PublicKey,
}

impl ImportContext {
  fn digest(&self) -> [u8; 32] {
    point::tagged_hash(
      "rime/import/v1/context",
      &[
        &self.account,
        KeyPurpose::User.label(),
        &self.group_key.to_bytes(),
        &self.enrollment_id,
      ],
    )
  }

  /// What the storage check of this import is bound to.
  pub fn binding(&self) -> EnrollmentBinding {
    EnrollmentBinding::new(
      self.digest(),
      KeyPurpose::User,
      self.group_key,
      self.enrollment_id,
    )
  }
}

/// Device → server (secret, encrypted to the server): the server's share of
/// the imported key's first pair, and the public parts it needs to check
/// it. The device drops it once sent.
pub struct ForServerImport {
  pub(crate) ctx: ImportContext,
  pub(crate) secret: Zeroizing<Scalar>,
  pub(crate) device_share: ProjectivePoint,
  pub(crate) server_share: ProjectivePoint,
}

impl std::fmt::Debug for ForServerImport {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("ForServerImport")
      .field("ctx", &self.ctx)
      .finish_non_exhaustive()
  }
}

/// The result of [`import_nsec`], on the device.
#[derive(Debug)]
pub struct NsecImport {
  /// The import's context (send it with [`NsecImport::for_server`]; keep it
  /// for the storage check).
  pub context: ImportContext,
  /// The device's share of the first pair. Store it, read it back, and
  /// answer the storage check with what was read back; do not use it before
  /// the server has activated the pair.
  pub device: PairShare,
  /// The server's share, for the server only.
  pub for_server: ForServerImport,
  /// Proof that this device knew A's secret, for a transfer if A is active
  /// in another account (`TakeoverRequest`). Public; keep it until the
  /// import is active or `expires_at` passes.
  pub takeover: TakeoverProof,
}

/// Proof of knowledge of A's secret key for a transfer of A to this
/// import's account (see the module docs: not a BIP-340 signature).
#[derive(Clone, Debug)]
pub struct TakeoverProof {
  proof: DLEqProof<ProjectivePoint>,
}

fn takeover_transcript(
  origin: &str,
  ctx: &ImportContext,
  expires_at: u64,
) -> Result<RecommendedTranscript> {
  let a = ctx.group_key.point()?;
  let mut t = RecommendedTranscript::new(b"rime/import/v1/takeover");
  t.append_message(b"origin", origin.as_bytes());
  t.append_message(b"account", ctx.account);
  t.append_message(b"enrollment_id", ctx.enrollment_id);
  t.append_message(b"context", ctx.digest());
  t.append_message(b"expires_at", expires_at.to_be_bytes());
  t.append_message(b"user_key", point::encode_point(&a)?);
  Ok(t)
}

fn check_origin(origin: &str) -> Result<()> {
  rime_api::auth::check_origin(origin).map_err(|_| Error::Takeover("not a canonical origin"))
}

impl TakeoverProof {
  /// Checks the proof for a transfer of `ctx.group_key` (A) into
  /// `ctx.account` through enrollment `ctx.enrollment_id`, asked at the
  /// server whose configured public origin is `origin`, valid until
  /// `expires_at` (inclusive) and checked at `now`. The server also bounds
  /// `expires_at` (how far ahead it accepts) by its own policy.
  ///
  /// # Errors
  ///
  /// [`Error::Takeover`] if the proof has expired, the origin is not
  /// canonical, or the proof does not verify for exactly these values.
  pub fn verify(&self, origin: &str, ctx: &ImportContext, expires_at: u64, now: u64) -> Result<()> {
    check_origin(origin)?;
    if now > expires_at {
      return Err(Error::Takeover("expired"));
    }
    let a = ctx.group_key.point()?;
    self
      .proof
      .verify(
        &mut takeover_transcript(origin, ctx, expires_at)?,
        &[ProjectivePoint::GENERATOR],
        &[a],
      )
      .map_err(|_| Error::Takeover("proof does not verify"))
  }
}

impl Wire for TakeoverProof {
  const KIND: Kind = Kind::TakeoverProof;
  const MAX_LEN: usize = HEADER_LEN + 64;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.proof.serialize());
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      proof: wire::read_proof(r)?,
    })
  }
}

/// Decodes a NIP-19 `nsec` into the secret scalar. Rejects anything but a
/// Bech32 (not Bech32m) string with prefix `nsec`, exactly 32 data bytes
/// with zero padding, and a scalar in `1..n`.
fn decode_nsec(nsec: &str) -> Result<Zeroizing<Scalar>> {
  use bech32::primitives::decode::CheckedHrpstring;
  use bech32::{Bech32, Hrp};

  // Map every library error to a fixed message: its errors can carry
  // characters or checksum residues of the input.
  let checked =
    CheckedHrpstring::new::<Bech32>(nsec).map_err(|_| Error::Nsec("not a valid bech32 string"))?;
  let hrp = Hrp::parse(NSEC_HRP).map_err(|_| Error::Nsec("prefix"))?;
  if checked.hrp() != hrp {
    return Err(Error::Nsec("prefix is not nsec"));
  }
  checked
    .validate_segwit_padding()
    .map_err(|_| Error::Nsec("bad padding"))?;
  let mut bytes = Zeroizing::new([0u8; 32]);
  let mut len = 0usize;
  for byte in checked.byte_iter() {
    let slot = bytes.get_mut(len).ok_or(Error::Nsec("not 32 bytes long"))?;
    *slot = byte;
    len += 1;
  }
  if len != 32 {
    return Err(Error::Nsec("not 32 bytes long"));
  }
  let secret = point::scalar_from_be(bytes.as_slice())
    .map_err(|_| Error::Nsec("not below the curve order"))?;
  if bool::from(secret.is_zero()) {
    return Err(Error::Nsec("zero"));
  }
  Ok(secret)
}

/// Splits an existing key into the first pair of key A, on the user's
/// trusted device. This is the only function in Rime that takes an `nsec`;
/// it takes ownership so the string is zeroized when the call returns, and
/// it never puts the input, the key or any intermediate value into an error
/// or `Debug` output.
///
/// `account` and `enrollment_id` are the ones the server issued for this
/// import; `origin` is the server's public origin (as in
/// `rime_api::PairingInvite::server`) and `expires_at` the end of the
/// takeover proof's validity (see [`TakeoverProof`]).
///
/// The input must be the `nsec` alone (no surrounding whitespace); upper
/// case is accepted as Bech32 allows, mixed case is not.
///
/// # Zeroization
///
/// Wiped when this call returns (or, for the shares, when the returned
/// values are dropped): the `nsec` string's buffer as passed in, the decoded
/// 32 bytes, the secret scalar (negated in place for an odd y), and both
/// shares (`PairShare` through FROST's `KeyPackage`, `ForServerImport`
/// through `Zeroizing`).
///
/// **Not** covered, best effort only:
/// - copies the caller made before wrapping the string (an earlier
///   `String` reallocation, the JS string in the WebApp, the input field,
///   the clipboard);
/// - temporaries the compiler places on the stack or in registers: the
///   by-value field bytes `Scalar::from_repr` takes, the result of
///   negation and doubling before it is stored, the 5-bit groups and bytes
///   inside the bech32 iterators, and the copies FROST and `k256` make
///   internally (`Scalar` and `SigningShare` are `Copy`);
/// - anything the caller copies out of the returned values.
///
/// No error and no `Debug` output contains the input or a secret (tested by
/// formatting them and looking for the secret in the output).
///
/// # Errors
///
/// [`Error::Nsec`] if the string is not a valid `nsec` (wrong prefix,
/// checksum, length or padding; a zero scalar or one not below the curve
/// order); [`Error::Takeover`] if `origin` is not a canonical origin.
#[allow(
  clippy::op_ref,
  reason = "secret scalars are multiplied by reference so no by-value copy is passed"
)]
pub fn import_nsec<R: RngCore + CryptoRng>(
  nsec: Zeroizing<String>,
  account: [u8; 32],
  enrollment_id: [u8; 32],
  origin: &str,
  expires_at: u64,
  rng: &mut R,
) -> Result<NsecImport> {
  check_origin(origin)?;
  let mut x = decode_nsec(&nsec)?;
  drop(nsec);
  let g = ProjectivePoint::GENERATOR;
  // Scalars are passed by reference and updated in place, so every value
  // this function names lives in a `Zeroizing` (see "Zeroization").
  let original = g * &*x;
  // The npub is the x coordinate of x·G, whatever its y.
  let npub = PublicKey::from_bytes(point::x_only(&original))?;
  if !point::has_even_y(&original) {
    *x = x.negate();
  }
  let group = g * &*x;
  // The takeover proof, while the whole secret is here (it is A's: `x` is
  // already the even-y secret).
  let ctx_for_proof = ImportContext {
    account,
    enrollment_id,
    group_key: npub,
  };
  let takeover = TakeoverProof {
    proof: DLEqProof::prove(
      rng,
      &mut takeover_transcript(origin, &ctx_for_proof, expires_at)?,
      &[g],
      &x,
    ),
  };
  let device_secret = Zeroizing::new(Scalar::random(&mut *rng));
  let mut server_secret = Zeroizing::new(device_secret.double());
  *server_secret -= &*x;
  drop(x);
  if bool::from(device_secret.is_zero()) || bool::from(server_secret.is_zero()) {
    return Err(Error::InvalidShare("zero share"));
  }
  let device_share = g * &*device_secret;
  let server_share = g * &*server_secret;
  let device = PairShare::from_parts(
    KeyPurpose::User,
    Role::Device,
    &device_secret,
    &device_share,
    &server_share,
    &group,
  )?;
  drop(device_secret);
  // A must be the original key, x-only, untweaked.
  if !bool::from(device.public_key().to_bytes().ct_eq(&npub.to_bytes())) {
    return Err(Error::InvalidShare("imported key does not match the nsec"));
  }
  let context = ImportContext {
    account,
    enrollment_id,
    group_key: npub,
  };
  Ok(NsecImport {
    takeover,
    for_server: ForServerImport {
      ctx: context.clone(),
      secret: server_secret,
      device_share,
      server_share,
    },
    context,
    device,
  })
}

/// On the server: checks the import message against the account and
/// enrollment id it issued, and returns the pending enrollment of the first
/// pair. It activates through the storage check like any enrollment
/// ([`ServerEnrollment::storage_challenge`], [`ServerEnrollment::activate`],
/// [`ServerEnrollment::mark_stored`]).
///
/// The server cannot tell an import from a fresh random key, and does not
/// need to: it checks that its share matches `S`, that the shares
/// interpolate to the even-y key `A`, and that nothing is the identity.
///
/// # Errors
///
/// Fails if the message is for another account or enrollment id, or its
/// parts are inconsistent.
pub fn server_accept_import(
  account: &[u8; 32],
  enrollment_id: &[u8; 32],
  from_device: ForServerImport,
) -> Result<ServerEnrollment> {
  let ForServerImport {
    ctx,
    secret,
    device_share,
    server_share,
  } = from_device;
  if !bool::from(ctx.account.ct_eq(account)) || !bool::from(ctx.enrollment_id.ct_eq(enrollment_id))
  {
    return Err(Error::Reshare("import is for another enrollment"));
  }
  if ProjectivePoint::GENERATOR * *secret != server_share {
    return Err(Error::InvalidShare(
      "server secret does not match its share",
    ));
  }
  let group = ctx.group_key.point()?;
  // `PairShare::from_parts` (through the pending record's check) rejects the
  // identity, a sum other than A, and an odd y.
  ServerEnrollment::pending_first(*account, ctx.binding(), group, secret, device_share)
}

/// Test hooks that model a misbehaving device.
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod testing {
  use k256::{ProjectivePoint, Scalar};

  use super::ForServerImport;

  impl ForServerImport {
    /// A different server secret (its share follows, the sum does not).
    pub(crate) fn tamper_secret_for_tests(&mut self) {
      *self.secret += Scalar::ONE;
      self.server_share = ProjectivePoint::GENERATOR * *self.secret;
    }
    /// A server secret that does not match the server share.
    pub(crate) fn mismatch_secret_for_tests(&mut self) {
      *self.secret += Scalar::ONE;
    }
    pub(crate) fn secret_for_tests(&self) -> Scalar {
      *self.secret
    }
  }
}
