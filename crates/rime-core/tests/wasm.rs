//! The whole flow on wasm32 (browser crypto RNG through getrandom's `js`
//! backend), through the public API only. Run with
//! `wasm-pack test --node crates/rime-core`. Signatures are checked with k256's
//! BIP-340 verifier, which is independent of FROST's code path.
#![cfg(target_arch = "wasm32")]
#![allow(
  clippy::unwrap_used,
  reason = "test helpers; clippy only exempts #[test] fns"
)]

use k256::elliptic_curve::Field;
use k256::elliptic_curve::point::AffineCoordinates;
use k256::{ProjectivePoint, Scalar};
use rime_core::{
  KeyPurpose, OsRng, PairShare, PublicKey, Role, SignedEvent, UnsignedEvent, dkg, ecdh, nip04,
  nip44, reshare, sign,
};
use wasm_bindgen_test::wasm_bindgen_test;

fn dkg_pair(purpose: KeyPurpose) -> (PairShare, PairShare) {
  let mut rng = OsRng;
  let (d1, dr1) = dkg::part1(purpose, Role::Device, &mut rng).unwrap();
  let (s1, sr1) = dkg::part1(purpose, Role::Server, &mut rng).unwrap();
  let (d2, dr2) = dkg::part2(d1, &sr1).unwrap();
  let (s2, sr2) = dkg::part2(s1, &dr1).unwrap();
  (dkg::part3(d2, &sr2).unwrap(), dkg::part3(s2, &dr2).unwrap())
}

fn sign_with(
  dev: &PairShare,
  srv: &PairShare,
  event: &UnsignedEvent,
) -> rime_core::Result<SignedEvent> {
  let (dn, dc) = sign::commit(dev, &mut OsRng);
  let (sn, sc) = sign::commit(srv, &mut OsRng);
  let ds = sign::sign_event(dev, dn, event, &dc, &sc)?;
  let ss = sign::sign_event(srv, sn, event, &dc, &sc)?;
  sign::aggregate(dev, event, &dc, &sc, &ds, &ss)
}

fn bip340_ok(signed: &SignedEvent) -> bool {
  let key = k256::schnorr::VerifyingKey::from_bytes(&signed.event.pubkey.to_bytes()).unwrap();
  let sig = k256::schnorr::Signature::try_from(signed.sig.as_slice()).unwrap();
  key.verify_raw(&signed.id, &sig).is_ok()
}

/// A registry with nothing cancelled or revoked.
struct NoRecords;

impl reshare::EnrollmentRegistry for NoRecords {
  fn is_enrollment_cancelled(
    &self,
    _: &reshare::EnrollmentInfo,
  ) -> Result<bool, reshare::LookupError> {
    Ok(false)
  }
  fn is_pair_revoked(&self, _: rime_core::PairId) -> Result<bool, reshare::LookupError> {
    Ok(false)
  }
}

fn note(pubkey: PublicKey) -> UnsignedEvent {
  UnsignedEvent {
    pubkey,
    created_at: 1_764_000_000,
    kind: 1,
    tags: vec![],
    content: "wasm".into(),
  }
}

#[wasm_bindgen_test]
fn generate_sign_reshare_revoke() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  assert!(bip340_ok(
    &sign_with(&d1, &s1, &note(d1.public_key())).unwrap()
  ));

  let known = [d1.verifying_share(Role::Device).unwrap()];
  let mut ctx = reshare::EnrollmentContext {
    account: [1; 32],
    purpose: KeyPurpose::User,
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: [2; 32],
    new_device_key: d1.public_key(),
    known_shares: [0; 32],
  };
  ctx.known_shares = reshare::known_shares_digest(&known).unwrap();
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();

  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (mut enrollment, to_new_from_srv) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, to_new_from_srv).unwrap();
  let confirmation = reshare::enrollment_confirmation(&d2, &ctx, &mut OsRng).unwrap();
  let reshare::Activation::Prepared(prepared) =
    enrollment.activate(&confirmation, &NoRecords).unwrap()
  else {
    panic!("expected a pending record");
  };
  let s2 = prepared.share().clone();
  enrollment.mark_stored(&prepared).unwrap();
  assert_eq!(d2.public_key(), d1.public_key());
  assert!(bip340_ok(
    &sign_with(&d2, &s2, &note(d1.public_key())).unwrap()
  ));

  drop(s1);
  assert!(sign_with(&d1, &s2, &note(d1.public_key())).is_err());

  let kit = d2.export_secret().unwrap();
  let restored = PairShare::import_secret(&kit, KeyPurpose::User, d1.public_key()).unwrap();
  assert!(bip340_ok(
    &sign_with(&restored, &s2, &note(d1.public_key())).unwrap()
  ));
}

#[wasm_bindgen_test]
fn signer_key_signs_nip46_only() {
  let (dev, srv) = dkg_pair(KeyPurpose::Signer);
  let mut event = note(dev.public_key());
  assert!(sign_with(&dev, &srv, &event).is_err());
  event.kind = rime_core::KIND_NIP46;
  assert!(bip340_ok(&sign_with(&dev, &srv, &event).unwrap()));
}

#[wasm_bindgen_test]
fn cooperative_ecdh_and_encryption() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer_secret = Scalar::random(&mut OsRng);
  let peer_point = ProjectivePoint::GENERATOR * peer_secret;
  let peer = PublicKey::from_bytes(peer_point.to_affine().x().into()).unwrap();

  let partial = ecdh::server_partial(&srv, peer, &mut OsRng).unwrap();
  let partial = ecdh::Partial::from_bytes(peer, &partial.to_bytes().unwrap()).unwrap();
  let shared = ecdh::device_complete(&dev, peer, &partial).unwrap();

  // The peer's single-key ECDH against A.
  let a = k256::PublicKey::from_sec1_bytes(&[&[2u8][..], &dev.public_key().to_bytes()].concat())
    .unwrap()
    .to_projective();
  let expected: [u8; 32] = (a * peer_secret).to_affine().x().into();
  assert_eq!(shared.x_coordinate(), &expected);

  let key = nip44::ConversationKey::derive(&shared);
  let ct = nip44::encrypt_rpc(&key, "こんにちは", &mut OsRng).unwrap();
  assert_eq!(nip44::decrypt_rpc(&key, &ct).unwrap(), "こんにちは");
  let ct = nip04::encrypt(&shared, "hi", &mut OsRng).unwrap();
  assert_eq!(nip04::decrypt(&shared, &ct).unwrap(), "hi");
}
