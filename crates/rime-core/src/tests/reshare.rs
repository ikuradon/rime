//! Items 4 (adding a device), 5 (revocation) and 8 (recovery kit).

use k256::Scalar;
use rand_core::OsRng;

use super::{dkg_pair, nip46, nostr_verify, note, sign_with};
use crate::reshare;
use crate::share::{KeyPurpose, PairShare, Role};
use crate::{Error, sign};

/// Runs the reshare protocol; returns (new device share, new server share).
fn add_device(old_dev: &PairShare, old_srv: &PairShare) -> (PairShare, PairShare) {
  let (to_new, to_srv) = reshare::device_start(old_dev, &mut OsRng).unwrap();
  let (pending, srv_to_new) = reshare::server_step(old_srv, to_srv, &mut OsRng).unwrap();
  let (new_dev, confirmation) = reshare::new_device_finish(to_new, srv_to_new).unwrap();
  let new_srv = reshare::server_activate(pending, confirmation).unwrap();
  (new_dev, new_srv)
}

#[test]
fn new_pair_signs_under_the_same_key() {
  for purpose in [KeyPurpose::User, KeyPurpose::Signer] {
    let (d1, s1) = dkg_pair(purpose);
    let (d2, s2) = add_device(&d1, &s1);
    assert_eq!(d2.public_key(), d1.public_key());
    assert_eq!(s2.public_key(), d1.public_key());
    let event = match purpose {
      KeyPurpose::User => note(d1.public_key(), "from D2"),
      KeyPurpose::Signer => nip46(d1.public_key()),
    };
    assert!(nostr_verify(&sign_with(&d2, &s2, &event).unwrap()));
    // Old pair still works until it is revoked.
    assert!(nostr_verify(&sign_with(&d1, &s1, &event).unwrap()));
    // The new pair's shares are new.
    assert_ne!(*d2.secret_scalar().unwrap(), *d1.secret_scalar().unwrap());
    assert_ne!(*s2.secret_scalar().unwrap(), *s1.secret_scalar().unwrap());
  }
}

#[test]
fn chained_reshares_keep_the_key() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (d2, s2) = add_device(&d1, &s1);
  let (d3, s3) = add_device(&d2, &s2);
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(d1.public_key(), "D3")).unwrap()
  ));
}

/// D1's view (d, δ, u = d + δ) does not determine d': with D1's messages fixed,
/// the server's fresh ε moves d' to an unrelated value. Likewise d' never
/// equals anything D1 computed.
#[test]
fn old_device_does_not_know_the_new_share() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (to_new, to_srv) = reshare::device_start(&d1, &mut OsRng).unwrap();
  let d1_view = [
    *d1.secret_scalar().unwrap(),
    to_srv.delta_for_tests(),
    to_new.blinded_for_tests(),
  ];

  let run = |to_new: reshare::ForNewDevice, to_srv: reshare::ForServer| {
    let (pending, srv_to_new) = reshare::server_step(&s1, to_srv, &mut OsRng).unwrap();
    let (d2, conf) = reshare::new_device_finish(to_new, srv_to_new).unwrap();
    let s2 = reshare::server_activate(pending, conf).unwrap();
    (*d2.secret_scalar().unwrap(), s2)
  };
  let to_new_copy = to_new.copy_for_tests();
  let to_srv_copy = to_srv.clone_for_tests();
  let (d2_a, s2_a) = run(to_new, to_srv);
  let (d2_b, _) = run(to_new_copy, to_srv_copy);
  assert_ne!(d2_a, d2_b, "same D1 messages must not fix the new share");
  assert!(!d1_view.contains(&d2_a));
  // The server's view: s, δ, ε (hence r) and s'. d' = d + r needs d.
  let s_view = [*s1.secret_scalar().unwrap(), *s2_a.secret_scalar().unwrap()];
  assert!(!s_view.contains(&d2_a));
}

#[test]
fn tampered_messages_are_caught_before_activation() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  // Server sends a wrong ε to D2.
  let (to_new, to_srv) = reshare::device_start(&d1, &mut OsRng).unwrap();
  let (_pending, mut srv_to_new) = reshare::server_step(&s1, to_srv, &mut OsRng).unwrap();
  srv_to_new.tamper_epsilon_for_tests();
  assert!(matches!(
    reshare::new_device_finish(to_new, srv_to_new),
    Err(Error::Reshare(_))
  ));

  // D1 tells the server a different δ than it used for D2.
  let (to_new, _honest_to_srv) = reshare::device_start(&d1, &mut OsRng).unwrap();
  let (_, other_to_srv) = reshare::device_start(&d1, &mut OsRng).unwrap();
  let (pending, srv_to_new) = reshare::server_step(&s1, other_to_srv, &mut OsRng).unwrap();
  let result = reshare::new_device_finish(to_new, srv_to_new);
  // D2 checks against S' which the server computed from the wrong δ, so the
  // sum is off and D2 refuses as well.
  assert!(matches!(result, Err(Error::Reshare(_))));
  drop(pending);

  // A different group key is refused.
  let (other_dev, _) = dkg_pair(KeyPurpose::User);
  let (_, to_srv) = reshare::device_start(&other_dev, &mut OsRng).unwrap();
  assert!(matches!(
    reshare::server_step(&s1, to_srv, &mut OsRng),
    Err(Error::PurposeMismatch)
  ));
}

#[test]
fn reshare_roles_are_checked() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  assert!(matches!(
    reshare::device_start(&s1, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  let (_, to_srv) = reshare::device_start(&d1, &mut OsRng).unwrap();
  assert!(matches!(
    reshare::server_step(&d1, to_srv, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  // B's reshare message cannot be applied to A's server share.
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  let (_, to_srv) = reshare::device_start(&b_dev, &mut OsRng).unwrap();
  assert!(reshare::server_step(&s1, to_srv, &mut OsRng).is_err());
}

/// Item 5: once the server deletes its half of D1's pair, D1's share is
/// useless: it does not combine with the server's half of any other pair.
#[test]
fn revocation() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (d2, s2) = add_device(&d1, &s1);
  let event = note(d1.public_key(), "after revocation");

  // Server-side store: one entry per device pair. Revoking D1 drops (and
  // zeroizes, via FROST's ZeroizeOnDrop) the server half of D1's pair.
  let mut server_store = [("D1", Some(s1)), ("D2", Some(s2))];
  server_store[0].1 = None;
  let s2 = server_store[1].1.as_ref().unwrap();

  // D1 + server half of D2's pair: FROST refuses the shares.
  assert!(sign_with(&d1, s2, &event).is_err());
  // Even when aggregated against D1's own (stale) public package.
  let mut rng = OsRng;
  let (dn, dc) = sign::commit(&d1, &mut rng);
  let (sn, sc) = sign::commit(s2, &mut rng);
  let ds = sign::sign_event(&d1, dn, &event, &dc, &sc).unwrap();
  let ss = sign::sign_event(s2, sn, &event, &dc, &sc).unwrap();
  assert!(sign::aggregate(&d1, &event, &dc, &sc, &ds, &ss).is_err());
  assert!(sign::aggregate(s2, &event, &dc, &sc, &ds, &ss).is_err());

  // The scalar view: λ_D·d + λ_S·s' ≠ x (it is off by 2r).
  let mixed = Scalar::from(2u64) * *d1.secret_scalar().unwrap() - *s2.secret_scalar().unwrap();
  let real = Scalar::from(2u64) * *d2.secret_scalar().unwrap() - *s2.secret_scalar().unwrap();
  assert_ne!(mixed, real);

  // D2 is unaffected.
  assert!(nostr_verify(&sign_with(&d2, s2, &event).unwrap()));
  assert_eq!(d1.role(), Role::Device);
}

/// Item 8: a recovery kit is "a device that lives on paper": the same reshare,
/// with the new share exported instead of kept in a browser.
#[test]
fn recovery_kit() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let (kit_share, s_kit) = add_device(&d1, &s1);
  let kit: zeroize::Zeroizing<Vec<u8>> = kit_share.export_secret().unwrap();
  drop(kit_share);

  // D1 is lost; the server revokes D1's pair.
  drop((d1, s1));

  // Restore from the kit and sign.
  let restored = PairShare::import_secret(&kit).unwrap();
  assert!(nostr_verify(
    &sign_with(&restored, &s_kit, &note(restored.public_key(), "restored")).unwrap()
  ));
  // The kit can enrol a new device like any device.
  let (d3, s3) = add_device(&restored, &s_kit);
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(d3.public_key(), "D3")).unwrap()
  ));
}
