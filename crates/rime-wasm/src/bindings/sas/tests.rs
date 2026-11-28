#![allow(clippy::unwrap_used, reason = "hard-coded WASM test vector")]

use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use wasm_bindgen_test::wasm_bindgen_test;

use crate::bindings::json_out;

#[path = "../../../../rime-core/tests/fixtures/sas.rs"]
mod fixture;

use fixture::Vector;

fn pass(to: &mut SasAttempt, message: &SasMessage) -> JsResult<Option<SasMessage>> {
  to.receive(&message.sid(), message.kind(), &message.value())
}

fn compare(v: &Vector) -> (SasAttempt, SasAttempt) {
  let d1_key = DeviceKey(Rc::new(device::DeviceKey::generate(
    &mut v.rng(&["device1"]),
  )));
  let d2_key = DeviceKey(Rc::new(device::DeviceKey::generate(
    &mut v.rng(&["device2"]),
  )));
  let (mut d2, c2) = SasAttempt::start_recipient_with(
    &d2_key,
    v.text("origin"),
    v.text("sid"),
    &mut v.rng(&["ephemeral2", "nonce2"]),
  )
  .unwrap();
  assert_eq!(c2.sid(), v.text("sid"));
  assert_eq!(c2.value().to_vec(), v.bytes("c2"));
  let (mut d1, c1) = SasAttempt::accept_source_with(
    &d1_key,
    v.text("origin"),
    &c2.sid(),
    v.text("account"),
    &c2.value(),
    &mut v.rng(&["ephemeral1", "nonce1"]),
  )
  .unwrap();
  assert_eq!(c1.value().to_vec(), v.bytes("c1"));
  let p2 = pass(&mut d2, &c1).unwrap().unwrap();
  assert_eq!(p2.value().to_vec(), v.bytes("p2"));
  let p1 = pass(&mut d1, &p2).unwrap().unwrap();
  assert_eq!(p1.value().to_vec(), v.bytes("p1"));
  assert!(pass(&mut d2, &p1).unwrap().is_none());
  (d1, d2)
}

#[wasm_bindgen_test]
fn sas_bindings_match_independent_vector() {
  for v in Vector::all() {
    check_vector(&v);
  }
}

fn check_vector(v: &Vector) {
  let (mut d1, mut d2) = compare(v);
  assert_eq!(d1.emoji_indices().unwrap().to_vec(), v.indices());
  assert_eq!(d2.emoji_indices().unwrap().to_vec(), v.indices());
  let mac1 = d1.confirm_local().unwrap();
  let mac2 = d2.confirm_local().unwrap();
  assert_eq!(mac1.value().to_vec(), v.bytes("confirm1"));
  assert_eq!(mac2.value().to_vec(), v.bytes("confirm2"));
  assert!(pass(&mut d1, &mac2).unwrap().is_none());
  assert!(pass(&mut d2, &mac1).unwrap().is_none());
  assert!(d1.finish().is_ok());
  assert!(d2.finish().is_ok());
}

#[wasm_bindgen_test]
fn sas_bindings_close_on_invalid_input() {
  let v = Vector::load();
  for (sid, field) in [
    ("otherSid", "confirm2"),
    ("sid", "confirm1"),
    ("sid", "c1"),
    ("sid", "p1"),
  ] {
    let (mut d1, _) = compare(&v);
    let value = Uint8Array::from(v.bytes(field).as_slice());
    assert!(d1.receive(v.text(sid), SasKind::Confirm2, &value).is_err());
    assert!(d1.confirm_local().is_err());
    assert!(d1.finish().is_err());
  }
}

#[wasm_bindgen_test]
fn wasm_opens_independent_b_only_vector() {
  let sas = Vector::load();
  let v = Vector::load_pairing_b();
  let recipient_attempt = || {
    let (_, mut d2) = compare(&sas);
    d2.confirm_local().unwrap();
    d2.receive(
      sas.text("sid"),
      SasKind::Confirm1,
      &Uint8Array::from(sas.bytes("confirm1").as_slice()),
    )
    .unwrap();
    d2
  };
  let ordinary = recipient_attempt();
  let device = DeviceKey(Rc::clone(&ordinary.key));
  let sender = device::DeviceKey::generate(&mut sas.rng(&["device1"]))
    .public_key()
    .to_hex();
  let sas::SasPairing::Recipient(recipient) = ordinary.attempt.unwrap().finish().unwrap() else {
    panic!("expected recipient")
  };
  let mut ordinary = SasRecipient {
    key: ordinary.key,
    recipient,
  };
  let bundle = |enrollment, ciphertext, server| -> JsBundle {
    json_out(&serde_json::json!({
      "enrollment_id": v.text(enrollment),
      "sealed_from_source": {
        "v": 1,
        "sender_key": sender,
        "ciphertext": URL_SAFE_NO_PAD.encode(v.bytes(ciphertext)),
      },
      "from_server": URL_SAFE_NO_PAD.encode(v.bytes(server)),
    }))
    .unwrap()
  };
  let stored = ordinary
    .open_bundle(
      v.text("userEnrollment"),
      Purpose::User,
      &bundle("userEnrollment", "userBox", "userFromServer"),
    )
    .unwrap()
    .share();
  let saved = json_out(&serde_json::json!({
    "senderKey": sender,
    "accountId": sas.text("account"),
    "userEnrollmentId": v.text("userEnrollment"),
    "userPairId": v.text("retainedA"),
    "userGroupKey": v.text("userGroup"),
    "signerGroupKey": v.text("signerGroup"),
  }))
  .unwrap();
  let active = json_out(&serde_json::json!({
    "enrollmentId": v.text("userEnrollment"),
    "pairId": v.text("retainedA"),
  }))
  .unwrap();
  let pin = PairingPin::verify(&device, &saved, &stored, Some(active)).unwrap();
  let mut pinned = recipient_attempt().finish_with_pin(pin).unwrap();
  let opened = pinned
    .open_bundle(
      v.text("signerEnrollment"),
      Purpose::Signer,
      &bundle("signerEnrollment", "signerOnlyBox", "signerFromServer"),
    )
    .unwrap();
  assert_eq!(opened.share().pair_id(), v.text("resultB"));
  assert_eq!(opened.anchor().unwrap().to_vec(), v.bytes("anchor"));
}
