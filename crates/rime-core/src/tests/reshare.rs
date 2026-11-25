//! Items 4 (adding a device), 5 (revocation) and 8 (recovery kit), plus the
//! negative cases from both reviews of PR #1.

use k256::elliptic_curve::Field;
use k256::{ProjectivePoint, Scalar};
use rand_core::{OsRng, RngCore};

use super::{dkg_pair, nip46, nostr_verify, note, sign_with};
use crate::point;
use std::cell::Cell;
use std::collections::HashSet;

use crate::PairId;
use crate::reshare::{
  self, Activation, EnrollmentContext, EnrollmentInfo, EnrollmentRegistry, LookupError,
  RegistryStatus, ServerEnrollment,
};
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};
use crate::{Error, Result, sign};

fn random_key() -> PublicKey {
  PublicKey::from_bytes(point::x_only(
    &(ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng)),
  ))
  .unwrap()
}

/// The list of known device shares: the source pair's plus `extra`.
fn known_for(old: &PairShare, extra: &[[u8; 33]]) -> Vec<[u8; 33]> {
  let mut list = vec![old.verifying_share(Role::Device).unwrap()];
  list.extend_from_slice(extra);
  list
}

fn ctx_for(old: &PairShare, known: &[[u8; 33]]) -> EnrollmentContext {
  let mut enrollment_id = [0u8; 32];
  OsRng.fill_bytes(&mut enrollment_id);
  EnrollmentContext {
    account: [7; 32],
    purpose: old.purpose(),
    group_key: old.public_key(),
    source_pair: old.pair_id(),
    enrollment_id,
    new_device_key: random_key(),
    known_shares: reshare::known_shares_digest(known).unwrap(),
  }
}

/// In-memory stand-in for the server's authoritative store.
#[derive(Default)]
struct Registry {
  cancelled: HashSet<[u8; 32]>,
  revoked: HashSet<PairId>,
  down: Cell<bool>,
}

impl EnrollmentRegistry for Registry {
  fn status(&self, info: &EnrollmentInfo) -> core::result::Result<RegistryStatus, LookupError> {
    if self.down.get() {
      return Err(LookupError);
    }
    Ok(RegistryStatus {
      enrollment_cancelled: self.cancelled.contains(&info.enrollment_id),
      source_revoked: self.revoked.contains(&info.source_pair),
      result_revoked: self.revoked.contains(&info.result_pair),
    })
  }
}

fn registry() -> Registry {
  Registry::default()
}

/// Activates a pending record and "stores" the share.
fn activate_and_store(
  enrollment: &mut ServerEnrollment,
  confirmation: &reshare::NewDeviceConfirmation,
  registry: &Registry,
) -> Result<PairShare> {
  match enrollment.activate(confirmation, registry)? {
    Activation::Prepared(prepared) => {
      // "Store" the bytes, then commit.
      let _stored = prepared.storage_bytes()?;
      enrollment.mark_stored(*prepared)
    }
    Activation::AlreadyActive(_) => panic!("expected a pending record"),
  }
}

/// Everything up to D2 holding its share; returns D2's share, the server's
/// enrollment record and the context.
fn run_to_d2(
  old_dev: &PairShare,
  old_srv: &PairShare,
  known: &[[u8; 33]],
) -> Result<(PairShare, ServerEnrollment, EnrollmentContext)> {
  let ctx = ctx_for(old_dev, known);
  let (state, commitment) = reshare::server_commit(old_srv, &ctx, known, &mut OsRng)?;
  let (to_new, to_srv) = reshare::device_start(old_dev, &ctx, commitment, known, &mut OsRng)?;
  let (enrollment, srv_to_new) = reshare::server_respond(old_srv, state, to_srv)?;
  let d2 = reshare::new_device_finish(&ctx, to_new, srv_to_new)?;
  Ok((d2, enrollment, ctx))
}

/// The whole protocol, honest parties.
fn enroll(
  old_dev: &PairShare,
  old_srv: &PairShare,
  extra: &[[u8; 33]],
) -> Result<(PairShare, PairShare)> {
  let known = known_for(old_dev, extra);
  let (d2, mut enrollment, ctx) = run_to_d2(old_dev, old_srv, &known)?;
  let confirmation = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng)?;
  let s2 = activate_and_store(&mut enrollment, &confirmation, &registry())?;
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
  let (d3, s3) = enroll(&d2, &s2, &[d1.verifying_share(Role::Device).unwrap()]).unwrap();
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(d1.public_key(), "D3")).unwrap()
  ));
}

/// Sanity check only, not a secrecy proof: the new share is none of the
/// values D1 or the server hold.
#[test]
fn new_share_is_none_of_the_others_values() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = ctx_for(&d1, &known);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let d1_view = [
    *d1.secret_scalar().unwrap(),
    to_srv.delta_for_tests(),
    to_new.blinded_for_tests(),
  ];
  let (mut enrollment, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, srv_to_new).unwrap();
  let confirmation = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let s2 = activate_and_store(&mut enrollment, &confirmation, &registry()).unwrap();
  let d2_secret = *d2.secret_scalar().unwrap();
  assert!(!d1_view.contains(&d2_secret));
  assert!(![*s1.secret_scalar().unwrap(), *s2.secret_scalar().unwrap()].contains(&d2_secret));
}

/// Review 1, finding 1: a server that picks ε after seeing δ (to make the
/// update zero, or to land on another pair's shares) no longer matches its
/// commitment.
#[test]
fn server_cannot_choose_its_contribution_after_seeing_delta() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (_d_other, s_other) = add_device(&d1, &s1);
  let k = Scalar::from(2u64);
  let s = *s1.secret_scalar().unwrap();
  let s_other = *s_other.secret_scalar().unwrap();
  let inv_k = Option::<Scalar>::from(k.invert()).unwrap();

  for target in ["zero update", "other pair"] {
    let known = known_for(&d1, &[]);
    let ctx = ctx_for(&d1, &known);
    let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
    let (to_new, to_srv) =
      reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
    let delta = to_srv.delta_for_tests();
    let (_enrollment, mut srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
    let r = match target {
      "zero update" => Scalar::ZERO,
      _ => (s_other - s) * inv_k,
    };
    srv_to_new.replace_epsilon_for_tests(r - delta, ProjectivePoint::GENERATOR * (s + k * r));
    let result = reshare::new_device_finish(&ctx, to_new, srv_to_new);
    assert!(matches!(result, Err(Error::Reshare(_))), "{target}");
  }
}

/// Review 1, finding 1: D2 refuses a share that is already in the context's
/// list of known device shares (the duplicate branch itself).
#[test]
fn a_known_share_is_refused() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = ctx_for(&d1, &known);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (mut to_new, to_srv) =
    reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (_enrollment, mut srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let expected = to_new.list_would_be_share_for_tests(&mut srv_to_new);
  let result = reshare::new_device_finish(&expected, to_new, srv_to_new);
  assert!(
    matches!(result, Err(Error::Reshare(m)) if m.contains("known share")),
    "{result:?}"
  );
}

/// Review 2, finding 2: D2 re-derives the source pair from the two verifying
/// shares D1 sends. Shifting them (with a compensating Δ, so every update
/// equation and the old interpolation still hold) is refused.
#[test]
fn substituted_source_shares_are_refused() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = ctx_for(&d1, &known);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (mut to_new, to_srv) =
    reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (_enrollment, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  to_new.shift_source_for_tests(ProjectivePoint::GENERATOR * Scalar::from(5u64));
  let result = reshare::new_device_finish(&ctx, to_new, srv_to_new);
  assert!(
    matches!(result, Err(Error::Reshare(m)) if m.contains("source pair")),
    "{result:?}"
  );
}

/// Review 2, finding 2: a stale list of known shares (missing a pair added
/// since) is refused, on the server and on D2, because the context binds the
/// list's digest.
#[test]
fn a_stale_list_is_refused() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (d2, _s2) = add_device(&d1, &s1);
  let current = known_for(&d1, &[d2.verifying_share(Role::Device).unwrap()]);
  let outdated = known_for(&d1, &[]);

  // D1 has a stale list, the server the current one.
  let ctx = ctx_for(&d1, &outdated);
  assert!(reshare::server_commit(&s1, &ctx, &current, &mut OsRng).is_err());

  // Both agree on the current list, but D2 receives a stale one.
  let ctx = ctx_for(&d1, &current);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &current, &mut OsRng).unwrap();
  assert!(reshare::device_start(&d1, &ctx, commitment, &outdated, &mut OsRng).is_err());
  let (mut to_new, to_srv) =
    reshare::device_start(&d1, &ctx, commitment, &current, &mut OsRng).unwrap();
  let (_e, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  to_new.replace_list_for_tests(outdated);
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));

  // A list without the source pair's own share is refused.
  let without_source = vec![d2.verifying_share(Role::Device).unwrap()];
  let ctx = ctx_for(&d1, &without_source);
  assert!(reshare::server_commit(&s1, &ctx, &without_source, &mut OsRng).is_err());
}

#[test]
fn tampered_contributions_are_caught_before_activation() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  // ε changed after the commitment.
  let ctx = ctx_for(&d1, &known);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (_e, mut srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
  srv_to_new.tamper_epsilon_for_tests();
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));

  // D1 gives the server a δ from another run: the server's S' no longer fits.
  let ctx = ctx_for(&d1, &known);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (to_new, _honest) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (_, other_to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (_e, srv_to_new) = reshare::server_respond(&s1, state, other_to_srv).unwrap();
  assert!(matches!(
    reshare::new_device_finish(&ctx, to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));
}

/// Review 1, finding 2: every message is bound to one enrollment context.
#[test]
fn messages_are_bound_to_the_enrollment() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = ctx_for(&d1, &known);
  let other = ctx_for(&d1, &known);

  // Commitment from another enrollment.
  let (_, other_commitment) = reshare::server_commit(&s1, &other, &known, &mut OsRng).unwrap();
  assert!(reshare::device_start(&d1, &ctx, other_commitment, &known, &mut OsRng).is_err());

  // δ from another enrollment.
  let (state, _) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (_, other_to_srv) =
    reshare::device_start(&d1, &other, other_commitment, &known, &mut OsRng).unwrap();
  assert!(reshare::server_respond(&s1, state, other_to_srv).is_err());

  // D2 expects its own device key / enrollment id: a substituted context fails.
  for change in ["device key", "enrollment id", "account"] {
    let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
    let (to_new, to_srv) =
      reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
    let (_e, srv_to_new) = reshare::server_respond(&s1, state, to_srv).unwrap();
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
  assert!(reshare::server_commit(&s1, &wrong_pair, &known, &mut OsRng).is_err());
  let known2 = known_for(&d2, &known);
  wrong_pair.known_shares = reshare::known_shares_digest(&known2).unwrap();
  let (_, c) = reshare::server_commit(&s2, &wrong_pair, &known2, &mut OsRng).unwrap();
  assert!(reshare::device_start(&d1, &wrong_pair, c, &known2, &mut OsRng).is_err());

  // A context for the other key purpose.
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  let b_known = known_for(&b_dev, &[]);
  assert!(reshare::server_commit(&s1, &ctx_for(&b_dev, &b_known), &b_known, &mut OsRng).is_err());
}

/// Review 1, finding 2: activation needs D2's proof of knowledge for this
/// enrollment. Review 2, finding 3 and review 3, finding 3: retries do not
/// create a second pair, and the proof is verified again when active.
#[test]
fn activation_needs_a_bound_proof_and_retries_do_not_create_pairs() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let reg = registry();

  let other = ctx_for(&d1, &known);
  let wrong = reshare::enrollment_confirmation(&d2, &other, &mut OsRng).unwrap();
  assert!(enrollment.activate(&wrong, &reg).is_err());
  let right = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let swapped = right.with_proof_of(&wrong);
  assert!(matches!(
    enrollment.activate(&swapped, &reg),
    Err(Error::InvalidProof)
  ));
  let by_d1 = reshare::enrollment_confirmation(&d1, &ctx, &mut OsRng).unwrap();
  assert!(enrollment.activate(&by_d1, &reg).is_err());
  assert!(!enrollment.is_active() && !enrollment.is_revoked());

  let s2 = activate_and_store(&mut enrollment, &right, &reg).unwrap();
  assert_eq!(enrollment.info().result_pair, s2.pair_id());
  // Retries return only the pair id.
  let again = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  for c in [&right, &again] {
    assert!(matches!(
      enrollment.activate(c, &reg),
      Ok(Activation::AlreadyActive(id)) if id == s2.pair_id()
    ));
  }
  // Once active, the proof is still checked with the same transcript.
  assert!(matches!(
    enrollment.activate(&swapped, &reg),
    Err(Error::InvalidProof)
  ));
  assert!(enrollment.activate(&wrong, &reg).is_err());
  assert!(nostr_verify(
    &sign_with(&d2, &s2, &note(d1.public_key(), "x")).unwrap()
  ));
}

/// Review 3, finding 2 and review 4, finding 2: the record stays pending
/// until the share is stored; a failed store can be retried and yields the
/// same share; the prepared activation holds no usable share until
/// `mark_stored` checks it against this enrollment; afterwards no secret is
/// returned again.
#[test]
fn pending_is_kept_until_the_share_is_stored() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let reg = registry();
  let c = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();

  // First attempt: the store fails, so the prepared activation is dropped.
  let Activation::Prepared(first) = enrollment.activate(&c, &reg).unwrap() else {
    panic!()
  };
  let first_bytes = first.storage_bytes().unwrap();
  drop(first);
  assert!(!enrollment.is_active());
  // Retry prepares the same share.
  let Activation::Prepared(second) = enrollment.activate(&c, &reg).unwrap() else {
    panic!()
  };
  assert_eq!(*second.storage_bytes().unwrap(), *first_bytes);

  // A prepared activation from another enrollment is refused by mark_stored.
  let (d3, mut other, ctx3) = run_to_d2(&d1, &s1, &known).unwrap();
  let c3 = reshare::enrollment_confirmation(&d3, &ctx3, &mut OsRng).unwrap();
  let Activation::Prepared(foreign) = other.activate(&c3, &reg).unwrap() else {
    panic!()
  };
  assert!(enrollment.mark_stored(*foreign).is_err());
  assert!(!enrollment.is_active());

  let s2 = enrollment.mark_stored(*second).unwrap();
  assert!(enrollment.is_active());
  assert!(nostr_verify(
    &sign_with(&d2, &s2, &note(d1.public_key(), "x")).unwrap()
  ));
  assert!(matches!(
    enrollment.activate(&c, &reg),
    Ok(Activation::AlreadyActive(_))
  ));

  // A prepared activation cannot be committed once the record was revoked.
  let (d4, mut e4, ctx4) = run_to_d2(&d1, &s1, &known).unwrap();
  let c4 = reshare::enrollment_confirmation(&d4, &ctx4, &mut OsRng).unwrap();
  let Activation::Prepared(late) = e4.activate(&c4, &reg).unwrap() else {
    panic!()
  };
  e4.revoke();
  assert!(e4.mark_stored(*late).is_err());
}

/// Review 5, finding 1: the prepared storage form is not a share. The
/// public import rejects it, it opens only through the same enrollment
/// (pending → `mark_stored`, active → `open_stored`), and tampering or the
/// normal export format are refused by the prepared parser.
#[test]
fn prepared_storage_bytes_are_not_a_usable_share() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let key = d1.public_key();
  let known = known_for(&d1, &[]);
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let reg = registry();
  let c = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let Activation::Prepared(prepared) = enrollment.activate(&c, &reg).unwrap() else {
    panic!()
  };
  let bytes = prepared.storage_bytes().unwrap();
  drop(prepared);

  // Read back before the commit: the normal import refuses it.
  for purpose in [KeyPurpose::User, KeyPurpose::Signer] {
    assert!(PairShare::import_secret(&bytes, purpose, key).is_err());
  }
  // The prepared parser refuses the normal export format and tampering.
  assert!(reshare::PreparedActivation::from_storage_bytes(&s1.export_secret().unwrap()).is_err());
  // Secret, shares, result pair: refused by the parser's consistency checks.
  for i in [9 + 64, 9 + 96, 9 + 128, bytes.len() - 1] {
    let mut bad = bytes.to_vec();
    bad[i] ^= 1;
    assert!(
      reshare::PreparedActivation::from_storage_bytes(&bad).is_err(),
      "byte {i}"
    );
  }
  // Enrollment id, context digest: parse, but do not match the enrollment.
  for i in [9, 9 + 32] {
    let mut bad = bytes.to_vec();
    bad[i] ^= 1;
    let parsed = reshare::PreparedActivation::from_storage_bytes(&bad).unwrap();
    assert!(enrollment.mark_stored(parsed).is_err(), "byte {i}");
    assert!(!enrollment.is_active());
  }
  assert!(reshare::PreparedActivation::from_storage_bytes(&bytes[..bytes.len() - 1]).is_err());

  // Not openable while pending.
  let parsed = reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap();
  assert!(enrollment.open_stored(parsed).is_err());
  // Not openable through another enrollment, pending or active.
  let (d3, mut other, ctx3) = run_to_d2(&d1, &s1, &known).unwrap();
  let parsed = reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap();
  assert!(other.mark_stored(parsed).is_err());
  let c3 = reshare::enrollment_confirmation(&d3, &ctx3, &mut OsRng).unwrap();
  activate_and_store(&mut other, &c3, &reg).unwrap();
  let parsed = reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap();
  assert!(other.open_stored(parsed).is_err());

  // Commit from the stored bytes, then load them again as an active record.
  let parsed = reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap();
  let s2 = enrollment.mark_stored(parsed).unwrap();
  let loaded = enrollment
    .open_stored(reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap())
    .unwrap();
  assert_eq!(loaded.pair_id(), s2.pair_id());
  assert!(nostr_verify(
    &sign_with(&d2, &loaded, &note(key, "loaded")).unwrap()
  ));

  // Revoked: no longer openable.
  enrollment.revoke();
  let parsed = reshare::PreparedActivation::from_storage_bytes(&bytes).unwrap();
  assert!(enrollment.open_stored(parsed).is_err());
}

/// Review 4, finding 1: once a pair is established it is independent of
/// its source. The server committed the new pair, the reply was lost, then
/// the source pair (e.g. the recovery kit) was revoked: the device's retry
/// still gets `AlreadyActive`. Only revoking the result pair itself, or
/// revoking the source while the enrollment is pending, stops it.
#[test]
fn established_pairs_do_not_follow_their_source() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let c = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let s2 = activate_and_store(&mut enrollment, &c, &registry()).unwrap();
  // Reply lost; meanwhile the source pair is revoked.
  let mut reg = registry();
  reg.revoked.insert(d1.pair_id());
  // An (old) cancellation of the enrollment id does not undo an established pair either.
  reg.cancelled.insert(ctx.enrollment_id);
  assert!(matches!(
    enrollment.activate(&c, &reg),
    Ok(Activation::AlreadyActive(id)) if id == s2.pair_id()
  ));
  assert!(enrollment.is_active());
  assert!(nostr_verify(
    &sign_with(&d2, &s2, &note(d1.public_key(), "D2 still works")).unwrap()
  ));

  // Revoking the result pair itself does revoke it.
  reg.revoked.insert(s2.pair_id());
  assert!(enrollment.activate(&c, &reg).is_err());
  assert!(enrollment.is_revoked());
}

/// Review 2, finding 3 and review 3, finding 1: the record moves one way, and
/// before anything is released the registry is asked about the enrollment
/// id and both pairs; a pending record restored from an old backup cannot
/// be activated once its enrollment id was cancelled or a pair revoked.
#[test]
fn revoked_or_cancelled_enrollments_cannot_be_activated() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);

  // Active record whose result pair is revoked in the registry.
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let c = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let pair = activate_and_store(&mut enrollment, &c, &registry())
    .unwrap()
    .pair_id();
  let mut reg = registry();
  reg.revoked.insert(pair);
  assert!(enrollment.activate(&c, &reg).is_err());
  assert!(enrollment.is_revoked());
  assert!(enrollment.activate(&c, &registry()).is_err());
  // The public facts survive revocation.
  assert_eq!(enrollment.info().result_pair, pair);
  assert_eq!(enrollment.info().enrollment_id, ctx.enrollment_id);

  // Explicit revoke of a pending record, then retry.
  let (d3, mut e3, ctx3) = run_to_d2(&d1, &s1, &known).unwrap();
  e3.revoke();
  let c3 = reshare::enrollment_confirmation(&d3, &ctx3, &mut OsRng).unwrap();
  assert!(e3.activate(&c3, &registry()).is_err());
  assert_eq!(e3.info().enrollment_id, ctx3.enrollment_id);

  // A pending copy (restored from a backup) whose enrollment id was
  // cancelled — the result pair never existed, so only the id can match.
  let (d4, mut restored, ctx4) = run_to_d2(&d1, &s1, &known).unwrap();
  let c4 = reshare::enrollment_confirmation(&d4, &ctx4, &mut OsRng).unwrap();
  let mut reg = registry();
  reg.cancelled.insert(ctx4.enrollment_id);
  assert!(restored.activate(&c4, &reg).is_err());
  assert!(restored.is_revoked());

  // A pending record whose source pair has been revoked meanwhile.
  let (d5, mut e5, ctx5) = run_to_d2(&d1, &s1, &known).unwrap();
  let c5 = reshare::enrollment_confirmation(&d5, &ctx5, &mut OsRng).unwrap();
  let mut reg = registry();
  reg.revoked.insert(d1.pair_id());
  assert!(e5.activate(&c5, &reg).is_err());
  assert!(e5.is_revoked());
}

/// Review 3, finding 1: when the registry cannot answer, nothing is released
/// and the record stays pending for a later retry.
#[test]
fn registry_errors_release_nothing() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let (d2, mut enrollment, ctx) = run_to_d2(&d1, &s1, &known).unwrap();
  let c = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let reg = registry();
  reg.down.set(true);
  assert!(matches!(enrollment.activate(&c, &reg), Err(Error::Lookup)));
  assert!(!enrollment.is_active() && !enrollment.is_revoked());
  reg.down.set(false);
  assert!(activate_and_store(&mut enrollment, &c, &reg).is_ok());
}

/// Review 3 (minor): the list digest ignores order and duplicates, refuses
/// invalid points and the identity, and caps the number of entries.
#[test]
fn known_share_list_edge_cases() {
  let a = point::encode_point(&(ProjectivePoint::GENERATOR * Scalar::from(3u64))).unwrap();
  let b = point::encode_point(&(ProjectivePoint::GENERATOR * Scalar::from(4u64))).unwrap();
  let digest = reshare::known_shares_digest(&[a, b]).unwrap();
  assert_eq!(reshare::known_shares_digest(&[b, a]).unwrap(), digest);
  assert_eq!(reshare::known_shares_digest(&[a, b, a, b]).unwrap(), digest);
  assert_ne!(reshare::known_shares_digest(&[a]).unwrap(), digest);

  let identity = [0u8; 33];
  assert!(reshare::known_shares_digest(&[a, identity]).is_err());
  // Only the 0x02/0x03 tags: k256 alone would accept the SEC1 "compact" tag
  // 0x05 for the same x, and 0x04 is the uncompressed tag.
  for tag in [0x00, 0x04, 0x05] {
    let mut other_tag = a;
    other_tag[0] = tag;
    assert!(
      reshare::known_shares_digest(&[other_tag]).is_err(),
      "tag {tag}"
    );
  }
  let mut bad_x = [0xffu8; 33];
  bad_x[0] = 0x02;
  assert!(reshare::known_shares_digest(&[bad_x]).is_err());

  let many = vec![a; reshare::MAX_KNOWN_SHARES + 1];
  assert!(reshare::known_shares_digest(&many).is_err());
  assert!(reshare::known_shares_digest(&many[1..]).is_ok());
}

#[test]
fn reshare_roles_are_checked() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = ctx_for(&d1, &known);
  assert!(matches!(
    reshare::server_commit(&d1, &ctx, &known, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  let (_, c) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  assert!(matches!(
    reshare::device_start(&s1, &ctx, c, &known, &mut OsRng),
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
  // Each side signs with a nonce from its own pair; the two signature shares
  // come from different pairs, so aggregation fails under either pair's
  // public package. (Using a nonce with the wrong pair is refused earlier:
  // see `keygen_sign::nonce_from_another_pair_is_refused`.)
  let mut rng = OsRng;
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
  let d1_share = d1.verifying_share(Role::Device).unwrap();
  drop((d1, s1));

  let restored = PairShare::import_secret(&kit, KeyPurpose::User, key).unwrap();
  assert!(nostr_verify(
    &sign_with(&restored, &s_kit, &note(key, "restored")).unwrap()
  ));
  let (d3, s3) = enroll(&restored, &s_kit, &[d1_share]).unwrap();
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
