//! Items 2 (generation) and 3 (signing).

use frost::keys::EvenY;
use frost_secp256k1_tr as frost;
use rand_core::OsRng;

use super::{dkg_pair, nip46, nostr_verify, note, sign_with};
use crate::share::{KeyPurpose, PairShare};
use crate::{Error, sign};

#[test]
fn dkg_creates_independent_keys_a_and_b() {
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  assert_eq!(a_dev.public_key(), a_srv.public_key());
  assert_eq!(b_dev.public_key(), b_srv.public_key());
  assert_ne!(a_dev.public_key(), b_dev.public_key());
  // Device and server hold different shares.
  assert_ne!(
    *a_dev.secret_scalar().unwrap(),
    *a_srv.secret_scalar().unwrap()
  );
}

#[test]
fn a_signs_a_nostr_event_verified_by_the_nostr_crate() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  for content in ["hello", "改行\nと \"引用\" と \\ と \u{1} と 🦄", ""] {
    let event = note(dev.public_key(), content);
    let signed = sign_with(&dev, &srv, &event).unwrap();
    assert_eq!(signed.id, event.id());
    assert!(
      nostr_verify(&signed),
      "nostr crate rejected {}",
      signed.to_json()
    );
  }
}

#[test]
fn b_signs_kind_24133_verified_by_the_nostr_crate() {
  let (dev, srv) = dkg_pair(KeyPurpose::Signer);
  let signed = sign_with(&dev, &srv, &nip46(dev.public_key())).unwrap();
  assert!(nostr_verify(&signed));
}

#[test]
fn per_key_policy() {
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  assert!(matches!(
    sign_with(&b_dev, &b_srv, &note(b_dev.public_key(), "x")),
    Err(Error::Policy(_))
  ));
  assert!(matches!(
    sign_with(&a_dev, &a_srv, &nip46(a_dev.public_key())),
    Err(Error::Policy(_))
  ));
  // An event claiming another author is refused.
  assert!(matches!(
    sign_with(&a_dev, &a_srv, &note(b_dev.public_key(), "x")),
    Err(Error::Policy(_))
  ));
}

#[test]
fn event_id_matches_the_nostr_crate() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "tab\tcr\rff\u{c}bs\u{8} / </script>");
  let signed = sign_with(&dev, &srv, &event).unwrap();
  let parsed = nostr::prelude::Event::from_json(signed.to_json()).unwrap();
  // `verify_id` recomputes the id with the nostr crate's own serialiser.
  assert!(parsed.verify_id());
}

/// A nonce is tied to its commitment; using it with a different commitment set
/// fails instead of leaking the share.
#[test]
fn nonce_must_match_its_commitment() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "x");
  let (dn, _dc) = sign::commit(&dev, &mut OsRng);
  let (_dn2, dc2) = sign::commit(&dev, &mut OsRng);
  let (_sn, sc) = sign::commit(&srv, &mut OsRng);
  assert!(matches!(
    sign::sign_event(&dev, dn, &event, &dc2, &sc),
    Err(Error::Frost(_))
  ));
}

/// Shares of the wrong side or purpose are refused.
#[test]
fn roles_and_purposes_are_checked() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "x");
  let (dn, dc) = sign::commit(&dev, &mut OsRng);
  let (_sn, sc) = sign::commit(&srv, &mut OsRng);
  // Device nonce with the server share.
  assert!(matches!(
    sign::sign_event(&srv, dn, &event, &dc, &sc),
    Err(Error::WrongRole(_))
  ));
  // Commitments in the wrong order.
  let (dn, _) = sign::commit(&dev, &mut OsRng);
  assert!(matches!(
    sign::sign_event(&dev, dn, &event, &sc, &dc),
    Err(Error::WrongRole(_))
  ));
}

/// The group key is used as is: the signature verifies under `A`, while a
/// BIP-341 tweaked signature (what `sign_with_tweak` would make) does not.
/// `frost-secp256k1-tr` folds an unspendable-script tweak into the DKG
/// result, so `A` is that output key and must never be tweaked again.
#[test]
fn no_taproot_tweak_at_signing() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "x");
  let id = event.id();
  let mut rng = OsRng;
  let (dn, dc) = frost::round1::commit(dev.key_package().signing_share(), &mut rng);
  let (sn, sc) = frost::round1::commit(srv.key_package().signing_share(), &mut rng);
  let commitments = [
    (dev.key_package().identifier(), dc),
    (srv.key_package().identifier(), sc),
  ]
  .map(|(i, c)| (*i, c))
  .into();
  let package = frost::SigningPackage::new(commitments, &id);
  let tweaked = [(&dev, &dn), (&srv, &sn)].map(|(share, nonce)| {
    let s = frost::round2::sign_with_tweak(&package, nonce, share.key_package(), None).unwrap();
    (*share.key_package().identifier(), s)
  });
  let sig =
    frost::aggregate_with_tweak(&package, &tweaked.into(), dev.public_package(), None).unwrap();
  // Valid for the tweaked key, not for A.
  assert!(
    dev
      .public_package()
      .verifying_key()
      .verify(&id, &sig)
      .is_err()
  );
  let tweaked_key =
    frost::keys::Tweak::tweak(dev.public_package().clone(), None::<&[u8]>).into_even_y(None);
  assert!(tweaked_key.verifying_key().verify(&id, &sig).is_ok());
  // Our path verifies under A.
  assert!(nostr_verify(&sign_with(&dev, &srv, &event).unwrap()));
}

#[test]
fn export_import_round_trip() {
  let (dev, srv) = dkg_pair(KeyPurpose::Signer);
  let bytes = dev.export_secret().unwrap();
  let back = PairShare::import_secret(&bytes, KeyPurpose::Signer, dev.public_key()).unwrap();
  assert_eq!(back.public_key(), dev.public_key());
  assert!(nostr_verify(
    &sign_with(&back, &srv, &nip46(dev.public_key())).unwrap()
  ));
  // Corruption is caught by the consistency checks.
  let mut bad = bytes.to_vec();
  let last = bad.len() - 40;
  bad[last] ^= 1;
  assert!(PairShare::import_secret(&bad, KeyPurpose::Signer, dev.public_key()).is_err());
  // The purpose tag in the bytes is only a claim.
  assert!(PairShare::import_secret(&bytes, KeyPurpose::User, dev.public_key()).is_err());
}

#[test]
fn debug_output_does_not_contain_the_secret() {
  let (dev, _) = dkg_pair(KeyPurpose::User);
  let secret = hex::encode(dev.secret_scalar().unwrap().to_bytes());
  assert!(!format!("{dev:?}").contains(&secret));
}

/// Review (minor): a nonce is bound to the pair that made it.
#[test]
fn nonce_from_another_pair_is_refused() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let (other_dev, _) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "x");
  let (foreign, _) = sign::commit(&other_dev, &mut OsRng);
  let (_, dc) = sign::commit(&dev, &mut OsRng);
  let (_, sc) = sign::commit(&srv, &mut OsRng);
  assert!(matches!(
    sign::sign_event(&dev, foreign, &event, &dc, &sc),
    Err(Error::WrongRole(_))
  ));
}
