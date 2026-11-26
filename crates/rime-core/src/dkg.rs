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
//!
//! **Storage check (U1-c).** The DKG is bound to one enrollment
//! ([`DkgContext`]: account, enrollment id, purpose). The device's
//! [`part3`] returns its share with the [`EnrollmentBinding`] of the
//! storage check; the server's [`server_part3`] returns a **pending**
//! [`ServerEnrollment`], never a usable share: like an import or a
//! reshare, the pair becomes usable on the server only after the device has
//! answered the storage check with the share it read back from its storage
//! ([`ServerEnrollment::activate`], [`ServerEnrollment::mark_stored`]).
//!
//! REVIEW: the context digest `rime/dkg/v1/context` (account, purpose,
//! group key, enrollment id), separated by its tag from the import's and
//! the reshare's.

use std::collections::BTreeMap;

use frost_secp256k1_tr as frost;
use rand_core::{CryptoRng, RngCore};

pub use frost::keys::dkg::{round1::Package as Round1Package, round2::Package as Round2Package};

use crate::error::{Error, Result};
use crate::point;
use crate::reshare::ServerEnrollment;
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};
use crate::storage_check::EnrollmentBinding;

/// What a DKG is bound to: the account and the one-time enrollment id the
/// server issued for it, and the key it makes. Public.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DkgContext {
  /// The account's opaque id.
  pub account: [u8; 32],
  /// One-time id of this enrollment.
  pub enrollment_id: [u8; 32],
  /// A or B.
  pub purpose: KeyPurpose,
}

impl DkgContext {
  fn digest(&self, group_key: PublicKey) -> [u8; 32] {
    point::tagged_hash(
      "rime/dkg/v1/context",
      &[
        &self.account,
        self.purpose.label(),
        &group_key.to_bytes(),
        &self.enrollment_id,
      ],
    )
  }

  /// What the storage check of the pair with this group key is bound to.
  pub fn binding(&self, group_key: PublicKey) -> EnrollmentBinding {
    EnrollmentBinding::new(
      self.digest(group_key),
      self.purpose,
      group_key,
      self.enrollment_id,
    )
  }
}

/// The device's result of a DKG.
#[derive(Debug)]
pub struct DeviceDkg {
  /// The device's share. Store it and answer the storage check with what
  /// was read back (`storage_check::store_and_respond_async`); the server
  /// does not sign with the pair before that.
  pub share: PairShare,
  /// What the storage check is bound to.
  pub binding: EnrollmentBinding,
}

/// Secret state after [`part1`]. Not `Clone`: use it once.
#[derive(Debug)]
pub struct Part1State {
  ctx: DkgContext,
  role: Role,
  secret: frost::keys::dkg::round1::SecretPackage,
}

/// Secret state after [`part2`]. Not `Clone`: use it once.
#[derive(Debug)]
pub struct Part2State {
  ctx: DkgContext,
  role: Role,
  secret: frost::keys::dkg::round2::SecretPackage,
  peer_round1: Round1Package,
}

/// Starts the DKG for `ctx` as `role`.
///
/// # Errors
///
/// Fails if FROST rejects the parameters.
pub fn part1<R: RngCore + CryptoRng>(
  ctx: &DkgContext,
  role: Role,
  rng: &mut R,
) -> Result<(Part1State, Round1Package)> {
  let (secret, package) = frost::keys::dkg::part1(role.identifier(), 2, 2, rng)?;
  Ok((
    Part1State {
      ctx: *ctx,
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
      ctx: state.ctx,
      role: state.role,
      secret,
      peer_round1: peer_round1.clone(),
    },
    package,
  ))
}

fn finish(state: Part2State, peer_round2: &Round2Package) -> Result<(DkgContext, PairShare)> {
  let peer = state.role.other().identifier();
  let round1 = BTreeMap::from([(peer, state.peer_round1)]);
  let round2 = BTreeMap::from([(peer, peer_round2.clone())]);
  let (key_package, public) = frost::keys::dkg::part3(&state.secret, &round1, &round2)?;
  let share = PairShare::new(state.ctx.purpose, state.role, key_package, public)?;
  Ok((state.ctx, share))
}

/// On the device: verifies the server's round-2 share against its
/// commitment and returns the device's half of the new pair, with the
/// binding of its storage check.
///
/// # Errors
///
/// Fails on a server's state ([`server_part3`] is the server's step), if
/// the peer's share does not match its commitment, or the result is
/// inconsistent.
pub fn part3(state: Part2State, peer_round2: &Round2Package) -> Result<DeviceDkg> {
  if state.role != Role::Device {
    return Err(Error::WrongRole("the server finishes with server_part3"));
  }
  let (ctx, share) = finish(state, peer_round2)?;
  Ok(DeviceDkg {
    binding: ctx.binding(share.public_key()),
    share,
  })
}

/// On the server: verifies the device's round-2 share and returns the
/// **pending** enrollment of the new pair (U1-c). It activates through the
/// storage check like an import or a reshare; until then the server has no
/// usable share of it.
///
/// # Errors
///
/// Fails on a device's state, if the peer's share does not match its
/// commitment, or the result is inconsistent.
pub fn server_part3(state: Part2State, peer_round2: &Round2Package) -> Result<ServerEnrollment> {
  if state.role != Role::Server {
    return Err(Error::WrongRole("the device finishes with part3"));
  }
  let (ctx, share) = finish(state, peer_round2)?;
  ServerEnrollment::pending_first(
    ctx.account,
    ctx.binding(share.public_key()),
    share.group_point()?,
    share.secret_scalar()?,
    share.verifying_point(Role::Device)?,
  )
}
