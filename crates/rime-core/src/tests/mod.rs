//! Tests for the spike. Each file covers one item of `docs/crypto-spike.md`.
//!
//! [`dealer_pair`] splits a known key (official test vectors) with FROST's
//! trusted dealer: that only happens here, to compare against single-key
//! reference results. Library code never assembles a full key; the one
//! place that sees one is `import`, which splits the key the user brought.
//!
//! Native only (the nostr crate links libsecp256k1); `tests/wasm.rs` covers
//! wasm32.
#![cfg(not(target_arch = "wasm32"))]

mod channel;
mod check;
mod device_key;
mod ecdh;
mod import;
mod interop;
mod keygen_sign;
mod nip04;
mod nip44_vectors;
mod persist;
mod reshare;
mod sign_id;
mod sync;
mod takeover;
mod wire;

use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use frost::keys::EvenY;
use frost_secp256k1_tr as frost;
use rand_core::OsRng;

use crate::ecdh::SharedSecret;
use crate::event::{SignedEvent, UnsignedEvent};
use crate::reshare::{
  Activation, Challenge, EnrollmentInfo, EnrollmentRegistry, LookupError, RegistryStatus,
  ServerEnrollment,
};
use crate::share::{KeyPurpose, PairId, PairShare, PublicKey, Role};
use crate::storage_check::{
  self, AsyncShareStore, EnrollmentBinding, ShareStore, StorageChallenge, StorageCheck, StoreError,
};
use crate::{Result, dkg, sign};
use zeroize::Zeroizing;

/// The server origin and takeover expiry used by the import tests.
pub(crate) const ORIGIN: &str = "https://rime.example";
pub(crate) const EXPIRES: u64 = 1_790_000_000;

/// In-memory stand-in for the server's authoritative store.
#[derive(Default)]
pub(crate) struct Registry {
  pub(crate) cancelled: HashSet<[u8; 32]>,
  pub(crate) revoked: HashSet<PairId>,
  pub(crate) down: Cell<bool>,
}

impl EnrollmentRegistry for Registry {
  fn status(&self, info: &EnrollmentInfo) -> core::result::Result<RegistryStatus, LookupError> {
    if self.down.get() {
      return Err(LookupError);
    }
    Ok(RegistryStatus {
      enrollment_cancelled: self.cancelled.contains(&info.enrollment_id),
      source_revoked: info
        .source_pair
        .is_some_and(|pair| self.revoked.contains(&pair)),
      result_revoked: self.revoked.contains(&info.result_pair),
    })
  }
}

pub(crate) fn registry() -> Registry {
  Registry::default()
}

/// Test share store: in-memory slots keyed by pair id, with injectable
/// failures and a broken key mapping.
#[derive(Default)]
#[allow(clippy::struct_excessive_bools, reason = "independent failure knobs")]
pub(crate) struct MemoryStore {
  pub(crate) slots: HashMap<PairId, Zeroizing<Vec<u8>>>,
  /// `write` fails.
  pub(crate) fail_write: bool,
  /// `write` reports success but keeps nothing.
  pub(crate) drop_writes: bool,
  /// Reads fail before anything was written (the check before the write).
  pub(crate) fail_read_before_write: bool,
  /// Reads fail once something was written (the read-back).
  pub(crate) fail_read: bool,
  /// Once something was written, `read` returns these bytes instead.
  pub(crate) read_instead: Option<Vec<u8>>,
  /// Ignores the pair id: every pair lands in one slot (a broken mapping).
  pub(crate) misroute: bool,
  written: bool,
}

impl MemoryStore {
  /// A store whose read-back returns `bytes`, whatever was written.
  pub(crate) fn reading(bytes: &[u8]) -> Self {
    Self {
      read_instead: Some(bytes.to_vec()),
      ..Self::default()
    }
  }

  fn key(&self, pair: PairId) -> PairId {
    if self.misroute {
      PairId::from_bytes([0; 32])
    } else {
      pair
    }
  }

  /// Puts `bytes` in `pair`'s slot (what an earlier session left there).
  pub(crate) fn preload(&mut self, pair: PairId, bytes: &[u8]) {
    let key = self.key(pair);
    self.slots.insert(key, Zeroizing::new(bytes.to_vec()));
  }

  /// What the slot of `pair` holds.
  pub(crate) fn held(&self, pair: PairId) -> Option<&[u8]> {
    self.slots.get(&self.key(pair)).map(|b| b.as_slice())
  }
}

impl ShareStore for MemoryStore {
  fn write(&mut self, pair: PairId, bytes: &[u8]) -> core::result::Result<(), StoreError> {
    if self.fail_write {
      return Err(StoreError);
    }
    self.written = true;
    if !self.drop_writes {
      let key = self.key(pair);
      self.slots.insert(key, Zeroizing::new(bytes.to_vec()));
    }
    Ok(())
  }

  fn read(&self, pair: PairId) -> core::result::Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
    if self.written {
      if self.fail_read {
        return Err(StoreError);
      }
      if let Some(bytes) = &self.read_instead {
        return Ok(Some(Zeroizing::new(bytes.clone())));
      }
    } else if self.fail_read_before_write {
      return Err(StoreError);
    }
    Ok(self.slots.get(&self.key(pair)).cloned())
  }
}

/// The same store behind the asynchronous trait, so the async entry point
/// runs through every failure knob. Each call yields once before it
/// completes, like a real asynchronous store.
pub(crate) struct AsyncMemoryStore(pub(crate) MemoryStore);

impl AsyncShareStore for AsyncMemoryStore {
  async fn write(&mut self, pair: PairId, bytes: &[u8]) -> core::result::Result<(), StoreError> {
    yield_once().await;
    ShareStore::write(&mut self.0, pair, bytes)
  }

  async fn read(
    &self,
    pair: PairId,
  ) -> core::result::Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
    yield_once().await;
    ShareStore::read(&self.0, pair)
  }
}

/// A future that is pending once, then ready.
async fn yield_once() {
  let mut yielded = false;
  std::future::poll_fn(|cx| {
    if yielded {
      std::task::Poll::Ready(())
    } else {
      yielded = true;
      cx.waker().wake_by_ref();
      std::task::Poll::Pending
    }
  })
  .await;
}

/// Drives a future that never waits on anything external to completion.
pub(crate) fn block_on<F: Future>(future: F) -> F::Output {
  let mut future = std::pin::pin!(future);
  let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
  loop {
    if let std::task::Poll::Ready(out) = future.as_mut().poll(&mut cx) {
      return out;
    }
  }
}

/// A fresh storage challenge from a pending record.
pub(crate) fn challenge_of(enrollment: &mut ServerEnrollment) -> StorageChallenge {
  match enrollment
    .storage_challenge(&registry(), &mut OsRng)
    .unwrap()
  {
    Challenge::Check(challenge) => *challenge,
    Challenge::AlreadyActive(_) => panic!("expected a pending record"),
  }
}

/// The device side of the storage check: store the share in a working
/// store, read it back, and answer a fresh challenge with what was read back.
pub(crate) fn answer_check(
  enrollment: &mut ServerEnrollment,
  device: &PairShare,
  binding: &EnrollmentBinding,
) -> StorageCheck {
  let challenge = challenge_of(enrollment);
  let mut store = MemoryStore::default();
  storage_check::store_and_respond(device, &mut store, binding, &challenge, &mut OsRng).unwrap()
}

/// Storage check, activation and the server's store, honest parties.
pub(crate) fn activate_and_store(
  enrollment: &mut ServerEnrollment,
  device: &PairShare,
  binding: &EnrollmentBinding,
  registry: &Registry,
) -> Result<PairShare> {
  let check = answer_check(enrollment, device, binding);
  match enrollment.activate(&check, registry)? {
    Activation::Prepared(prepared) => {
      // "Store" the bytes, then commit.
      let _stored = prepared.storage_bytes()?;
      enrollment.mark_stored(*prepared)
    }
    Activation::AlreadyActive(_) => panic!("expected a pending record"),
  }
}

/// A DKG context with fresh random ids.
pub(crate) fn dkg_context(purpose: KeyPurpose) -> dkg::DkgContext {
  dkg::DkgContext {
    account: rand32(),
    enrollment_id: rand32(),
    purpose,
  }
}

pub(crate) fn rand32() -> [u8; 32] {
  let mut b = [0u8; 32];
  rand_core::RngCore::fill_bytes(&mut OsRng, &mut b);
  b
}

/// Runs the two-party DKG up to the pending record: (device result, the
/// server's pending enrollment).
pub(crate) fn dkg_pending(ctx: &dkg::DkgContext) -> (dkg::DeviceDkg, ServerEnrollment) {
  let mut rng = OsRng;
  let (dev1, dev_r1) = dkg::part1(ctx, Role::Device, &mut rng).unwrap();
  let (srv1, srv_r1) = dkg::part1(ctx, Role::Server, &mut rng).unwrap();
  let (dev2, dev_r2) = dkg::part2(dev1, &srv_r1).unwrap();
  let (srv2, srv_r2) = dkg::part2(srv1, &dev_r1).unwrap();
  let device = dkg::part3(dev2, &srv_r2).unwrap();
  let server = dkg::server_part3(srv2, &dev_r2).unwrap();
  (device, server)
}

/// Runs the two-party DKG and the storage check; returns (device, server).
pub(crate) fn dkg_pair(purpose: KeyPurpose) -> (PairShare, PairShare) {
  let ctx = dkg_context(purpose);
  let (device, mut enrollment) = dkg_pending(&ctx);
  let server =
    activate_and_store(&mut enrollment, &device.share, &device.binding, &registry()).unwrap();
  (device.share, server)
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
