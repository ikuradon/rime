//! U1-b and U1-c: the server's records survive storage without their
//! nonces, a nonce opens only for what it was bound to, a pending record
//! read back from storage activates with the nonce from the nonce table,
//! and the DKG's server half is a pending record like any other.

use rand_core::OsRng;

use super::{MemoryStore, dkg_context, dkg_pending, rand32, registry};
use crate::persist::{PersistedCheckNonce, PersistedSignNonce, SignNonceBinding, commit_for_job};
use crate::reshare::{Activation, IssuedChallenge, ServerEnrollment};
use crate::share::{KeyPurpose, PairId, Role};
use crate::storage_check::{self, EnrollmentBinding, StorageChallenge, StorageCheck};
use crate::wire::Wire;
use crate::{Error, PairShare, dkg};

fn persisted(record: &ServerEnrollment) -> ServerEnrollment {
  ServerEnrollment::from_bytes(&record.to_bytes().unwrap()).unwrap()
}

fn issue(record: &mut ServerEnrollment) -> (StorageChallenge, PersistedCheckNonce) {
  match record
    .issue_storage_challenge(&registry(), rand32(), &mut OsRng)
    .unwrap()
  {
    IssuedChallenge::Check { challenge, nonce } => (*challenge, nonce),
    IssuedChallenge::AlreadyActive(_) => panic!("pending"),
  }
}

fn answer(
  share: &PairShare,
  binding: &EnrollmentBinding,
  challenge: &StorageChallenge,
) -> StorageCheck {
  storage_check::store_and_respond(
    share,
    &mut MemoryStore::default(),
    binding,
    challenge,
    &mut OsRng,
  )
  .unwrap()
}

/// The flow of 4.1's T1/T2 with records and nonces in separate tables: the
/// pending record is stored without a nonce, the nonce goes to the nonce
/// table, T1 takes it out, the record read back from storage activates.
#[test]
fn a_persisted_pending_record_activates_with_the_nonce_from_the_table() {
  let ctx = dkg_context(KeyPurpose::Signer);
  let (device, mut record) = dkg_pending(&ctx);
  let (challenge, nonce) = issue(&mut record);
  let stored_record = record.to_bytes().unwrap();
  let nonce_table = nonce.as_bytes().to_vec();
  drop((record, nonce));

  let check = StorageCheck::from_bytes(
    &answer(&device.share, &device.binding, &challenge)
      .to_bytes()
      .unwrap(),
  )
  .unwrap();
  // T1: out of the table, opened for this enrollment and challenge.
  let consumed =
    PersistedCheckNonce::open(&nonce_table, &ctx.enrollment_id, &challenge.challenge_id()).unwrap();
  let mut record = ServerEnrollment::from_bytes(&stored_record).unwrap();
  let Activation::Prepared(prepared) = record.activate_with(&check, consumed, &registry()).unwrap()
  else {
    panic!("pending");
  };
  let server = record.mark_stored(*prepared).unwrap();
  assert_eq!(server.pair_id(), device.share.pair_id());
  // The active record round-trips and still opens its stored share.
  let active = persisted(&record);
  assert!(active.is_active());
  // The revoked record round-trips.
  let mut revoked = active;
  revoked.revoke();
  assert!(persisted(&revoked).is_revoked());
}

/// A record never carries a nonce: one stored after an in-memory challenge
/// has none when read back, so the old challenge cannot be answered after a
/// restart; a new challenge can.
#[test]
fn a_restart_after_t1_needs_a_new_challenge() {
  let ctx = dkg_context(KeyPurpose::User);
  let (device, mut record) = dkg_pending(&ctx);
  // In-record challenge (kept in memory only).
  let crate::reshare::Challenge::Check(in_memory) =
    record.storage_challenge(&registry(), &mut OsRng).unwrap()
  else {
    panic!("pending");
  };
  let mut restored = persisted(&record);
  let old = answer(&device.share, &device.binding, &in_memory);
  assert!(matches!(
    restored.activate(&old, &registry()),
    Err(Error::Check("no outstanding storage challenge"))
  ));
  // Nonce-table challenge, T1 done (nonce consumed), then a crash before
  // T2: the nonce is gone; the same answer cannot be verified again.
  let (challenge, nonce) = issue(&mut restored);
  let check = answer(&device.share, &device.binding, &challenge);
  let consumed = PersistedCheckNonce::open(
    nonce.as_bytes(),
    &ctx.enrollment_id,
    &challenge.challenge_id(),
  )
  .unwrap();
  drop(consumed); // T1 committed, then the process stopped.
  let mut after_crash = persisted(&restored);
  assert!(after_crash.activate(&check, &registry()).is_err());
  // A new challenge goes through.
  let (fresh, fresh_nonce) = issue(&mut after_crash);
  let fresh_check = answer(&device.share, &device.binding, &fresh);
  let consumed = PersistedCheckNonce::open(
    fresh_nonce.as_bytes(),
    &ctx.enrollment_id,
    &fresh.challenge_id(),
  )
  .unwrap();
  assert!(matches!(
    after_crash.activate_with(&fresh_check, consumed, &registry()),
    Ok(Activation::Prepared(_))
  ));
}

#[test]
fn a_check_nonce_opens_only_for_its_enrollment_and_challenge() {
  let ctx = dkg_context(KeyPurpose::User);
  let (device, mut record) = dkg_pending(&ctx);
  let (first, first_nonce) = issue(&mut record);
  let (second, second_nonce) = issue(&mut record);
  assert_ne!(first.challenge_id(), second.challenge_id());

  // Bound to another enrollment or challenge id: does not open.
  assert!(matches!(
    PersistedCheckNonce::open(first_nonce.as_bytes(), &rand32(), &first.challenge_id()),
    Err(Error::Persist(_))
  ));
  assert!(matches!(
    PersistedCheckNonce::open(
      first_nonce.as_bytes(),
      &ctx.enrollment_id,
      &second.challenge_id()
    ),
    Err(Error::Persist(_))
  ));
  // A job nonce's bytes are not a check nonce.
  let (_, srv) = super::dkg_pair(KeyPurpose::User);
  let (job_nonce, _) = commit_for_job(&srv, rand32(), rand32(), 1, &mut OsRng).unwrap();
  assert!(
    PersistedCheckNonce::open(
      job_nonce.as_bytes(),
      &ctx.enrollment_id,
      &first.challenge_id()
    )
    .is_err()
  );

  // The first challenge's nonce with the second challenge's answer: refused
  // without signing, the record stays pending.
  let second_check = answer(&device.share, &device.binding, &second);
  let wrong = PersistedCheckNonce::open(
    first_nonce.as_bytes(),
    &ctx.enrollment_id,
    &first.challenge_id(),
  )
  .unwrap();
  assert!(matches!(
    record.activate_with(&second_check, wrong, &registry()),
    Err(Error::Check("nonce is for another challenge"))
  ));
  assert!(!record.is_active());
  // Another enrollment's record refuses this enrollment's nonce.
  let (_, mut other) = dkg_pending(&dkg_context(KeyPurpose::User));
  let right = PersistedCheckNonce::open(
    second_nonce.as_bytes(),
    &ctx.enrollment_id,
    &second.challenge_id(),
  )
  .unwrap();
  assert!(
    other
      .activate_with(&second_check, right, &registry())
      .is_err()
  );
  // The right pair.
  let right = PersistedCheckNonce::open(
    second_nonce.as_bytes(),
    &ctx.enrollment_id,
    &second.challenge_id(),
  )
  .unwrap();
  assert!(matches!(
    record.activate_with(&second_check, right, &registry()),
    Ok(Activation::Prepared(_))
  ));
}

/// U1-c: the DKG's server half is pending and has no usable share until the
/// storage check; a failed check leaves it pending; each side's step is its
/// own.
#[test]
fn a_dkg_pair_is_usable_on_the_server_only_after_the_storage_check() {
  let ctx = dkg_context(KeyPurpose::User);
  let (device, mut record) = dkg_pending(&ctx);
  assert!(!record.is_active());
  assert!(record.info().source_pair.is_none());
  assert_eq!(record.info().result_pair, device.share.pair_id());
  assert_eq!(record.info().account, ctx.account);
  // A stored pending record cannot be opened as a share.
  assert!(record.open_stored(&record.to_bytes().unwrap()).is_err());

  // An answer from a share that was not stored as this pair fails; the
  // record stays pending.
  let (other, _) = dkg_pending(&ctx);
  let (challenge, nonce) = issue(&mut record);
  let bad = storage_check::testing::respond_with_share(&other.share, &device.binding, &challenge);
  let consumed = PersistedCheckNonce::open(
    nonce.as_bytes(),
    &ctx.enrollment_id,
    &challenge.challenge_id(),
  )
  .unwrap();
  assert!(record.activate_with(&bad, consumed, &registry()).is_err());
  assert!(!record.is_active());

  // The binding is the DKG's own (not another enrollment's).
  let other_ctx = dkg::DkgContext {
    enrollment_id: rand32(),
    ..ctx
  };
  assert_ne!(other_ctx.binding(device.share.public_key()), device.binding);

  // Each side finishes with its own step.
  let (d1, dr1) = dkg::part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let (s1, sr1) = dkg::part1(&ctx, Role::Server, &mut OsRng).unwrap();
  let (d2, dr2) = dkg::part2(d1, &sr1).unwrap();
  let (s2, sr2) = dkg::part2(s1, &dr1).unwrap();
  assert!(matches!(
    dkg::server_part3(d2, &sr2),
    Err(Error::WrongRole(_))
  ));
  assert!(matches!(dkg::part3(s2, &dr2), Err(Error::WrongRole(_))));

  // The honest answer activates.
  super::activate_and_store(&mut record, &device.share, &device.binding, &registry()).unwrap();
  assert!(record.is_active());
}

#[test]
fn stored_records_are_checked_when_read() {
  let ctx = dkg_context(KeyPurpose::User);
  let (_device, record) = dkg_pending(&ctx);
  let bytes = record.to_bytes().unwrap();
  // Change the result pair: the pending share no longer matches it.
  let mut other_pair = bytes.to_vec();
  let pair_at = 6 + 32 + 32 + 1 + 32 + 1;
  other_pair[pair_at] ^= 1;
  assert!(ServerEnrollment::from_bytes(&other_pair).is_err());
  // Change the pending secret.
  let mut other_secret = bytes.to_vec();
  let secret_at = pair_at + 32 + 1 + 32;
  other_secret[secret_at + 31] ^= 1;
  assert!(ServerEnrollment::from_bytes(&other_secret).is_err());
  // An unknown state byte.
  let mut state = bytes.to_vec();
  state[pair_at + 32] = 9;
  assert!(ServerEnrollment::from_bytes(&state).is_err());
  // Debug does not print the secret.
  let shown = format!("{record:?}");
  assert!(!shown.contains(&hex::encode(&bytes[secret_at..secret_at + 32])));
}

fn binding(share: &PairShare, account: [u8; 32], job: [u8; 32], fence: u64) -> SignNonceBinding {
  SignNonceBinding {
    account,
    pair: share.pair_id(),
    purpose: share.purpose(),
    job_id: job,
    fence,
  }
}

#[test]
fn a_job_nonce_opens_only_for_its_job_lease_and_pair() {
  let (dev, srv) = super::dkg_pair(KeyPurpose::Signer);
  let (account, job) = (rand32(), rand32());
  assert!(matches!(
    commit_for_job(&dev, account, job, 1, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  let (nonce, commitment) = commit_for_job(&srv, account, job, 3, &mut OsRng).unwrap();
  assert_eq!(commitment.role(), Role::Server);
  let expected = binding(&srv, account, job, 3);
  for wrong in [
    SignNonceBinding {
      fence: 4,
      ..expected
    },
    SignNonceBinding {
      job_id: rand32(),
      ..expected
    },
    SignNonceBinding {
      account: rand32(),
      ..expected
    },
    SignNonceBinding {
      pair: PairId::from_bytes(rand32()),
      ..expected
    },
    SignNonceBinding {
      purpose: KeyPurpose::User,
      ..expected
    },
  ] {
    assert!(matches!(
      PersistedSignNonce::open(nonce.as_bytes(), &wrong),
      Err(Error::Persist(_))
    ));
  }
  // A check nonce's bytes are not a sign nonce.
  let (_, mut pending) = dkg_pending(&dkg_context(KeyPurpose::Signer));
  let (_, check_nonce) = issue(&mut pending);
  assert!(PersistedSignNonce::open(check_nonce.as_bytes(), &expected).is_err());
  // Tampered bytes do not open.
  let mut tampered = nonce.as_bytes().to_vec();
  let last = tampered.len() - 1;
  tampered[last] ^= 1;
  assert!(PersistedSignNonce::open(&tampered, &expected).is_err());
  // The right binding: a B nonce for `sign_event`, not for A.
  let consumed = PersistedSignNonce::open(nonce.as_bytes(), &expected).unwrap();
  assert_eq!(consumed.binding(), &expected);
  let event = super::nip46(srv.public_key());
  let (dn, dc) = crate::sign::commit(&dev, &mut OsRng);
  let ds = crate::sign::sign_event(&dev, dn, &event, &dc, &commitment).unwrap();
  let ss = crate::sign::sign_event(
    &srv,
    consumed.into_signer_nonce().unwrap(),
    &event,
    &dc,
    &commitment,
  )
  .unwrap();
  let signed = crate::sign::aggregate(&srv, &event, &dc, &commitment, &ds, &ss).unwrap();
  assert!(super::nostr_verify(&signed));
  // Debug output hides the nonce.
  assert_eq!(format!("{nonce:?}"), "PersistedSignNonce(<redacted>)");
}

/// Review of PR #9, (A) 1: an answer whose outer id is the current
/// challenge but which carries an older one is recognised **before** the
/// current nonce is taken out; the genuine answer to the current challenge
/// then goes through.
#[test]
fn an_answer_to_an_older_challenge_is_recognised_before_t1() {
  let ctx = dkg_context(KeyPurpose::User);
  let (device, mut record) = dkg_pending(&ctx);
  let (c1, _n1) = issue(&mut record);
  let (c2, n2) = issue(&mut record);
  let stale = answer(&device.share, &device.binding, &c1);
  // The API message names C2 (`challenge_id`), the check inside answers C1.
  assert_eq!(stale.challenge_id(), c1.challenge_id());
  assert!(!stale.answers(&c2));
  // The server refuses here, without opening C2's nonce. The genuine
  // answer to C2 then activates with it.
  let genuine = answer(&device.share, &device.binding, &c2);
  assert!(genuine.answers(&c2));
  let consumed =
    PersistedCheckNonce::open(n2.as_bytes(), &ctx.enrollment_id, &c2.challenge_id()).unwrap();
  assert!(matches!(
    record.activate_with(&genuine, consumed, &registry()),
    Ok(Activation::Prepared(_))
  ));
}

/// Review of PR #9, (A) 2: T2 writes the active record and the share's
/// storage form together, before `mark_stored`; after a restart that lost
/// everything in memory, the stored pair opens. If T2 does not commit, the
/// stored record is still pending.
#[test]
fn t2_writes_the_active_record_before_the_share_is_usable() {
  let ctx = dkg_context(KeyPurpose::Signer);
  let (device, mut record) = dkg_pending(&ctx);
  let stored_pending = record.to_bytes().unwrap();
  let (challenge, nonce) = issue(&mut record);
  let check = answer(&device.share, &device.binding, &challenge);
  let consumed = PersistedCheckNonce::open(
    nonce.as_bytes(),
    &ctx.enrollment_id,
    &challenge.challenge_id(),
  )
  .unwrap();
  let Activation::Prepared(prepared) = record.activate_with(&check, consumed, &registry()).unwrap()
  else {
    panic!("pending");
  };
  // T2: both values, one transaction. Nothing usable exists yet.
  let share_bytes = prepared.storage_bytes().unwrap();
  let active_record = record.active_record_bytes(&prepared).unwrap();
  assert!(!record.is_active());
  // Another enrollment's record refuses this prepared activation.
  let (_, other) = dkg_pending(&dkg_context(KeyPurpose::Signer));
  assert!(other.active_record_bytes(&prepared).is_err());
  // Crash right after the commit: memory is gone.
  drop((prepared, record));
  let reloaded = ServerEnrollment::from_bytes(&active_record).unwrap();
  assert!(reloaded.is_active());
  let server = reloaded.open_stored(&share_bytes).unwrap();
  assert_eq!(server.pair_id(), device.share.pair_id());
  let signed = super::sign_with(&device.share, &server, &super::nip46(server.public_key()));
  assert!(super::nostr_verify(&signed.unwrap()));
  // T2 did not commit: the stored record is the pending one, and the share
  // bytes alone open nothing.
  let still_pending = ServerEnrollment::from_bytes(&stored_pending).unwrap();
  assert!(!still_pending.is_active());
  assert!(still_pending.open_stored(&share_bytes).is_err());
}

/// Review of PR #9, (A) 5: an active record whose group key was replaced
/// by another valid key does not open the stored share.
#[test]
fn an_active_record_opens_only_its_own_key() {
  let ctx = dkg_context(KeyPurpose::User);
  let (device, mut record) = dkg_pending(&ctx);
  let (challenge, nonce) = issue(&mut record);
  let check = answer(&device.share, &device.binding, &challenge);
  let consumed = PersistedCheckNonce::open(
    nonce.as_bytes(),
    &ctx.enrollment_id,
    &challenge.challenge_id(),
  )
  .unwrap();
  let Activation::Prepared(prepared) = record.activate_with(&check, consumed, &registry()).unwrap()
  else {
    panic!("pending");
  };
  let share_bytes = prepared.storage_bytes().unwrap();
  let mut active = record.active_record_bytes(&prepared).unwrap().to_vec();
  let (other, _) = dkg_pending(&dkg_context(KeyPurpose::User));
  let key_at = 6 + 32 + 32 + 1;
  active[key_at..key_at + 32].copy_from_slice(&other.share.public_key().to_bytes());
  let tampered = ServerEnrollment::from_bytes(&active).unwrap();
  assert!(tampered.open_stored(&share_bytes).is_err());
}
