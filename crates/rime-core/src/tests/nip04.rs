//! Item 7 (NIP-04 part): interoperability with the nostr crate.

use rand_core::OsRng;

use super::{coop_ecdh, dkg_pair, nostr_keys, nostr_pk, rime_pk};
use crate::nip04;
use crate::share::KeyPurpose;

#[test]
fn round_trip_with_the_nostr_crate() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer = nostr_keys(
    &<k256::Scalar as k256::elliptic_curve::Field>::random(&mut OsRng)
      .to_bytes()
      .into(),
  );
  let shared = coop_ecdh(&dev, &srv, rime_pk(&peer.public_key()));
  let a = nostr_pk(dev.public_key());

  for msg in ["hi", "", "日本語と🦄", &"x".repeat(1000)] {
    // Rime -> peer.
    let ct = nip04::encrypt(&shared, msg, &mut OsRng).unwrap();
    assert_eq!(
      nostr::nips::nip04::decrypt(peer.secret_key(), &a, &ct).unwrap(),
      msg
    );
    // Peer -> Rime.
    let ct = nostr::nips::nip04::encrypt(peer.secret_key(), &a, msg).unwrap();
    assert_eq!(nip04::decrypt(&shared, &ct).unwrap(), msg);
  }
  assert!(nip04::decrypt(&shared, "bm9wZQ==").is_err());
  assert!(nip04::decrypt(&shared, "bm9wZQ==?iv=AAAA").is_err());
}
