//! Generation of a new key (A or B) as a 2-of-2 pair between the first device
//! and the server, with FROST's DKG (Pedersen DKG with proofs of knowledge,
//! RFC 9591 appendix / ZF `frost-core::keys::dkg`). No dealer: the full secret
//! never exists anywhere.
//!
//! Each side calls [`part1`], sends the round-1 package to the other, calls
//! [`part2`] with the peer's round-1 package, sends the round-2 package (this
//! one is secret and must go over an encrypted, authenticated channel), and
//! finally calls [`part3`].
//!
//! `frost-secp256k1-tr` adds the BIP-341 "unspendable script path" tweak to the
//! DKG result (`post_dkg`), so the group key is `Q = P + H_TapTweak(P)·G` where
//! `P` is the plain DKG key. `Q` is what we publish as the Nostr key; signing
//! never applies another tweak (see `sign.rs`).

use std::collections::BTreeMap;

use frost_secp256k1_tr as frost;
use rand_core::{CryptoRng, RngCore};

pub use frost::keys::dkg::{round1::Package as Round1Package, round2::Package as Round2Package};

use crate::error::{Error, Result};
use crate::share::{KeyPurpose, PairShare, Role};

/// Secret state after [`part1`]. Not `Clone`: use it once.
#[derive(Debug)]
pub struct Part1State {
  purpose: KeyPurpose,
  role: Role,
  secret: frost::keys::dkg::round1::SecretPackage,
}

/// Secret state after [`part2`]. Not `Clone`: use it once.
#[derive(Debug)]
pub struct Part2State {
  purpose: KeyPurpose,
  role: Role,
  secret: frost::keys::dkg::round2::SecretPackage,
  peer_round1: Round1Package,
}

/// Starts the DKG for `purpose` as `role`.
///
/// # Errors
///
/// Fails if FROST rejects the parameters.
pub fn part1<R: RngCore + CryptoRng>(
  purpose: KeyPurpose,
  role: Role,
  rng: &mut R,
) -> Result<(Part1State, Round1Package)> {
  let (secret, package) = frost::keys::dkg::part1(role.identifier(), 2, 2, rng)?;
  Ok((
    Part1State {
      purpose,
      role,
      secret,
    },
    package,
  ))
}

/// Checks the peer's round-1 package (proof of knowledge) and computes the
/// secret round-2 package for the peer.
///
/// # Errors
///
/// Fails if the peer's proof of knowledge or package is invalid.
pub fn part2(
  state: Part1State,
  peer_round1: &Round1Package,
) -> Result<(Part2State, Round2Package)> {
  let peer = state.role.other().identifier();
  let round1 = BTreeMap::from([(peer, peer_round1.clone())]);
  let (secret, mut out) = frost::keys::dkg::part2(state.secret, &round1)?;
  let package = out
    .remove(&peer)
    .ok_or(Error::InvalidShare("no round-2 package for peer"))?;
  Ok((
    Part2State {
      purpose: state.purpose,
      role: state.role,
      secret,
      peer_round1: peer_round1.clone(),
    },
    package,
  ))
}

/// Verifies the peer's round-2 share against its commitment and returns this
/// party's half of the new pair.
///
/// # Errors
///
/// Fails if the peer's share does not match its commitment, or the result is inconsistent.
pub fn part3(state: Part2State, peer_round2: &Round2Package) -> Result<PairShare> {
  let peer = state.role.other().identifier();
  let round1 = BTreeMap::from([(peer, state.peer_round1)]);
  let round2 = BTreeMap::from([(peer, peer_round2.clone())]);
  let (key_package, public) = frost::keys::dkg::part3(&state.secret, &round1, &round2)?;
  PairShare::new(state.purpose, state.role, key_package, public)
}
