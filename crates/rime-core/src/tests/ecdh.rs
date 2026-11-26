//! Item 6: cooperative ECDH equals single-key ECDH; the server's partial is
//! checked with a DLEQ proof.

use k256::elliptic_curve::Field;
use k256::elliptic_curve::point::AffineCoordinates;
use k256::{ProjectivePoint, Scalar};
use rand_core::OsRng;

use super::{coop_ecdh, dealer_pair, dkg_pair, nostr_keys, nostr_pk, rime_pk};
use crate::Error;
use crate::ecdh;
use crate::nip44::ConversationKey;
use crate::point;
use crate::share::{KeyPurpose, PublicKey};

/// Plain single-key ECDH with k256: the x coordinate of `secret · peer`.
fn single_key_ecdh(secret: &Scalar, peer: &ProjectivePoint) -> [u8; 32] {
  (*peer * *secret).to_affine().x().into()
}

#[test]
fn matches_the_peers_single_key_ecdh() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  for _ in 0..8 {
    let peer_secret = Scalar::random(&mut OsRng);
    let peer =
      PublicKey::from_bytes(point::x_only(&(ProjectivePoint::GENERATOR * peer_secret))).unwrap();
    let shared = coop_ecdh(&dev, &srv, peer);
    // The peer computes ECDH with A alone.
    let a = dev.public_key().point().unwrap();
    assert_eq!(*shared.x_coordinate(), single_key_ecdh(&peer_secret, &a));

    // And libsecp256k1 (via the nostr crate) agrees on the NIP-44 key.
    let keys = nostr_keys(&peer_secret.to_bytes().into());
    let theirs = nostr::nips::nip44::v2::ConversationKey::derive(
      keys.secret_key(),
      &nostr_pk(dev.public_key()),
    )
    .unwrap();
    assert_eq!(
      ConversationKey::derive(&shared).as_bytes().as_slice(),
      theirs.as_bytes()
    );
    assert_eq!(rime_pk(&keys.public_key()), peer);
  }
}

/// Both parities of the user's secret (odd-y keys are negated by the even-y
/// normalisation) and both parities of the peer point give the same x as
/// ECDH with the original, un-normalised secret.
#[test]
fn parity_of_secret_and_peer_does_not_matter() {
  let mut seen = [[false; 2]; 2];
  while seen.iter().flatten().any(|s| !s) {
    let secret = Scalar::random(&mut OsRng);
    let user_odd = !point::has_even_y(&(ProjectivePoint::GENERATOR * secret));
    let peer_full = ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng);
    let peer_odd = !point::has_even_y(&peer_full);
    let (dev, srv) = dealer_pair(&secret.to_bytes().into()).unwrap();
    let peer = PublicKey::from_bytes(point::x_only(&peer_full)).unwrap();
    let shared = coop_ecdh(&dev, &srv, peer);
    // Original secret against the original (possibly odd-y) peer point.
    assert_eq!(*shared.x_coordinate(), single_key_ecdh(&secret, &peer_full));
    seen[usize::from(user_odd)][usize::from(peer_odd)] = true;
  }
}

#[test]
fn bad_partials_are_rejected() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer = PublicKey::from_bytes(point::x_only(
    &(ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng)),
  ))
  .unwrap();
  let other = PublicKey::from_bytes(point::x_only(
    &(ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng)),
  ))
  .unwrap();
  let good = ecdh::server_partial(&srv, peer, &mut OsRng).unwrap();
  let bytes = good.to_bytes().unwrap();

  // Partial point shifted by G.
  let shifted = point::decode_point(&bytes[6..39]).unwrap() + ProjectivePoint::GENERATOR;
  let mut tampered = bytes[..6].to_vec();
  tampered.extend_from_slice(&point::encode_point(&shifted).unwrap());
  tampered.extend_from_slice(&bytes[39..]);
  let tampered = ecdh::Partial::from_bytes(peer, &tampered).unwrap();
  assert!(matches!(
    ecdh::device_complete(&dev, peer, &tampered),
    Err(Error::InvalidProof)
  ));

  // Replayed for another peer.
  let replayed = ecdh::Partial::from_bytes(other, &bytes).unwrap();
  assert!(matches!(
    ecdh::device_complete(&dev, other, &replayed),
    Err(Error::InvalidProof)
  ));

  // Review finding 4: a genuine partial for another peer is refused when the
  // caller asked for `other`.
  let genuine = ecdh::Partial::from_bytes(peer, &bytes).unwrap();
  assert!(matches!(
    ecdh::device_complete(&dev, other, &genuine),
    Err(Error::Policy(_))
  ));
  assert!(ecdh::device_complete(&dev, peer, &genuine).is_ok());

  // Made with the server half of a different pair (e.g. after revocation).
  let (_, other_srv) = dkg_pair(KeyPurpose::User);
  let foreign = ecdh::server_partial(&other_srv, peer, &mut OsRng).unwrap();
  assert!(matches!(
    ecdh::device_complete(&dev, peer, &foreign),
    Err(Error::InvalidProof)
  ));

  // Roles.
  assert!(matches!(
    ecdh::server_partial(&dev, peer, &mut OsRng),
    Err(Error::WrongRole(_))
  ));
  assert!(matches!(
    ecdh::device_complete(&srv, peer, &good),
    Err(Error::WrongRole(_))
  ));
}

#[test]
fn invalid_peer_keys_are_rejected() {
  // x = 0 and x = p are not on the curve / out of range.
  assert!(PublicKey::from_bytes([0; 32]).is_err());
  assert!(
    PublicKey::from_hex("fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f")
      .is_err()
  );
}
