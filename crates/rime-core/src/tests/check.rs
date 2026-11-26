//! The storage check: a pending pair activates only after the new device
//! signs the check message with the share read back from its storage.
//! Everything else (a corrupted or other stored share, a device without the
//! share, a stale or replayed answer, another enrollment) is refused, and
//! the record stays pending without releasing anything.

use nostr::prelude::{Keys, ToBech32};
use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;

use super::reshare::{known_for, run_to_d2};
use super::{
  AsyncMemoryStore, MemoryStore, activate_and_store, answer_check, block_on, challenge_of,
  dkg_pair, registry,
};
use crate::import;
use crate::reshare::{Activation, Challenge, ServerEnrollment};
use crate::share::{KeyPurpose, PairId, PairShare};
use crate::storage_check::{self, EnrollmentBinding, StorageChallenge, StorageCheck};
use crate::{Error, Result};

/// A pending reshare enrollment: (old device, new device, record, binding).
fn pending() -> (PairShare, PairShare, ServerEnrollment, EnrollmentBinding) {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let (d2, enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  (d1, d2, enrollment, ctx.binding())
}

/// Answers through the public entry with a store that reads back `bytes`
/// whatever was written (a store that returns the wrong thing).
fn respond_reading(
  share: &PairShare,
  bytes: &[u8],
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
) -> Result<StorageCheck> {
  let mut store = MemoryStore::reading(bytes);
  storage_check::store_and_respond(share, &mut store, binding, challenge, &mut OsRng)
}

fn assert_pending(enrollment: &ServerEnrollment) {
  assert!(!enrollment.is_active() && !enrollment.is_revoked());
}

fn activate(enrollment: &mut ServerEnrollment, check: &StorageCheck) -> Result<Activation> {
  enrollment.activate(check, &registry())
}

/// What the device reads back must decode to the pair being enrolled:
/// corrupted bytes, another pair's bytes and the server's prepared bytes are
/// refused on the device, before anything is signed.
#[test]
fn the_device_answers_only_with_its_stored_share() {
  let (d1, d2, mut enrollment, binding) = pending();
  let stored = d2.export_secret().unwrap();
  let challenge = challenge_of(&mut enrollment);

  for i in [0, 9, stored.len() / 2, stored.len() - 1] {
    let mut corrupted = stored.to_vec();
    corrupted[i] ^= 1;
    assert!(
      respond_reading(&d2, &corrupted, &binding, &challenge).is_err(),
      "byte {i}"
    );
  }
  assert!(respond_reading(&d2, &stored[..stored.len() - 1], &binding, &challenge).is_err());
  assert!(respond_reading(&d2, &[], &binding, &challenge).is_err());
  // Storage returned the old device's share (same key, other pair).
  let other_pair = d1.export_secret().unwrap();
  assert!(matches!(
    respond_reading(&d2, &other_pair, &binding, &challenge),
    Err(Error::Check(_))
  ));
  // A B share stored under the A enrollment.
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  assert!(respond_reading(&d2, &b_dev.export_secret().unwrap(), &binding, &challenge).is_err());

  // The stored copy itself passes.
  let check = respond_reading(&d2, &stored, &binding, &challenge).unwrap();
  assert!(matches!(
    activate(&mut enrollment, &check),
    Ok(Activation::Prepared(_))
  ));
}

/// Review of PR #2, finding 1: the answer is made only from what the store
/// reads back after a successful write. A failed write, a failed read, a
/// write that silently did not persist, or a store that returns another
/// value: no answer, nothing to send.
#[test]
fn the_answer_needs_a_successful_write_and_read_back() {
  let (d1, d2, mut enrollment, binding) = pending();
  let challenge = challenge_of(&mut enrollment);
  let answer = |store: &mut MemoryStore| {
    storage_check::store_and_respond(&d2, store, &binding, &challenge, &mut OsRng)
  };

  let mut failing_write = MemoryStore {
    fail_write: true,
    ..MemoryStore::default()
  };
  assert!(matches!(answer(&mut failing_write), Err(Error::Storage(_))));
  assert!(failing_write.held(d2.pair_id()).is_none());

  let mut failing_read = MemoryStore {
    fail_read: true,
    ..MemoryStore::default()
  };
  assert!(matches!(answer(&mut failing_read), Err(Error::Storage(_))));

  // The slot cannot be inspected before the write: nothing is written.
  let mut unreadable = MemoryStore {
    fail_read_before_write: true,
    ..MemoryStore::default()
  };
  assert!(matches!(answer(&mut unreadable), Err(Error::Storage(_))));
  assert!(unreadable.held(d2.pair_id()).is_none());

  let mut lost_write = MemoryStore {
    drop_writes: true,
    ..MemoryStore::default()
  };
  assert!(matches!(answer(&mut lost_write), Err(Error::Storage(_))));

  let other = d1.export_secret().unwrap();
  assert!(matches!(
    answer(&mut MemoryStore::reading(&other)),
    Err(Error::Check(_))
  ));
  let mut corrupted = d2.export_secret().unwrap().to_vec();
  corrupted[20] ^= 1;
  assert!(answer(&mut MemoryStore::reading(&corrupted)).is_err());

  // The device refuses to store and answer with a share that is not the
  // pair being enrolled.
  let mut store = MemoryStore::default();
  assert!(matches!(
    storage_check::store_and_respond(&d1, &mut store, &binding, &challenge, &mut OsRng),
    Err(Error::Check(_))
  ));
  assert!(store.held(d1.pair_id()).is_none() && store.held(d2.pair_id()).is_none());

  // A working store: the share is written, read back and the answer passes.
  let mut store = MemoryStore::default();
  let check = answer(&mut store).unwrap();
  assert_eq!(
    store.held(d2.pair_id()),
    Some(d2.export_secret().unwrap().as_slice())
  );
  assert!(matches!(
    activate(&mut enrollment, &check),
    Ok(Activation::Prepared(_))
  ));
}

/// The asynchronous entry point (for `IndexedDB` behind `rime-wasm`) follows
/// the same rules as the synchronous one: every store failure, a lost write,
/// a wrong read-back and an occupied slot give the same error, nothing is
/// written where the synchronous path writes nothing, and a working store
/// gives an answer the server accepts.
#[test]
fn the_async_store_follows_the_same_rules() {
  let (d1, d2, mut enrollment, binding) = pending();
  let challenge = challenge_of(&mut enrollment);
  let other = d1.export_secret().unwrap();
  let stores: Vec<fn(&[u8]) -> MemoryStore> = vec![
    |_| MemoryStore {
      fail_write: true,
      ..MemoryStore::default()
    },
    |_| MemoryStore {
      fail_read: true,
      ..MemoryStore::default()
    },
    |_| MemoryStore {
      fail_read_before_write: true,
      ..MemoryStore::default()
    },
    |_| MemoryStore {
      drop_writes: true,
      ..MemoryStore::default()
    },
    MemoryStore::reading,
    |other| {
      let mut store = MemoryStore {
        misroute: true,
        ..MemoryStore::default()
      };
      store.preload(PairId::from_bytes([1; 32]), other);
      store
    },
  ];
  for (i, make) in stores.iter().enumerate() {
    let mut sync_store = make(&other);
    let mut async_store = AsyncMemoryStore(make(&other));
    let sync =
      storage_check::store_and_respond(&d2, &mut sync_store, &binding, &challenge, &mut OsRng);
    let not_sync = block_on(storage_check::store_and_respond_async(
      &d2,
      &mut async_store,
      &binding,
      &challenge,
      &mut OsRng,
    ));
    assert_eq!(
      sync.map(drop).map_err(|e| e.to_string()),
      not_sync.map(drop).map_err(|e| e.to_string()),
      "store {i}"
    );
    assert_eq!(
      sync_store.slots.len(),
      async_store.0.slots.len(),
      "store {i}"
    );
  }

  // Not the pair being enrolled: refused before the store is touched.
  let mut store = AsyncMemoryStore(MemoryStore::default());
  assert!(matches!(
    block_on(storage_check::store_and_respond_async(
      &d1, &mut store, &binding, &challenge, &mut OsRng
    )),
    Err(Error::Check(_))
  ));
  assert!(store.0.slots.is_empty());

  let mut store = AsyncMemoryStore(MemoryStore::default());
  let check = block_on(storage_check::store_and_respond_async(
    &d2, &mut store, &binding, &challenge, &mut OsRng,
  ))
  .unwrap();
  assert_eq!(
    store.0.held(d2.pair_id()),
    Some(d2.export_secret().unwrap().as_slice())
  );
  assert!(matches!(
    activate(&mut enrollment, &check),
    Ok(Activation::Prepared(_))
  ));
}

/// A device that does not hold the new share cannot pass: neither the old
/// device's share nor a signature share from another answer goes through,
/// and the record stays pending.
#[test]
fn a_device_without_the_share_cannot_pass() {
  let (d1, d2, mut enrollment, binding) = pending();

  // The old device signs and proves with its own share.
  let challenge = challenge_of(&mut enrollment);
  let by_d1 = storage_check::testing::respond_with_share(&d1, &binding, &challenge);
  assert!(activate(&mut enrollment, &by_d1).is_err());
  assert_pending(&enrollment);

  // A valid proof of knowledge with a signature share for another challenge.
  let first = challenge_of(&mut enrollment);
  let old_answer = storage_check::testing::respond_with_share(&d2, &binding, &first);
  let second = challenge_of(&mut enrollment);
  let new_answer = storage_check::testing::respond_with_share(&d2, &binding, &second);
  let mixed = new_answer.with_signature_of(&old_answer);
  assert!(matches!(
    activate(&mut enrollment, &mixed),
    Err(Error::Check(_))
  ));
  assert_pending(&enrollment);

  // The signature share of D1 with D2's proof: the proof is fine, the test
  // signature is not.
  let challenge = challenge_of(&mut enrollment);
  let proof = storage_check::testing::respond_with_share(&d2, &binding, &challenge);
  let signature = storage_check::testing::respond_with_share(&d1, &binding, &challenge);
  assert!(matches!(
    activate(&mut enrollment, &proof.with_signature_of(&signature)),
    Err(Error::Check(_))
  ));
  assert_pending(&enrollment);

  assert!(activate_and_store(&mut enrollment, &d2, &binding, &registry()).is_ok());
}

/// One answer per challenge: a new challenge replaces the old one, an
/// answer is not accepted twice, and nothing is accepted without an
/// outstanding challenge.
#[test]
fn challenges_are_single_use() {
  let (_d1, d2, mut enrollment, binding) = pending();
  let stored = d2.export_secret().unwrap();

  // Before any challenge: a check answering some other record's challenge.
  let (_x, d_other, mut other, other_binding) = pending();
  let foreign = answer_check(&mut other, &d_other, &other_binding);
  assert!(matches!(
    activate(&mut enrollment, &foreign),
    Err(Error::Check(_))
  ));

  // The old challenge is replaced by a new one.
  let old = challenge_of(&mut enrollment);
  let stale = respond_reading(&d2, &stored, &binding, &old).unwrap();
  let current = challenge_of(&mut enrollment);
  assert_ne!(old, current);
  assert!(matches!(
    activate(&mut enrollment, &stale),
    Err(Error::Check(_))
  ));
  // The failed attempt spent the current challenge too.
  let late = respond_reading(&d2, &stored, &binding, &current).unwrap();
  assert!(matches!(
    activate(&mut enrollment, &late),
    Err(Error::Check(_))
  ));
  assert_pending(&enrollment);

  // A good answer is accepted once; replaying it on the pending record
  // (the store failed) is refused.
  let check = answer_check(&mut enrollment, &d2, &binding);
  assert!(matches!(
    activate(&mut enrollment, &check),
    Ok(Activation::Prepared(_))
  ));
  assert!(matches!(
    activate(&mut enrollment, &check),
    Err(Error::Check(_))
  ));
  assert_pending(&enrollment);
}

/// A challenge or binding of another enrollment is refused on the device.
#[test]
fn checks_are_bound_to_the_enrollment() {
  let (_d1, d2, mut enrollment, binding) = pending();
  let (_x, _y, mut other, other_binding) = pending();
  let stored = d2.export_secret().unwrap();
  let foreign_challenge = challenge_of(&mut other);
  assert!(matches!(
    respond_reading(&d2, &stored, &binding, &foreign_challenge),
    Err(Error::Check(_))
  ));
  let challenge = challenge_of(&mut enrollment);
  assert!(respond_reading(&d2, &stored, &other_binding, &challenge).is_err());
  assert_eq!(challenge.pair_id(), enrollment.info().result_pair);
}

/// The first pair of an imported key uses the same check: the stored copy
/// passes, the in-memory share is never asked for, and a wrong stored share
/// is refused.
#[test]
fn imported_pairs_use_the_same_check() {
  let nsec = Keys::generate().secret_key().to_bech32().unwrap();
  let mut id = [0u8; 32];
  OsRng.fill_bytes(&mut id);
  let imported = import::import_nsec(
    Zeroizing::new(nsec.clone()),
    [1; 32],
    id,
    super::ORIGIN,
    super::EXPIRES,
    &mut OsRng,
  )
  .unwrap();
  let mut enrollment = import::server_accept_import(&[1; 32], &id, imported.for_server).unwrap();
  let binding = imported.context.binding();
  assert_eq!(binding.purpose(), KeyPurpose::User);
  assert_eq!(binding.group_key(), imported.device.public_key());
  assert_eq!(binding.enrollment_id(), id);

  // Storage returned the share of another import of the same key.
  let again = import::import_nsec(
    Zeroizing::new(nsec),
    [1; 32],
    id,
    super::ORIGIN,
    super::EXPIRES,
    &mut OsRng,
  )
  .unwrap();
  let challenge = challenge_of(&mut enrollment);
  assert!(matches!(
    respond_reading(
      &imported.device,
      &again.device.export_secret().unwrap(),
      &binding,
      &challenge
    ),
    Err(Error::Check(_))
  ));
  // Without a check the record does not activate; with it, it does.
  assert_pending(&enrollment);
  let server =
    activate_and_store(&mut enrollment, &imported.device, &binding, &registry()).unwrap();
  assert_eq!(server.pair_id(), imported.device.pair_id());
}

/// Review of PR #2, finding 2: asking for a challenge again asks the
/// registry first. An active record whose pair only the registry knows to
/// be revoked is not reported as active (it moves to revoked); a pending
/// record whose enrollment id was cancelled gets no challenge; a failed
/// lookup changes nothing.
#[test]
fn a_new_challenge_asks_the_registry() {
  let (_d1, d2, mut enrollment, binding) = pending();
  let server = activate_and_store(&mut enrollment, &d2, &binding, &registry()).unwrap();
  assert!(matches!(
    enrollment.storage_challenge(&registry(), &mut OsRng),
    Ok(Challenge::AlreadyActive(id)) if id == server.pair_id()
  ));

  let down = registry();
  down.down.set(true);
  assert!(matches!(
    enrollment.storage_challenge(&down, &mut OsRng),
    Err(Error::Lookup)
  ));
  assert!(enrollment.is_active());

  let mut revoked = registry();
  revoked.revoked.insert(server.pair_id());
  assert!(enrollment.storage_challenge(&revoked, &mut OsRng).is_err());
  assert!(enrollment.is_revoked());
  assert!(
    enrollment
      .storage_challenge(&registry(), &mut OsRng)
      .is_err()
  );

  let (_d1, _d2, mut cancelled, _) = pending();
  let mut reg = registry();
  reg.cancelled.insert(cancelled.info().enrollment_id);
  assert!(cancelled.storage_challenge(&reg, &mut OsRng).is_err());
  assert!(cancelled.is_revoked());
}

/// Re-reviews of PR #2: a slot is tied to its pair, and only an empty slot
/// or the same pair's valid share (a retry) is overwritten. If the store maps
/// a new pair onto another slot, nothing in it is touched: another pair's
/// working share, another key's share, a damaged but recoverable share, an
/// interrupted write or any other bytes stay as they were. The core deletes
/// nothing; clearing leftovers is the storage layer's job.
#[test]
fn another_pairs_slot_is_never_overwritten() {
  let (d1, d2, mut enrollment, binding) = pending();
  let d1_bytes = d1.export_secret().unwrap();

  // A store whose key mapping is broken: every pair shares one slot, which
  // holds D1's working share.
  let mut misrouted = MemoryStore {
    misroute: true,
    ..MemoryStore::default()
  };
  misrouted.preload(d1.pair_id(), &d1_bytes);
  let challenge = challenge_of(&mut enrollment);
  assert!(matches!(
    storage_check::store_and_respond(&d2, &mut misrouted, &binding, &challenge, &mut OsRng),
    Err(Error::Storage(_))
  ));
  assert_eq!(misrouted.held(d1.pair_id()), Some(d1_bytes.as_slice()));
  // Another key's share in the slot is refused too (a B share, say).
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  let mut holds_b = MemoryStore::default();
  holds_b.preload(d2.pair_id(), &b_dev.export_secret().unwrap());
  assert!(matches!(
    storage_check::store_and_respond(&d2, &mut holds_b, &binding, &challenge, &mut OsRng),
    Err(Error::Storage(_))
  ));

  // A correct store keeps both pairs apart.
  let mut store = MemoryStore::default();
  store.preload(d1.pair_id(), &d1_bytes);
  let challenge = challenge_of(&mut enrollment);
  let first = storage_check::store_and_respond(&d2, &mut store, &binding, &challenge, &mut OsRng);
  assert!(first.is_ok());
  assert_eq!(store.held(d1.pair_id()), Some(d1_bytes.as_slice()));
  // Retry into the same pair's slot.
  let challenge = challenge_of(&mut enrollment);
  assert!(
    storage_check::store_and_respond(&d2, &mut store, &binding, &challenge, &mut OsRng).is_ok()
  );

  // Misrouted onto a slot with another pair's export plus one stray byte
  // (recoverable by dropping it), or with bytes that are not a share at
  // all: refused, the bytes are kept.
  let mut damaged = d1_bytes.to_vec();
  damaged.push(0);
  for leftover in [damaged.as_slice(), b"rimeshr0 partial".as_slice(), b"\x00"] {
    let mut store = MemoryStore {
      misroute: true,
      ..MemoryStore::default()
    };
    store.preload(d1.pair_id(), leftover);
    let challenge = challenge_of(&mut enrollment);
    assert!(matches!(
      storage_check::store_and_respond(&d2, &mut store, &binding, &challenge, &mut OsRng),
      Err(Error::Storage(_))
    ));
    assert_eq!(store.held(d2.pair_id()), Some(leftover));
  }

  // The rest of an interrupted write in the pair's own slot: also refused,
  // and kept. Once the storage layer has cleared the slot, the check goes
  // through.
  let mut interrupted = MemoryStore::default();
  interrupted.preload(d2.pair_id(), b"rimeshr0 partial");
  let challenge = challenge_of(&mut enrollment);
  assert!(matches!(
    storage_check::store_and_respond(&d2, &mut interrupted, &binding, &challenge, &mut OsRng),
    Err(Error::Storage(_))
  ));
  assert_eq!(
    interrupted.held(d2.pair_id()),
    Some(b"rimeshr0 partial".as_slice())
  );
  interrupted.slots.clear();
  let check =
    storage_check::store_and_respond(&d2, &mut interrupted, &binding, &challenge, &mut OsRng)
      .unwrap();
  assert!(matches!(
    activate(&mut enrollment, &check),
    Ok(Activation::Prepared(_))
  ));
}
