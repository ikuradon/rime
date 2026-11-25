//! Two-party FROST signing of Nostr events (BIP-340, no Taproot tweak).
//!
//! Flow (either side can be the coordinator; the messages are public):
//! 1. Both sides call [`commit`] and exchange the [`Commitment`]s.
//! 2. Both sides call [`sign_event`] with the *event itself* (not a hash): each
//!    side recomputes the id, checks the per-key policy and only then signs.
//! 3. Whoever collects both [`SignatureShare`]s calls [`aggregate`], which also
//!    verifies the final signature against the group key.
//!
//! There is deliberately no "sign this 32-byte hash" entry point.
//!
//! Nonces: [`Nonce`] is neither `Clone` nor serialisable, and [`sign_event`]
//! takes it by value, so a nonce cannot be used for two signatures by
//! construction. FROST zeroizes the nonce when it is dropped. A server that
//! keeps nonces between requests must additionally make sure that a stored
//! nonce is deleted before (not after) its signature share is released.

use std::collections::BTreeMap;

use frost_secp256k1_tr as frost;
use rand_core::{CryptoRng, RngCore};

use crate::error::{Error, Result};
use crate::event::{KIND_NIP46, SignedEvent, UnsignedEvent};
use crate::share::{KeyPurpose, PairId, PairShare, Role};

/// One-time signing nonce. Consumed by [`sign_event`].
pub struct Nonce {
  pair: PairId,
  purpose: KeyPurpose,
  role: Role,
  nonces: frost::round1::SigningNonces,
}

impl std::fmt::Debug for Nonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Nonce")
      .field("pair", &self.pair)
      .field("purpose", &self.purpose)
      .field("role", &self.role)
      .finish_non_exhaustive()
  }
}

/// Public commitment to a [`Nonce`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Commitment {
  role: Role,
  commitments: frost::round1::SigningCommitments,
}

impl Commitment {
  /// Which side made this commitment.
  pub const fn role(&self) -> Role {
    self.role
  }
}

/// One side's signature share.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignatureShare {
  role: Role,
  share: frost::round2::SignatureShare,
}

/// Round 1: a fresh nonce and its commitment.
pub fn commit<R: RngCore + CryptoRng>(share: &PairShare, rng: &mut R) -> (Nonce, Commitment) {
  let (nonces, commitments) = frost::round1::commit(share.key_package().signing_share(), rng);
  (
    Nonce {
      pair: share.pair_id(),
      purpose: share.purpose(),
      role: share.role(),
      nonces,
    },
    Commitment {
      role: share.role(),
      commitments,
    },
  )
}

/// Which events each key may sign.
fn check_policy(share: &PairShare, event: &UnsignedEvent) -> Result<()> {
  if event.pubkey != share.public_key() {
    return Err(Error::Policy("event pubkey is not this key"));
  }
  match (share.purpose(), event.kind == KIND_NIP46) {
    (KeyPurpose::Signer, false) => Err(Error::Policy("key B only signs kind 24133")),
    (KeyPurpose::User, true) => Err(Error::Policy("key A does not sign kind 24133")),
    _ => Ok(()),
  }
}

fn signing_package(
  event: &UnsignedEvent,
  device: &Commitment,
  server: &Commitment,
) -> Result<frost::SigningPackage> {
  if device.role != Role::Device || server.role != Role::Server {
    return Err(Error::WrongRole("commitments must be (device, server)"));
  }
  let commitments = BTreeMap::from([
    (Role::Device.identifier(), device.commitments),
    (Role::Server.identifier(), server.commitments),
  ]);
  Ok(frost::SigningPackage::new(commitments, &event.id()))
}

/// Round 2: this side's signature share for `event`. Consumes the nonce.
///
/// # Errors
///
/// Fails on a policy violation ([`Error::Policy`]), mixed roles or purposes,
/// or if FROST rejects the package (e.g. the nonce does not match its
/// commitment).
pub fn sign_event(
  share: &PairShare,
  nonce: Nonce,
  event: &UnsignedEvent,
  device: &Commitment,
  server: &Commitment,
) -> Result<SignatureShare> {
  if nonce.role != share.role() {
    return Err(Error::WrongRole("nonce belongs to the other side"));
  }
  if nonce.purpose != share.purpose() {
    return Err(Error::PurposeMismatch);
  }
  if nonce.pair != share.pair_id() {
    return Err(Error::WrongRole("nonce belongs to another pair"));
  }
  check_policy(share, event)?;
  let package = signing_package(event, device, server)?;
  // `round2::sign` checks that our commitment in the package matches `nonce`.
  // Plain `sign`, never `sign_with_tweak`: Nostr keys are not Taproot outputs.
  let result = frost::round2::sign(&package, &nonce.nonces, share.key_package());
  drop(nonce);
  Ok(SignatureShare {
    role: share.role(),
    share: result?,
  })
}

/// Combines both shares and verifies the BIP-340 signature against the group
/// key.
///
/// # Errors
///
/// Fails on a policy violation, mixed roles, an invalid share (FROST cheater
/// detection) or an invalid final signature.
pub fn aggregate(
  share: &PairShare,
  event: &UnsignedEvent,
  device: &Commitment,
  server: &Commitment,
  device_share: &SignatureShare,
  server_share: &SignatureShare,
) -> Result<SignedEvent> {
  check_policy(share, event)?;
  if device_share.role != Role::Device || server_share.role != Role::Server {
    return Err(Error::WrongRole(
      "signature shares must be (device, server)",
    ));
  }
  let package = signing_package(event, device, server)?;
  let shares = BTreeMap::from([
    (Role::Device.identifier(), device_share.share),
    (Role::Server.identifier(), server_share.share),
  ]);
  let signature = frost::aggregate(&package, &shares, share.public_package())?;
  let id = event.id();
  share
    .public_package()
    .verifying_key()
    .verify(&id, &signature)?;
  let sig: [u8; 64] = signature
    .serialize()?
    .as_slice()
    .try_into()
    .map_err(|_| Error::Encoding("signature length"))?;
  Ok(SignedEvent {
    event: event.clone(),
    id,
    sig,
  })
}
