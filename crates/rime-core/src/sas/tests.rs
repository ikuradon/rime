#![allow(clippy::unwrap_used, reason = "test helpers and WASM test attributes")]

use super::*;
#[cfg(not(target_arch = "wasm32"))]
use rand_core::OsRng;

#[path = "../../tests/fixtures/sas.rs"]
mod fixture;

use fixture::Vector;

impl Vector {
  fn sid(&self) -> [u8; 16] {
    self.bytes("sid").try_into().unwrap()
  }

  fn account(&self) -> [u8; 32] {
    self.bytes("account").try_into().unwrap()
  }

  fn source(&self, c2: SasMessage) -> (SasAttempt, SasMessage) {
    let key = DeviceKey::generate(&mut self.rng(&["device1"]));
    SasAttempt::accept_source(
      key.public_key(),
      self.text("origin"),
      self.sid(),
      self.account(),
      c2,
      &mut self.rng(&["ephemeral1", "nonce1"]),
    )
    .unwrap()
  }

  fn recipient(&self) -> (SasAttempt, SasMessage) {
    let key = DeviceKey::generate(&mut self.rng(&["device2"]));
    SasAttempt::start_recipient(
      key.public_key(),
      self.text("origin"),
      self.sid(),
      &mut self.rng(&["ephemeral2", "nonce2"]),
    )
    .unwrap()
  }

  fn message(&self, kind: SasKind, field: &str) -> SasMessage {
    SasMessage::from_parts(self.sid(), kind, &self.bytes(field)).unwrap()
  }

  fn compare(&self) -> (SasAttempt, SasAttempt) {
    let (mut d2, c2) = self.recipient();
    assert_eq!(c2.sid(), self.sid());
    assert_eq!(c2.value(), self.bytes("c2"));
    let (mut d1, c1) = self.source(c2);
    assert_eq!(c1.value(), self.bytes("c1"));
    assert!(d1.emoji_indices().is_err());
    assert!(d2.emoji_indices().is_err());
    let p2 = d2.receive(c1).unwrap().unwrap();
    assert_eq!(p2.value(), self.bytes("p2"));
    assert!(
      d2.receive(self.message(SasKind::Commit1, "c1"))
        .unwrap()
        .is_none()
    );
    let p1 = d1.receive(p2).unwrap().unwrap();
    assert_eq!(p1.value(), self.bytes("p1"));
    assert!(
      d1.receive(self.message(SasKind::Open2, "p2"))
        .unwrap()
        .is_none()
    );
    assert!(d2.receive(p1).unwrap().is_none());
    (d1, d2)
  }

  #[cfg(not(target_arch = "wasm32"))]
  fn pairing(&self) -> (SasSource, SasRecipient) {
    let (mut d1, mut d2) = self.compare();
    let mac1 = d1.confirm_local().unwrap();
    d2.receive(mac1).unwrap();
    let mac2 = d2.confirm_local().unwrap();
    d1.receive(mac2).unwrap();
    let SasPairing::Source(source) = d1.finish().unwrap() else {
      panic!("source")
    };
    let SasPairing::Recipient(recipient) = d2.finish().unwrap() else {
      panic!("recipient")
    };
    (source, recipient)
  }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn matches_independent_sas_vector_on_both_sides() {
  for v in Vector::all() {
    check_vector(&v);
  }
}

fn check_vector(v: &Vector) {
  let (mut d1, mut d2) = v.compare();
  for attempt in [&d1, &d2] {
    assert_eq!(attempt.emoji_indices().unwrap().as_slice(), v.indices());
    let Phase::Comparing(data) = &attempt.state.as_ref().unwrap().phase else {
      panic!("verified transcript");
    };
    assert_eq!(data.transcript.as_slice(), v.bytes("t"));
    assert_eq!(data.secret.to_bytes().as_slice(), v.bytes("p"));
  }
  let mac2 = d2.confirm_local().unwrap();
  assert_eq!(mac2.value(), v.bytes("confirm2"));
  d1.receive(mac2).unwrap(); // An early peer MAC is held.
  let mac1 = d1.confirm_local().unwrap();
  assert_eq!(mac1.value(), v.bytes("confirm1"));
  assert_eq!(d1.confirm_local().unwrap().value(), mac1.value());
  assert!(
    d1.receive(v.message(SasKind::Confirm2, "confirm2"))
      .unwrap()
      .is_none()
  );
  d2.receive(mac1).unwrap();
  assert!(matches!(d1.finish(), Ok(SasPairing::Source(_))));
  assert!(matches!(d2.finish(), Ok(SasPairing::Recipient(_))));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmation_requires_both_actions_and_rejects_wrong_mac() {
  let v = Vector::load();
  let (mut d1, mut d2) = v.compare();
  d1.receive(v.message(SasKind::Confirm2, "confirm2"))
    .unwrap();
  d2.confirm_local().unwrap();
  assert!(d1.finish().is_err()); // Only the peer approved.
  assert!(d2.finish().is_err()); // Only this device approved.

  for field in ["confirm1", "otherAttemptConfirm2", "c2"] {
    let (mut d1, _) = v.compare();
    d1.confirm_local().unwrap();
    assert!(
      d1.receive(v.message(SasKind::Confirm2, field)).is_err(),
      "{field}"
    );
    assert!(
      d1.receive(v.message(SasKind::Confirm2, "confirm2"))
        .is_err()
    );
    assert!(d1.finish().is_err());
  }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_changed_opening_role_order_and_other_attempt() {
  let v = Vector::load();
  for (commit, open) in [
    ("c2", "changedOpening"),
    ("swappedRoleCommit", "swappedRole"),
  ] {
    let (mut d1, _) = v.source(v.message(SasKind::Commit2, commit));
    assert!(d1.receive(v.message(SasKind::Open2, open)).is_err());
    assert!(d1.receive(v.message(SasKind::Open2, "p2")).is_err());
  }

  let (mut d2, _) = v.recipient();
  assert!(d2.receive(v.message(SasKind::Open1, "p1")).is_err());
  assert!(d2.confirm_local().is_err());

  let (mut d2, _) = v.recipient();
  let wrong_sid = SasMessage::from_parts(
    v.bytes("otherSid").try_into().unwrap(),
    SasKind::Commit1,
    &v.bytes("c1"),
  )
  .unwrap();
  assert!(d2.receive(wrong_sid).is_err());

  let (mut d2, _) = v.recipient();
  let mut extra = v.bytes("p1");
  extra.push(0);
  assert!(SasMessage::from_parts(v.sid(), SasKind::Open1, &extra).is_err());
  let cancel = SasMessage::from_parts(v.sid(), SasKind::Cancel, &[]).unwrap();
  assert!(d2.receive(cancel).is_err());
  assert!(d2.receive(v.message(SasKind::Commit1, "c1")).is_err());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_reflected_commit_opening_and_confirmation_kind() {
  let v = Vector::load();
  let (mut d2, c2) = v.recipient();
  let reflected_commit = SasMessage::from_parts(v.sid(), SasKind::Commit1, c2.value()).unwrap();
  let p2 = d2.receive(reflected_commit).unwrap().unwrap();
  assert!(SasMessage::from_parts(v.sid(), SasKind::Open1, p2.value()).is_err());
  // Even past the length gate, the reflected opening matches the
  // commitment but carries the wrong role and closes the attempt.
  let reflected_open = SasMessage::outgoing(v.sid(), SasKind::Open1, p2.value());
  assert!(matches!(
    d2.receive(reflected_open),
    Err(Error::Sas("opening role"))
  ));
  assert!(d2.confirm_local().is_err());

  let (mut d1, _) = v.compare();
  let mac1 = d1.confirm_local().unwrap();
  assert!(matches!(
    d1.receive(mac1),
    Err(Error::Sas("wrong message role"))
  ));
  assert!(
    d1.receive(v.message(SasKind::Confirm2, "confirm2"))
      .is_err()
  );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn validates_browser_origin_syntax_and_preserves_bytes() {
  let fixture: serde_json::Value =
    serde_json::from_str(include_str!("../../tests/fixtures/sas-v1.json")).unwrap();
  let sid = Vector::load().sid();
  for origin in fixture["browserOrigins"].as_array().unwrap() {
    let origin = origin.as_str().unwrap();
    assert!(binding(origin, &sid).is_ok(), "{origin}");
  }

  for origin in [
    "http://example.test",
    "HTTPS://example.test",
    "https://EXAMPLE.test",
    "https://example.test/",
    "https://example.test/path",
    "https://example.test?x=1",
    "https://example.test#fragment",
    "https://a@example.test",
    " https://example.test",
    "https://example.test ",
    "https://exam ple.test",
    "https://bücher.example",
    "https://",
    "https://-example.test",
    "https://example-.test",
    "https://example..test",
    "https://example.test.",
    "https://example_test",
    "https://example.test:",
    "https://example.test:0",
    "https://example.test:0444",
    "https://example.test:443",
    "https://example.test:65536",
    "https://example.test:+1",
    "https://example.test:abc",
    "https://2001:db8::1",
    "https://[2001:DB8::1]",
    "https://[::ffff:192.0.2.1]",
    "https://[fe80::1%25eth0]",
    "https://[2001::db8::1]",
    "https://[::1",
    "https://[::1]extra",
    "https://[::1]:443",
  ] {
    assert!(binding(origin, &sid).is_err(), "{origin}");
  }
  assert!(binding("https://[::]", &sid).is_ok());
  assert!(binding(&format!("https://{}", "a".repeat(1025)), &sid).is_err());
  let compressed = binding("https://[::1]", &sid).unwrap();
  let expanded = binding("https://[0:0:0:0:0:0:0:1]", &sid).unwrap();
  assert_ne!(*compressed, *expanded);
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn validates_opening_before_sending_and_origin_is_bound() {
  let v = Vector::load();
  let p2 = v.bytes("p2");
  let device = DeviceKey::generate(&mut v.rng(&["device1"]));
  let own_key = device.public_key().to_bytes();
  for (offset, replacement) in [
    (0, vec![0xff]),           // A field length.
    (10, vec![0xff; 32]),      // A non-point x coordinate.
    (10, own_key.to_vec()),    // A duplicate device key across roles.
    (46, p2[10..42].to_vec()), // The peer reused its device key.
  ] {
    let mut opening = p2.clone();
    opening[offset..offset + replacement.len()].copy_from_slice(&replacement);
    let binding = binding(v.text("origin"), &v.sid()).unwrap();
    let c2 = hash(&[b"commit", &binding, &opening]);
    let (mut d1, _) = v.source(SasMessage::outgoing(v.sid(), SasKind::Commit2, &c2));
    assert!(
      d1.receive(SasMessage::outgoing(v.sid(), SasKind::Open2, &opening))
        .is_err()
    );
    assert!(d1.emoji_indices().is_err());
  }

  for origin in [
    v.text("sourceUrl"),
    "https://pairing.example:443",
    "http://pairing.example",
  ] {
    assert!(binding(origin, &v.sid()).is_err());
  }
  let (mut d1, _) = SasAttempt::accept_source(
    device.public_key(),
    "https://pairing.example",
    v.sid(),
    v.account(),
    v.message(SasKind::Commit2, "c2"),
    &mut v.rng(&["ephemeral1", "nonce1"]),
  )
  .unwrap();
  assert!(d1.receive(v.message(SasKind::Open2, "p2")).is_err());

  let (mut d2, _) = v.recipient();
  d2.receive(v.message(SasKind::Commit1, "c1")).unwrap();
  assert!(d2.receive(v.message(SasKind::Commit1, "c2")).is_err());
  assert!(d2.receive(v.message(SasKind::Open1, "p1")).is_err());

  // A well-formed, committed opening still requires lowercase account hex.
  let (mut d2, _) = v.recipient();
  let mut p1 = v.bytes("p1");
  p1[OPEN1_LEN - 64..].make_ascii_uppercase();
  let binding = binding(v.text("origin"), &v.sid()).unwrap();
  let c1 = hash(&[b"commit", &binding, &p1]);
  d2.receive(SasMessage::outgoing(v.sid(), SasKind::Commit1, &c1))
    .unwrap();
  assert!(
    d2.receive(SasMessage::outgoing(v.sid(), SasKind::Open1, &p1))
      .is_err()
  );
}

#[cfg(not(target_arch = "wasm32"))]
fn contribute(
  device: &crate::PairShare,
  server: &crate::PairShare,
  context: &crate::reshare::EnrollmentContext,
  known: &[[u8; 33]],
) -> (ForNewDevice, Zeroizing<Vec<u8>>) {
  use crate::{reshare, wire::Wire as _};

  let (state, commitment) = reshare::server_commit(server, context, known, &mut OsRng).unwrap();
  let (bundle, for_server) =
    reshare::device_start(device, context, commitment, known, &mut OsRng).unwrap();
  let (_, to_new) = reshare::server_respond(server, state, for_server).unwrap();
  (bundle, to_new.to_bytes().unwrap())
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn authenticated_handles_use_existing_ab_envelopes() {
  use crate::{Role, reshare, tests::dkg_pair};

  let v = Vector::load();
  let key1 = DeviceKey::generate(&mut v.rng(&["device1"]));
  let key2 = DeviceKey::generate(&mut v.rng(&["device2"]));
  let (source, mut recipient) = v.pairing();
  assert_eq!(source.recipient_key(), key2.public_key());
  let other = DeviceKey::generate(&mut OsRng);
  let account = v.account();
  let anchor = TrustAnchor::first(account, key1.public_key());

  for (purpose, id) in [(KeyPurpose::User, [5; 32]), (KeyPurpose::Signer, [6; 32])] {
    let (old, server_share) = dkg_pair(purpose);
    let known = [old.verifying_share(Role::Device).unwrap()];
    let context = reshare::EnrollmentContext {
      account,
      purpose,
      group_key: old.public_key(),
      source_pair: old.pair_id(),
      enrollment_id: id,
      new_device_key: key2.public_key(),
      known_shares: reshare::known_shares_digest(&known).unwrap(),
    };
    let (bundle, from_server) = contribute(&old, &server_share, &context, &known);
    let wrong_account = [0; 32];
    let foreign_context = reshare::EnrollmentContext {
      account: wrong_account,
      ..context.clone()
    };
    let (foreign, foreign_server) = contribute(&old, &server_share, &foreign_context, &known);
    let foreign_anchor = TrustAnchor::first(wrong_account, key1.public_key());
    assert!(
      source
        .seal_bundle(&key1, &foreign, &foreign_anchor, &mut OsRng)
        .is_err()
    );
    let foreign_box = channel::seal_bundle(
      &key1,
      key2.public_key(),
      &source.secret,
      &foreign,
      &foreign_anchor,
      &mut OsRng,
    )
    .unwrap();
    assert!(matches!(
      recipient.open_bundle(&key2, id, purpose, &foreign_box, &foreign_server),
      Err(Error::Channel("not the verified account"))
    ));
    let sealed = source
      .seal_bundle(&key1, &bundle, &anchor, &mut OsRng)
      .unwrap();
    assert!(
      source
        .seal_bundle(&other, &bundle, &anchor, &mut OsRng)
        .is_err()
    );
    let wrong_sender = channel::seal_bundle(
      &other,
      key2.public_key(),
      &source.secret,
      &bundle,
      &anchor,
      &mut OsRng,
    )
    .unwrap();
    for (device, enrollment, bundle) in [
      (&key2, id, &wrong_sender),
      (&other, id, &sealed),
      (&key2, [0; 32], &sealed),
    ] {
      assert!(
        recipient
          .open_bundle(device, enrollment, purpose, bundle, &from_server)
          .is_err()
      );
    }

    // A different authenticated plaintext kind must fail, even with all
    // correct keys. A future retained-A path will require its own tag.
    let mut plaintext = channel::open(&key2, &sealed, &source.secret, &id).unwrap();
    plaintext[4] = crate::wire::Kind::Sealed as u8;
    let wrong_tag = channel::seal(
      &key1,
      key2.public_key(),
      &source.secret,
      &id,
      &plaintext,
      &mut OsRng,
    )
    .unwrap();
    assert!(
      recipient
        .open_bundle(&key2, id, purpose, &wrong_tag, &from_server)
        .is_err()
    );

    let opened = recipient
      .open_bundle(&key2, id, purpose, &sealed, &from_server)
      .unwrap();
    assert_eq!(opened.context, context);
    assert_eq!(opened.share.public_key(), old.public_key());
    assert_eq!(opened.sender, key1.public_key());
  }
}
