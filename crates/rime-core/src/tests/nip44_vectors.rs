//! Item 7: NIP-44 v2 on top of the cooperative ECDH, against the official
//! vectors (paulmillr/nip44, checksum published in NIP-44) and the nostr crate.

use rand_core::OsRng;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{coop_ecdh, dealer_pair, dkg_pair, nostr_keys, nostr_pk, rime_pk};
use crate::nip44::{self, ConversationKey};
use crate::point;
use crate::share::{KeyPurpose, PublicKey};

const VECTORS: &[u8] = include_bytes!("../../tests/vectors/nip44.vectors.json");
const VECTORS_SHA256: &str = "269ed0f69e4c192512cc779e78c555090cebc7c785b609e338a62afc3ce25040";

#[derive(Deserialize)]
struct File {
  v2: V2,
}
#[derive(Deserialize)]
struct V2 {
  valid: Valid,
  invalid: Invalid,
}
#[derive(Deserialize)]
struct Valid {
  get_conversation_key: Vec<ConvKey>,
  get_message_keys: MessageKeys,
  calc_padded_len: Vec<(u64, u64)>,
  encrypt_decrypt: Vec<EncDec>,
  encrypt_decrypt_long_msg: Vec<Long>,
}
#[derive(Deserialize)]
struct ConvKey {
  sec1: String,
  pub2: String,
  #[serde(default)]
  conversation_key: String,
}
#[derive(Deserialize)]
struct MessageKeys {
  conversation_key: String,
  keys: Vec<MessageKey>,
}
#[derive(Deserialize)]
struct MessageKey {
  nonce: String,
  chacha_key: String,
  chacha_nonce: String,
  hmac_key: String,
}
#[derive(Deserialize)]
struct EncDec {
  sec1: String,
  sec2: String,
  conversation_key: String,
  nonce: String,
  plaintext: String,
  payload: String,
}
#[derive(Deserialize)]
struct Long {
  conversation_key: String,
  nonce: String,
  pattern: String,
  repeat: usize,
  plaintext_sha256: String,
  payload_sha256: String,
}
#[derive(Deserialize)]
struct Invalid {
  encrypt_msg_lengths: Vec<usize>,
  get_conversation_key: Vec<ConvKey>,
  decrypt: Vec<BadPayload>,
}
#[derive(Deserialize)]
struct BadPayload {
  conversation_key: String,
  payload: String,
  note: String,
}

fn vectors() -> V2 {
  assert_eq!(
    hex::encode(Sha256::digest(VECTORS)),
    VECTORS_SHA256,
    "vector file changed"
  );
  serde_json::from_slice::<File>(VECTORS).unwrap().v2
}

fn b32(s: &str) -> [u8; 32] {
  hex::decode(s).unwrap().try_into().unwrap()
}

fn ck(s: &str) -> ConversationKey {
  ConversationKey::from_bytes_for_tests(KeyPurpose::User, b32(s))
}

fn public_of(secret: &str) -> PublicKey {
  let scalar = point::scalar_from_be(&b32(secret)).unwrap();
  PublicKey::from_bytes(point::x_only(&(k256::ProjectivePoint::GENERATOR * *scalar))).unwrap()
}

/// sec1 is split into a (device, server) pair; the conversation key comes out
/// of the cooperative ECDH.
fn coop_conversation_key(sec1: &str, pub2: PublicKey) -> ConversationKey {
  let (dev, srv) = dealer_pair(&b32(sec1)).unwrap();
  ConversationKey::derive(&coop_ecdh(&dev, &srv, pub2))
}

#[test]
fn valid_get_conversation_key() {
  let v = vectors();
  assert_eq!(v.valid.get_conversation_key.len(), 35);
  for t in &v.valid.get_conversation_key {
    let key = coop_conversation_key(&t.sec1, PublicKey::from_hex(&t.pub2).unwrap());
    assert_eq!(
      hex::encode(key.as_bytes()),
      t.conversation_key,
      "sec1={}",
      t.sec1
    );
  }
}

#[test]
fn valid_get_message_keys() {
  let v = vectors().valid.get_message_keys;
  let key = ck(&v.conversation_key);
  for t in &v.keys {
    let keys = nip44::message_keys(&key, &b32(&t.nonce)).unwrap();
    assert_eq!(hex::encode(*keys.chacha_key), t.chacha_key);
    assert_eq!(hex::encode(*keys.chacha_nonce), t.chacha_nonce);
    assert_eq!(hex::encode(*keys.hmac_key), t.hmac_key);
  }
}

#[test]
fn valid_calc_padded_len() {
  for (len, padded) in vectors().valid.calc_padded_len {
    assert_eq!(nip44::padded_len(len), padded, "len={len}");
  }
}

#[test]
fn valid_encrypt_decrypt() {
  for t in vectors().valid.encrypt_decrypt {
    // Sender side: sec1 is a Rime pair.
    let key = coop_conversation_key(&t.sec1, public_of(&t.sec2));
    assert_eq!(hex::encode(key.as_bytes()), t.conversation_key);
    let payload = nip44::encrypt_with_nonce(&key, &t.plaintext, &b32(&t.nonce)).unwrap();
    assert_eq!(payload, t.payload);
    // Receiver side: sec2 is a Rime pair.
    let key = coop_conversation_key(&t.sec2, public_of(&t.sec1));
    assert_eq!(nip44::decrypt(&key, &t.payload).unwrap(), t.plaintext);
  }
}

fn check_long(
  key: &ConversationKey,
  nonce: &str,
  plaintext: &str,
  pt_sha: &str,
  payload_sha: &str,
) {
  assert_eq!(hex::encode(Sha256::digest(plaintext.as_bytes())), pt_sha);
  let payload = nip44::encrypt_with_nonce(key, plaintext, &b32(nonce)).unwrap();
  assert_eq!(hex::encode(Sha256::digest(payload.as_bytes())), payload_sha);
  assert_eq!(nip44::decrypt(key, &payload).unwrap(), plaintext);
}

#[test]
fn valid_encrypt_decrypt_long_msg() {
  for t in vectors().valid.encrypt_decrypt_long_msg {
    let plaintext = t.pattern.repeat(t.repeat);
    check_long(
      &ck(&t.conversation_key),
      &t.nonce,
      &plaintext,
      &t.plaintext_sha256,
      &t.payload_sha256,
    );
  }
}

/// The extended-length-prefix table in NIP-44 ("Extended length prefix test
/// vectors"), which is not part of the JSON file.
#[test]
fn extended_prefix_vectors_from_nip44() {
  let key = ck("c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d");
  let nonce = "0000000000000000000000000000000000000000000000000000000000000001";
  for (len, pt_sha, payload_sha) in [
    (
      65535,
      "6e1bebca6a8229364a162a72ef064826c4cd7457bf54f190ef782bd9deff3e42",
      "6d8c2810d1e870fbaa1f0a0937126cca837a15f9260e27060c331d70a3c0bc84",
    ),
    (
      65536,
      "bf718b6f653bebc184e1479f1935b8da974d701b893afcf49e701f3e2f9f9c5a",
      "b7b4edb36ba92e267d322d56d9aebc22e7fa96ff52e3c12adc07f07a43cbc616",
    ),
    (
      65537,
      "008ffc88d3c96a9f307524eb361e47c5222a887fc45fa0c1fb8d429c5c23b430",
      "eeb7c7c5373894ea2c1547cfd3ccb15d5a0b2d619da852e5c79df792dcc9e435",
    ),
  ] {
    check_long(&key, nonce, &"a".repeat(len), pt_sha, payload_sha);
  }
}

/// `invalid.encrypt_msg_lengths` predates the extended prefix: under the
/// current NIP-44 text 65536 and 100000 are valid. 0 is invalid by the spec and
/// 10000000 exceeds Rime's own cap ([`nip44::MAX_PLAINTEXT`]).
#[test]
fn invalid_encrypt_msg_lengths() {
  let key = ck("c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d");
  let lengths = vectors().invalid.encrypt_msg_lengths;
  assert_eq!(lengths, [0, 65536, 100_000, 10_000_000]);
  for len in lengths {
    let result = nip44::encrypt(&key, &"a".repeat(len), &mut OsRng);
    let expect_ok = (65536..=nip44::MAX_PLAINTEXT).contains(&len);
    assert_eq!(result.is_ok(), expect_ok, "len={len}");
  }
}

#[test]
fn invalid_get_conversation_key() {
  for t in vectors().invalid.get_conversation_key {
    let sec_ok = dealer_pair(&b32(&t.sec1)).is_ok();
    let pub_ok = PublicKey::from_hex(&t.pub2).is_ok();
    assert!(
      !(sec_ok && pub_ok),
      "accepted invalid sec1={} pub2={}",
      t.sec1,
      t.pub2
    );
  }
}

#[test]
fn invalid_decrypt() {
  for t in vectors().invalid.decrypt {
    assert!(
      nip44::decrypt(&ck(&t.conversation_key), &t.payload).is_err(),
      "{}",
      t.note
    );
  }
}

/// Live interop with the nostr crate (libsecp256k1 for ECDH).
#[test]
fn round_trip_with_the_nostr_crate() {
  use nostr::nips::nip44 as theirs;
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer = nostr_keys(
    &<k256::Scalar as k256::elliptic_curve::Field>::random(&mut OsRng)
      .to_bytes()
      .into(),
  );
  let key = ConversationKey::derive(&coop_ecdh(&dev, &srv, rime_pk(&peer.public_key())));
  let a = nostr_pk(dev.public_key());
  for msg in ["hi", "日本語と🦄", &"x".repeat(5000)] {
    let ct = nip44::encrypt_rpc(&key, msg, &mut OsRng).unwrap();
    assert_eq!(theirs::decrypt(peer.secret_key(), &a, &ct).unwrap(), msg);
    let ct = theirs::encrypt(peer.secret_key(), &a, msg, theirs::Version::V2).unwrap();
    assert_eq!(nip44::decrypt_rpc(&key, &ct).unwrap(), msg);
  }
}

/// Review finding 5: B encrypts and decrypts the content of kind 24133
/// events with a NIP-46 client (the nostr crate), and nothing else.
#[test]
fn signer_key_round_trips_nip46_content() {
  use nostr::nips::nip44 as theirs;
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  let client = nostr_keys(
    &<k256::Scalar as k256::elliptic_curve::Field>::random(&mut OsRng)
      .to_bytes()
      .into(),
  );
  let client_pk = rime_pk(&client.public_key());
  let b = nostr_pk(b_dev.public_key());
  let key = ConversationKey::derive(&coop_ecdh(&b_dev, &b_srv, client_pk));

  // Client -> signer: a request in a kind 24133 event.
  let request = r#"{"id":"1","method":"sign_event","params":["{}"]}"#;
  let ct = theirs::encrypt(client.secret_key(), &b, request, theirs::Version::V2).unwrap();
  assert_eq!(nip44::decrypt_nip46(&key, &ct).unwrap(), request);

  // Signer -> client: the response, in a kind 24133 event signed by B.
  let response = r#"{"id":"1","result":"ok"}"#;
  let content = nip44::encrypt_nip46(&key, response, &mut OsRng).unwrap();
  let mut event = super::nip46(b_dev.public_key());
  event.tags = vec![vec!["p".into(), client_pk.to_hex()]];
  event.content = content.clone();
  let signed = super::sign_with(&b_dev, &b_srv, &event).unwrap();
  assert!(super::nostr_verify(&signed));
  assert_eq!(
    theirs::decrypt(client.secret_key(), &b, &content).unwrap(),
    response
  );

  // B's key refuses the user's RPC paths and non-NIP-46 plaintexts.
  assert!(matches!(
    nip44::encrypt_rpc(&key, "hi", &mut OsRng),
    Err(crate::Error::Policy(_))
  ));
  assert!(matches!(
    nip44::decrypt_rpc(&key, &ct),
    Err(crate::Error::Policy(_))
  ));
  assert!(nip44::encrypt_nip46(&key, "not json", &mut OsRng).is_err());
  let plain = theirs::encrypt(client.secret_key(), &b, "hello", theirs::Version::V2).unwrap();
  assert!(nip44::decrypt_nip46(&key, &plain).is_err());
}

/// Review finding 5: A's conversation keys do not do NIP-46 content.
#[test]
fn user_key_refuses_nip46_content() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer = rime_pk(
    &nostr_keys(
      &<k256::Scalar as k256::elliptic_curve::Field>::random(&mut OsRng)
        .to_bytes()
        .into(),
    )
    .public_key(),
  );
  let key = ConversationKey::derive(&coop_ecdh(&dev, &srv, peer));
  assert!(matches!(
    nip44::encrypt_nip46(&key, r#"{"id":"1"}"#, &mut OsRng),
    Err(crate::Error::Policy(_))
  ));
  let ct = nip44::encrypt_rpc(&key, r#"{"id":"1"}"#, &mut OsRng).unwrap();
  assert!(matches!(
    nip44::decrypt_nip46(&key, &ct),
    Err(crate::Error::Policy(_))
  ));
}

#[test]
fn response_binding_uses_stable_keyed_jcs_tags() {
  let signer =
    PublicKey::from_hex("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
      .unwrap();
  let client =
    PublicKey::from_hex("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5")
      .unwrap();
  let key = ConversationKey::from_bytes_for_tests(KeyPurpose::Signer, [17; 32]);
  let account = [34; 32];
  let a = r#"{"id":"r:雪","method":"future","params":["\n","\\","😀"]}"#;
  let b =
    r#" { "params": ["\u000a", "\u005c", "\ud83d\ude00"], "method":"future", "id":"r:\u96ea" } "#;
  let tags = key.response_binding(&account, signer, client, a).unwrap();
  assert_eq!(
    tags.map(hex::encode),
    [
      "4b97a71cb18953fd320a0af328520724b39348407f11444eeeca70c4ea3f5db1",
      "7c20eb27e339c0aae85d99e83bd814c951c49888a65917cfaef11998351bf286",
    ],
  );
  assert_eq!(
    key.response_binding(&account, signer, client, b).unwrap(),
    tags
  );
  let edited = a.replace("future", "ping");
  let edited = key
    .response_binding(&account, signer, client, &edited)
    .unwrap();
  assert_eq!(edited[0], tags[0]);
  assert_ne!(edited[1], tags[1]);
  for invalid in [
    r#"{"id":"1","\u0069d":"2","method":"ping","params":[]}"#,
    r#"{"id":"1","method":"ping","params":[],"params":[]}"#,
    r#"{"id":"","method":"ping","params":[]}"#,
    r#"["1","ping",[]]"#,
  ] {
    assert!(
      key
        .response_binding(&account, signer, client, invalid)
        .is_err()
    );
  }
}

#[test]
fn response_binding_separates_unusable_requests_and_ignores_unknown_fields() {
  let signer =
    PublicKey::from_hex("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
      .unwrap();
  let client =
    PublicKey::from_hex("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5")
      .unwrap();
  let key = ConversationKey::from_bytes_for_tests(KeyPurpose::Signer, [17; 32]);
  let bind = |text: &str| {
    key
      .response_binding(&[34; 32], signer, client, text)
      .unwrap()
  };
  let valid = bind(r#"{"id":"r","method":"sign_event","params":["{}"]}"#);
  assert_eq!(
    bind(r#"{"v":[{}],"id":"r","method":"sign_event","params":["{}"],"x":null}"#),
    valid
  );
  // Values that a JSON number or map type would merge stay different.
  let mut digests = vec![valid[1]];
  for text in [
    r#"{"id":"r"}"#,
    r#"{"id":"r","method":"sign_event"}"#,
    r#"{"id":"r","method":"sign_event","params":null}"#,
    r#"{"id":"r","method":"sign_event","params":[{}]}"#,
    r#"{"id":"r","method":"sign_event","params":[{"a":1,"a":2}]}"#,
    r#"{"id":"r","method":"sign_event","params":[{"a":2}]}"#,
    r#"{"id":"r","method":"sign_event","params":[9007199254740993000000]}"#,
    r#"{"id":"r","method":"sign_event","params":[9007199254740993000001]}"#,
  ] {
    let tags = bind(text);
    assert_eq!(tags[0], valid[0], "{text}");
    assert_eq!(tags, bind(text));
    assert!(!digests.contains(&tags[1]), "{text}");
    digests.push(tags[1]);
  }
}
