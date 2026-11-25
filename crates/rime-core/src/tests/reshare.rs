//! Items 4 (adding a device), 5 (revocation) and 8 (recovery kit), plus the
//! negative cases from the review of PR #1 (findings 1 and 2).

use k256::elliptic_curve::Field;
use k256::{ProjectivePoint, Scalar};
use rand_core::{OsRng, RngCore};

use super::{dkg_pair, nip46, nostr_verify, note, sign_with};
use crate::point;
use crate::reshare::{self, EnrollmentContext};
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};
use crate::{Error, Result, sign};

fn random_key() -> PublicKey {
  PublicKey::from_bytes(point::x_only(
    &(ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng)),
  ))
  .unwrap()
}

fn ctx_for(old: &PairShare) -> EnrollmentContext {
  let mut enrollment_id = [0u8; 32];
  OsRng.fill_bytes(&mut enrollment_id);
  EnrollmentContext {
    account: [7; 32],
    purpose: old.purpose(),
    group_key: old.public_key(),
    source_pair: old.pair_id(),
    enrollment_id,
    new_device_key: random_key(),
  }
}

/// The whole protocol, honest parties. `known` is D1's trusted list.
fn enroll(
  old_dev: &PairShare,
  old_srv: &PairShare,
  known: &[[u8; 33]],
) -> Result<(PairShare, PairShare)> {
  let ctx = ctx_for(old_dev);
  let (state, commitment) = reshare::server_commit(old_srv, &ctx, &mut OsRng)?;
  let (to_new, to_srv) = reshare::device_start(old_dev, &ctx, commitment, known, &mut OsRng)?;
  let (pending, srv_to_new) = reshare::server_respond(old_srv, state, to_srv)?;
  let d2 = reshare::new_device_finish(&ctx, to_new, srv_to_new)?;
  let confirmation = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng)?;
  let s2 = pending.activate(&confirmation)?;
  Ok((d2, s2))
}

fn add_device(old_dev: &PairShare, old_srv: &PairShare) -> (PairShare, PairShare) {
  enroll(old_dev, old_srv, &[]).unwrap()
}

#[test]
fn new_pair_signs_under_the_same_key() {
  for purpose in [KeyPurpose::User, KeyPurpose::Signer] {
    let (d1, s1) = dkg_pair(purpose);
    let (d2, s2) = add_device(&d1, &s1);
    assert_eq!(d2.public_key(), d1.public_key());
    assert_eq!(s2.public_key(), d1.public_key());
    assert_eq!(d2.pair_id(), s2.pair_id());
    assert_ne!(d2.pair_id(), d1.pair_id());
    let event = match purpose {
      KeyPurpose::User => note(d1.public_key(), "from D2"),
      KeyPurpose::Signer => nip46(d1.public_key()),
    };
    assert!(nostr_verify(&sign_with(&d2, &s2, &event).unwrap()));
    // Old pair still works until it is revoked.
    assert!(nostr_verify(&sign_with(&d1, &s1, &event).unwrap()));
    assert_ne!(*d2.secret_scalar().unwrap(), *d1.secret_scalar().unwrap());
    assert_ne!(*s2.secret_scalar().unwrap(), *s1.secret_scalar().unwrap());
  }
}

#[test]
fn chained_reshares_keep_the_key() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (d2, s2) = add_device(&d1, &s1);
  let known = [d1.verifying_share(Role::Device).unwrap()];
  let (d3, s3) = enroll(&d2, &s2, &known).unwrap();
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(d1.public_key(), "D3")).unwrap()
  ));
}

/// D1's view (d, δ, u) does not fix d': the server's ε moves it.
#[test]
fn old_device_does_not_know_the_new_share() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let ctx = ctx_for(&d1);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let d1_view = [
    *d1.secret_scalar().unwrap(),
    to_srv.delta_for_tests(),
    to_new.blinded_for_tests(),
  ];
  let (pending, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, srv_to_new).unwrap();
  let s2 = pending
    .activate(&reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap())
    .unwrap();
  let d2_secret = *d2.secret_scalar().unwrap();
  assert!(!d1_view.contains(&d2_secret));
  assert!(![*s1.secret_scalar().unwrap(), *s2.secret_scalar().unwrap()].contains(&d2_secret));
}

/// Finding 1: a server that picks ε after seeing δ (to make the update zero,
/// or to land on another pair's shares) no longer matches its commitment.
#[test]
fn server_cannot_choose_its_contribution_after_seeing_delta() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (_d_other, s_other) = add_device(&d1, &s1);
  let k = Scalar::from(2u64);
  let s = *s1.secret_scalar().unwrap();
  let s_other = *s_other.secret_scalar().unwrap();
  let inv_k = Option::<Scalar>::from(k.invert()).unwrap();

  for target in ["zero update", "other pair"] {
    let ctx = ctx_for(&d1);
    let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
    let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
    let delta = to_srv.delta_for_tests();
    let (_pending, mut srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
    // r = δ + ε' chosen by the server.
    let r = match target {
      "zero update" => Scalar::ZERO,
      _ => (s_other - s) * inv_k,
    };
    let eps = r - delta;
    srv_to_new.replace_epsilon_for_tests(eps, ProjectivePoint::GENERATOR * (s + k * r));
    let result = reshare::new_device_finish(&ctx, to_new, srv_to_new);
    assert!(matches!(result, Err(Error::Reshare(_))), "{target}");
  }
}

/// Finding 1: whatever the server does, D2 refuses a share that equals one of
/// the device shares D1 knows for this key (active or revoked).
#[test]
fn a_known_share_is_refused() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let ctx = ctx_for(&d1);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (mut to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let (_pending, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  to_new.add_known_share_for_tests(to_new.would_be_share(&srv_to_new));
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));
}

#[test]
fn tampered_contributions_are_caught_before_activation() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  // ε changed after the commitment.
  let ctx = ctx_for(&d1);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let (_p, mut srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  srv_to_new.tamper_epsilon_for_tests();
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));

  // D1 gives the server a δ from another run: the server's S' no longer fits.
  let ctx = ctx_for(&d1);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (to_new, _honest) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let (_, other_to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let (_p, srv_to_new) = reshare::server_respond(&s1, state, other_to_srv).unwrap();
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));
}

/// Finding 2: every message is bound to one enrollment context.
#[test]
fn messages_are_bound_to_the_enrollment() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let ctx = ctx_for(&d1);
  let other = ctx_for(&d1);

  // Commitment from another enrollment.
  let (_, other_commitment) = reshare::server_commit(&s1, &other, &mut OsRng).unwrap();
  assert!(reshare::device_start(&d1, &ctx, other_commitment, &[], &mut OsRng).is_err());

  // δ from another enrollment.
  let (state, _) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (_, other_to_srv) =
    reshare::device_start(&d1, &other, other_commitment, &[], &mut OsRng).unwrap();
  assert!(reshare::server_respond(&s1, state, other_to_srv).is_err());

  // D2 expects its own device key / enrollment id: a substituted context fails.
  for change in ["device key", "enrollment id", "account"] {
    let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
    let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
    let (_p, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
    let mut expected = ctx.clone();
    match change {
      "device key" => expected.new_device_key = random_key(),
      "enrollment id" => expected.enrollment_id[0] ^= 1,
      _ => expected.account[0] ^= 1,
    }
    assert!(
      reshare::new_device_finish(&expected, to_new, srv_to_new).is_err(),
      "{change}"
    );
  }

  // A context naming another pair of the same key.
  let (d2, s2) = add_device(&d1, &s1);
  let mut wrong_pair = ctx.clone();
  wrong_pair.source_pair = d2.pair_id();
  assert!(reshare::server_commit(&s1, &wrong_pair, &mut OsRng).is_err());
  let (_, c) = reshare::server_commit(&s2, &wrong_pair, &mut OsRng).unwrap();
  assert!(reshare::device_start(&d1, &wrong_pair, c, &[], &mut OsRng).is_err());

  // A context for the other key purpose.
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  assert!(reshare::server_commit(&s1, &ctx_for(&b_dev), &mut OsRng).is_err());
}

/// Finding 2: activation needs D2's proof of knowledge for this enrollment,
/// and can be retried.
#[test]
fn activation_needs_a_bound_proof_and_is_retriable() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let ctx = ctx_for(&d1);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &[], &mut OsRng).unwrap();
  let (pending, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, srv_to_new).unwrap();

  // A proof for another enrollment context is refused.
  let other = ctx_for(&d1);
  let wrong = reshare::enrollment_confirmation(&d2, &other, &mut OsRng).unwrap();
  assert!(pending.activate(&wrong).is_err());
  // The right share with a proof made for another context is refused.
  let right = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  assert!(matches!(
    pending.activate(&right.with_proof_of(&wrong)),
    Err(Error::InvalidProof)
  ));
  // Another device (D1) cannot confirm in D2's place.
  assert!(
    pending
      .activate(&reshare::enrollment_confirmation(&d1, &ctx, &mut OsRng).unwrap())
      .is_err()
  );

  // Retries: same pending record, fresh or repeated confirmations.
  let s2a = pending.activate(&right).unwrap();
  let s2b = pending.activate(&right).unwrap();
  let again = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let s2c = pending.activate(&again).unwrap();
  assert_eq!(s2a.pair_id(), s2b.pair_id());
  assert_eq!(s2a.pair_id(), s2c.pair_id());
  assert!(nostr_verify(
    &sign_with(&d2, &s2a, &note(d1.public_key(), "x")).unwrap()
  ));
}

#[test]
fn reshare_roles_are_checked() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let ctx = ctx_for(&d1);
  assert!(matches!(
    reshare::server_commit(&d1, &ctx, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  let (_, c) = reshare::server_commit(&s1, &ctx, &mut OsRng).unwrap();
  assert!(matches!(
    reshare::device_start(&s1, &ctx, c, &[], &mut OsRng),
    Err(Error::WrongRole(_))
  ));
}

/// Item 5: once the server deletes its half of D1's pair, D1's share is
/// useless with the server's half of any other pair.
#[test]
fn revocation() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (d2, s2) = add_device(&d1, &s1);
  let event = note(d1.public_key(), "after revocation");

  let mut server_store = [("D1", Some(s1)), ("D2", Some(s2))];
  server_store[0].1 = None;
  let s2 = server_store[1].1.as_ref().unwrap();

  assert!(sign_with(&d1, s2, &event).is_err());
  let mut rng = OsRng;
  // A nonce bound to D1's pair cannot be used with D2's pair's server share.
  let (dn, dc) = sign::commit(&d1, &mut rng);
  let (sn, sc) = sign::commit(s2, &mut rng);
  let ss = sign::sign_event(s2, sn, &event, &dc, &sc).unwrap();
  let ds = sign::sign_event(&d1, dn, &event, &dc, &sc).unwrap();
  assert!(sign::aggregate(&d1, &event, &dc, &sc, &ds, &ss).is_err());
  assert!(sign::aggregate(s2, &event, &dc, &sc, &ds, &ss).is_err());

  let mixed = Scalar::from(2u64) * *d1.secret_scalar().unwrap() - *s2.secret_scalar().unwrap();
  let real = Scalar::from(2u64) * *d2.secret_scalar().unwrap() - *s2.secret_scalar().unwrap();
  assert_ne!(mixed, real);
  assert!(nostr_verify(&sign_with(&d2, s2, &event).unwrap()));
}

/// Item 8: a recovery kit is a device that lives on paper.
#[test]
fn recovery_kit() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (kit_share, s_kit) = add_device(&d1, &s1);
  let kit = kit_share.export_secret().unwrap();
  let key = kit_share.public_key();
  drop(kit_share);
  drop((d1, s1));

  let restored = PairShare::import_secret(&kit, KeyPurpose::User, key).unwrap();
  assert!(nostr_verify(
    &sign_with(&restored, &s_kit, &note(key, "restored")).unwrap()
  ));
  let (d3, s3) = add_device(&restored, &s_kit);
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(key, "D3")).unwrap()
  ));

  // The kit's purpose tag and key are checked against what the account trusts.
  assert!(matches!(
    PairShare::import_secret(&kit, KeyPurpose::Signer, key),
    Err(Error::PurposeMismatch)
  ));
  assert!(PairShare::import_secret(&kit, KeyPurpose::User, random_key()).is_err());
}
