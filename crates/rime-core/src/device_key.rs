//! The device key: one ordinary secp256k1 key per device (and per recovery
//! kit), kept only in that device's storage (`docs/architecture.md` 1, U1-e).
//!
//! It is **not** part of any FROST pair and never signs a Nostr event. It
//! does three things, each with its own domain:
//!
//! - signs API requests ([`DeviceKey::sign_request`]): BIP-340 over
//!   `rime_api::auth::signing_digest` (tag `rime/api/v1/request`), checked
//!   by the server with [`verify_request`];
//! - signs permission-log headers (`sync`, tag `rime/sync/v1/header`,
//!   crate-private);
//! - runs plain ECDH with another device key for the sealed boxes between
//!   devices ([`crate::channel`]) and the permission log's key wraps
//!   (`sync`), crate-private.
//!
//! There is no public "sign these 32 bytes": the two digests it signs are
//! tagged hashes that only `rime-api`'s canonical request form and this
//! crate's log header can produce, and neither is a Nostr event id (that is
//! the SHA-256 of a JSON array starting with `[0,`).
//!
//! ```compile_fail
//! // Crate-private: no caller can sign an arbitrary digest.
//! let _ = rime_core::device_key::DeviceKey::sign_digest;
//! ```
//!
//! REVIEW: thin glue over `k256`'s BIP-340 implementation (randomized
//! `aux_rand`); the ECDH is `d·lift_x(P)`, x coordinate only.

use k256::elliptic_curve::Group;
use k256::schnorr::{Signature, SigningKey, VerifyingKey};
use rand_core::{CryptoRng, RngCore};
use rime_api::auth::{Nonce16, RequestAuth, RequestToSign, signing_digest};
use rime_api::{Hex32, Hex64};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::share::PublicKey;
use crate::wire::{HEADER_LEN, Kind, Reader, Writer};

/// A device's own key. Zeroized on drop (`k256`'s `SigningKey`); not
/// `Clone`.
pub struct DeviceKey {
  key: SigningKey,
  public: PublicKey,
}

impl std::fmt::Debug for DeviceKey {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("DeviceKey")
      .field("public", &self.public)
      .finish_non_exhaustive()
  }
}

/// A digest the device key may sign. Built only inside this crate, from a
/// canonical request ([`DeviceKey::sign_request`]) or a log header (`sync`).
pub(crate) struct DeviceKeyMessage([u8; 32]);

impl DeviceKeyMessage {
  /// A permission-log header digest (`sync` only).
  pub(crate) const fn sync_header(digest: [u8; 32]) -> Self {
    Self(digest)
  }

  /// A recovery kit's grant of the publishing right (`sync` only).
  pub(crate) const fn recovery_grant(digest: [u8; 32]) -> Self {
    Self(digest)
  }
}

const EXPORT_LEN: usize = HEADER_LEN + 32;

impl DeviceKey {
  /// A fresh key.
  pub fn generate<R: RngCore + CryptoRng>(rng: &mut R) -> Self {
    Self::from_signing(SigningKey::random(rng))
  }

  fn from_signing(key: SigningKey) -> Self {
    let x: [u8; 32] = key.verifying_key().to_bytes().into();
    // A BIP-340 verifying key is a valid x-only key by construction.
    let public = PublicKey::from_bytes(x).unwrap_or_else(|_| unreachable!());
    Self { key, public }
  }

  /// The x-only public key (what the server and the other devices know).
  pub const fn public_key(&self) -> PublicKey {
    self.public
  }

  /// The secret, for this device's own storage only (`IndexedDB`, or the
  /// recovery kit file): `"rime" ‖ kind ‖ version ‖ secret` (the secret
  /// normalised to the even-y key, as BIP-340 uses it).
  pub fn export_secret(&self) -> Zeroizing<Vec<u8>> {
    let mut w = Writer::new(Kind::DeviceKeySecret, EXPORT_LEN);
    let bytes = Zeroizing::new(<[u8; 32]>::from(self.key.to_bytes()));
    w.bytes(bytes.as_slice());
    w.finish()
  }

  /// Inverse of [`DeviceKey::export_secret`].
  ///
  /// # Errors
  ///
  /// Fails on another kind or length, or a scalar that is zero or not below
  /// the group order.
  pub fn import_secret(bytes: &[u8]) -> Result<Self> {
    let mut r = Reader::open(bytes, Kind::DeviceKeySecret, EXPORT_LEN)?;
    let secret = Zeroizing::new(r.array::<32>()?);
    r.finish()?;
    let key =
      SigningKey::from_bytes(secret.as_slice()).map_err(|_| Error::Encoding("not a device key"))?;
    let imported = Self::from_signing(key);
    // An export is always the even-y secret; anything else is another
    // encoding of the same key.
    if Zeroizing::new(<[u8; 32]>::from(imported.key.to_bytes())).as_slice() != secret.as_slice() {
      return Err(Error::Encoding("not the canonical device key"));
    }
    Ok(imported)
  }

  /// Signs an API request (`docs/architecture.md` 4.1) and returns the
  /// `Authorization` header's parts. `req.key` must be this key.
  ///
  /// # Errors
  ///
  /// [`Error::Auth`] if the request is not in the canonical form
  /// (`rime_api::auth::signing_digest`) or names another key.
  pub fn sign_request<R: RngCore + CryptoRng>(
    &self,
    req: &RequestToSign<'_>,
    rng: &mut R,
  ) -> Result<RequestAuth> {
    if req.key.to_bytes() != self.public.to_bytes() {
      return Err(Error::Auth("request names another device key"));
    }
    let digest = signing_digest(req).map_err(|_| Error::Auth("request is not canonical"))?;
    let sig = self.sign_digest(&DeviceKeyMessage(digest), rng)?;
    Ok(RequestAuth {
      key: req.key.clone(),
      ts: req.ts,
      nonce: req.nonce.clone(),
      sig: Hex64::from_bytes(&sig),
    })
  }

  /// BIP-340 over one of the digests above, with fresh `aux_rand`.
  pub(crate) fn sign_digest<R: RngCore + CryptoRng>(
    &self,
    message: &DeviceKeyMessage,
    rng: &mut R,
  ) -> Result<[u8; 64]> {
    let mut aux = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(aux.as_mut_slice());
    let sig = self
      .key
      .sign_raw(&message.0, &aux)
      .map_err(|_| Error::Auth("signing failed"))?;
    Ok(sig.to_bytes())
  }

  /// `x(d·P)` for another device key `P` (lifted to even y; the x
  /// coordinate does not depend on either sign).
  pub(crate) fn ecdh_x(&self, peer: PublicKey) -> Result<Zeroizing<[u8; 32]>> {
    let p = peer.point()?;
    let shared = p * self.key.as_nonzero_scalar().as_ref();
    if bool::from(shared.is_identity()) {
      return Err(Error::InvalidPublicKey);
    }
    Ok(Zeroizing::new(point::x_only(&shared)))
  }

  #[cfg(all(test, not(target_arch = "wasm32")))]
  pub(crate) fn from_secret_for_tests(secret: &[u8; 32]) -> Self {
    Self::from_signing(SigningKey::from_bytes(secret).unwrap_or_else(|_| unreachable!()))
  }
}

/// BIP-340 check of a signature by `key` over a digest of this crate's.
pub(crate) fn verify_digest(key: PublicKey, digest: &[u8; 32], sig: &[u8; 64]) -> Result<()> {
  let key = VerifyingKey::from_bytes(&key.to_bytes()).map_err(|_| Error::InvalidPublicKey)?;
  let sig = Signature::try_from(sig.as_slice()).map_err(|_| Error::InvalidSignature)?;
  key
    .verify_raw(digest, &sig)
    .map_err(|_| Error::InvalidSignature)
}

/// Server side of the request authentication: checks the signature in
/// `auth` over the canonical request built from `auth`'s own key, time and
/// nonce plus what the server received (`origin` is the server's
/// **configured** public origin). Returns the device key that signed.
///
/// Only the signature: the server still checks the freshness of `auth.ts`
/// (`rime_api::auth::is_fresh`) before, and records `(key, nonce)` in its
/// replay table after (`docs/architecture.md` 4.1).
///
/// # Errors
///
/// [`Error::Auth`] if the request is not canonical, [`Error::InvalidPublicKey`]
/// for a key that is not on the curve, [`Error::InvalidSignature`] if the
/// signature does not verify.
pub fn verify_request(
  auth: &RequestAuth,
  origin: &str,
  method: &str,
  target: &str,
  body: &[u8],
) -> Result<PublicKey> {
  let req = RequestToSign {
    origin,
    method,
    target,
    body,
    key: &auth.key,
    ts: auth.ts,
    nonce: &auth.nonce,
  };
  let digest = signing_digest(&req).map_err(|_| Error::Auth("request is not canonical"))?;
  let key = PublicKey::from_bytes(auth.key.to_bytes())?;
  verify_digest(key, &digest, &auth.sig.to_bytes())?;
  Ok(key)
}

/// The device key as the API writes it.
pub fn key_hex(key: PublicKey) -> Hex32 {
  Hex32::from_bytes(&key.to_bytes())
}

/// A fresh request nonce (16 random bytes).
pub fn request_nonce<R: RngCore + CryptoRng>(rng: &mut R) -> Nonce16 {
  let mut bytes = [0u8; 16];
  rng.fill_bytes(&mut bytes);
  Nonce16::from_bytes(&bytes)
}
