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
//! **Limit:** whoever knew the `nsec` before the import still knows it. They
//! can sign as A and decrypt A's messages without Rime, forever. The import
//! does not make a leaked key safe; the UI must say so (see
//! `docs/crypto-spike.md`).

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
/// import.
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
/// order).
#[allow(
  clippy::op_ref,
  reason = "secret scalars are multiplied by reference so no by-value copy is passed"
)]
pub fn import_nsec<R: RngCore + CryptoRng>(
  nsec: Zeroizing<String>,
  account: [u8; 32],
  enrollment_id: [u8; 32],
  rng: &mut R,
) -> Result<NsecImport> {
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
