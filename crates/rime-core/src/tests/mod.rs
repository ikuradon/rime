//! Tests for the spike. Each file covers one item of `docs/crypto-spike.md`.
//!
//! [`dealer_pair`] splits a known key (official test vectors) with FROST's
//! trusted dealer: that only happens here, to compare against single-key
//! reference results. Library code never sees a full key.
//!
//! Native only (the nostr crate links libsecp256k1); `tests/wasm.rs` covers
//! wasm32.
#![cfg(not(target_arch = "wasm32"))]

mod ecdh;
mod interop;
mod keygen_sign;
mod nip04;
mod nip44_vectors;
mod reshare;

use frost::keys::EvenY;
use frost_secp256k1_tr as frost;
use rand_core::OsRng;

use crate::ecdh::SharedSecret;
use crate::event::{SignedEvent, UnsignedEvent};
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};
use crate::{Result, dkg, sign};

/// Runs the two-party DKG; returns (device, server).
pub(crate) fn dkg_pair(purpose: KeyPurpose) -> (PairShare, PairShare) {
  let mut rng = OsRng;
  let (dev1, dev_r1) = dkg::part1(purpose, Role::Device, &mut rng).unwrap();
  let (srv1, srv_r1) = dkg::part1(purpose, Role::Server, &mut rng).unwrap();
  let (dev2, dev_r2) = dkg::part2(dev1, &srv_r1).unwrap();
  let (srv2, srv_r2) = dkg::part2(srv1, &dev_r1).unwrap();
  let device = dkg::part3(dev2, &srv_r2).unwrap();
  let server = dkg::part3(srv2, &dev_r2).unwrap();
  (device, server)
}

/// Full signing round between two shares.
pub(crate) fn sign_with(
  device: &PairShare,
  server: &PairShare,
  event: &UnsignedEvent,
) -> Result<SignedEvent> {
  let mut rng = OsRng;
  let (dn, dc) = sign::commit(device, &mut rng);
  let (sn, sc) = sign::commit(server, &mut rng);
  let ds = sign::sign_event(device, dn, event, &dc, &sc)?;
  let ss = sign::sign_event(server, sn, event, &dc, &sc)?;
  sign::aggregate(device, event, &dc, &sc, &ds, &ss)
}

pub(crate) fn note(pubkey: PublicKey, content: &str) -> UnsignedEvent {
  UnsignedEvent {
    pubkey,
    created_at: 1_764_000_000,
    kind: 1,
    tags: vec![vec!["t".into(), "rime".into()]],
    content: content.into(),
  }
}

pub(crate) fn nip46(pubkey: PublicKey) -> UnsignedEvent {
  UnsignedEvent {
    pubkey,
    created_at: 1_764_000_000,
    kind: crate::KIND_NIP46,
    tags: vec![vec!["p".into(), "00".repeat(32)]],
    content: "ciphertext".into(),
  }
}

/// Checks a signed event with the `nostr` crate (independent implementation).
pub(crate) fn nostr_verify(signed: &SignedEvent) -> bool {
  nostr::prelude::Event::from_json(signed.to_json()).is_ok_and(|e| e.verify().is_ok())
}

/// Cooperative ECDH as it runs in production: server partial + device.
pub(crate) fn coop_ecdh(device: &PairShare, server: &PairShare, peer: PublicKey) -> SharedSecret {
  let partial = crate::ecdh::server_partial(server, peer, &mut OsRng).unwrap();
  // Round-trip through bytes like a network hop.
  let partial = crate::ecdh::Partial::from_bytes(peer, &partial.to_bytes().unwrap()).unwrap();
  crate::ecdh::device_complete(device, peer, &partial).unwrap()
}

/// TEST ONLY: splits a known secret key into a (device, server) pair with
/// FROST's trusted-dealer `split`, to run official vectors through the
/// cooperative code. Production keys come from the DKG.
pub(crate) fn dealer_pair(secret: &[u8; 32]) -> Result<(PairShare, PairShare)> {
  let key = frost::SigningKey::deserialize(secret)?;
  let ids = [Role::Device.identifier(), Role::Server.identifier()];
  let (shares, public) = frost::keys::split(
    &key,
    2,
    2,
    frost::keys::IdentifierList::Custom(&ids),
    &mut OsRng,
  )?;
  let public = public.into_even_y(None);
  let make = |role: Role| -> Result<PairShare> {
    let kp = frost::keys::KeyPackage::try_from(shares[&role.identifier()].clone())?;
    PairShare::new(KeyPurpose::User, role, kp, public.clone())
  };
  Ok((make(Role::Device)?, make(Role::Server)?))
}

pub(crate) fn nostr_keys(secret: &[u8; 32]) -> nostr::prelude::Keys {
  nostr::prelude::Keys::new(nostr::prelude::SecretKey::from_slice(secret).unwrap())
}

pub(crate) fn nostr_pk(pk: PublicKey) -> nostr::prelude::PublicKey {
  nostr::prelude::PublicKey::from_slice(&pk.to_bytes()).unwrap()
}

pub(crate) fn rime_pk(pk: &nostr::prelude::PublicKey) -> PublicKey {
  PublicKey::from_bytes(pk.to_bytes()).unwrap()
}
