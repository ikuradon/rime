//! U1-e: the device key signs exactly the request digest of `rime-api`
//! (the shared vectors' signatures come out the same), the server's check
//! refuses anything else, and the stored form has one encoding.

use rand_core::{CryptoRng, OsRng, RngCore};
use rime_api::auth::{Nonce16, RequestAuth, RequestToSign};
use rime_api::{Hex32, Hex64};
use serde::Deserialize;

use crate::Error;
use crate::device_key::{self, DeviceKey, verify_request};
use crate::wire::HEADER_LEN;

/// `aux_rand` of all zeros, as the vectors were made.
struct ZeroRng;

impl RngCore for ZeroRng {
  fn next_u32(&mut self) -> u32 {
    0
  }
  fn next_u64(&mut self) -> u64 {
    0
  }
  fn fill_bytes(&mut self, dest: &mut [u8]) {
    dest.fill(0);
  }
  fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
    dest.fill(0);
    Ok(())
  }
}

impl CryptoRng for ZeroRng {}

#[derive(Deserialize)]
struct Vectors {
  valid: Vec<Valid>,
}

#[derive(Deserialize)]
struct Valid {
  name: String,
  secret_key: String,
  origin: String,
  method: String,
  target: String,
  body: String,
  key: String,
  ts: u64,
  nonce: String,
  header: String,
}

fn vectors() -> Vectors {
  let path = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/api-types/vectors/request-auth.json"
  );
  serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn key_of(secret_hex: &str) -> DeviceKey {
  let mut secret = [0u8; 32];
  hex::decode_to_slice(secret_hex, &mut secret).unwrap();
  DeviceKey::from_secret_for_tests(&secret)
}

#[test]
fn signatures_match_the_shared_vectors() {
  let v = vectors();
  assert!(!v.valid.is_empty());
  for case in v.valid {
    let key = key_of(&case.secret_key);
    assert_eq!(key.public_key().to_hex(), case.key, "{}", case.name);
    let hex_key = Hex32::try_from(case.key.clone()).unwrap();
    let nonce = Nonce16::try_from(case.nonce.clone()).unwrap();
    let req = RequestToSign {
      origin: &case.origin,
      method: &case.method,
      target: &case.target,
      body: case.body.as_bytes(),
      key: &hex_key,
      ts: case.ts,
      nonce: &nonce,
    };
    let auth = key.sign_request(&req, &mut ZeroRng).unwrap();
    assert_eq!(auth.to_header(), case.header, "{}", case.name);
    let parsed = RequestAuth::parse(&case.header).unwrap();
    let signer = verify_request(
      &parsed,
      &case.origin,
      &case.method,
      &case.target,
      case.body.as_bytes(),
    )
    .unwrap();
    assert_eq!(signer, key.public_key());
  }
}

fn request<'a>(key: &'a Hex32, nonce: &'a Nonce16, body: &'a [u8]) -> RequestToSign<'a> {
  RequestToSign {
    origin: "https://rime.example",
    method: "POST",
    target: "/v1/sync/records",
    body,
    key,
    ts: 1_790_000_000,
    nonce,
  }
}

#[test]
#[allow(clippy::too_many_lines, reason = "one case per field of the request")]
fn the_server_refuses_anything_but_the_signed_request() {
  let key = DeviceKey::generate(&mut OsRng);
  let hex_key = device_key::key_hex(key.public_key());
  let nonce = device_key::request_nonce(&mut OsRng);
  let body = br#"{"x":1}"#;
  let auth = key
    .sign_request(&request(&hex_key, &nonce, body), &mut OsRng)
    .unwrap();
  let ok = |auth: &RequestAuth, origin: &str, method: &str, target: &str, body: &[u8]| {
    verify_request(auth, origin, method, target, body)
  };
  assert_eq!(
    ok(
      &auth,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      body
    )
    .unwrap(),
    key.public_key()
  );
  // Another origin, method, target or body.
  assert!(matches!(
    ok(
      &auth,
      "https://evil.example",
      "POST",
      "/v1/sync/records",
      body
    ),
    Err(Error::InvalidSignature)
  ));
  assert!(
    ok(
      &auth,
      "https://rime.example",
      "PUT",
      "/v1/sync/records",
      body
    )
    .is_err()
  );
  assert!(
    ok(
      &auth,
      "https://rime.example",
      "POST",
      "/v1/sync/epochs",
      body
    )
    .is_err()
  );
  assert!(
    ok(
      &auth,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      b"{}"
    )
    .is_err()
  );
  // Not canonical: refused before the signature.
  assert!(matches!(
    ok(
      &auth,
      "https://rime.example/",
      "POST",
      "/v1/sync/records",
      body
    ),
    Err(Error::Auth(_))
  ));
  // Another timestamp, nonce or key in the header.
  let mut later = auth.clone();
  later.ts += 1;
  assert!(
    ok(
      &later,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      body
    )
    .is_err()
  );
  let mut other_nonce = auth.clone();
  other_nonce.nonce = device_key::request_nonce(&mut OsRng);
  assert!(
    ok(
      &other_nonce,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      body
    )
    .is_err()
  );
  let other = DeviceKey::generate(&mut OsRng);
  let mut other_key = auth.clone();
  other_key.key = device_key::key_hex(other.public_key());
  assert!(
    ok(
      &other_key,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      body
    )
    .is_err()
  );
  // A flipped signature bit.
  let mut sig = auth.sig.to_bytes();
  sig[40] ^= 1;
  let mut flipped = auth;
  flipped.sig = Hex64::from_bytes(&sig);
  assert!(
    ok(
      &flipped,
      "https://rime.example",
      "POST",
      "/v1/sync/records",
      body
    )
    .is_err()
  );
}

#[test]
fn a_device_key_signs_only_requests_naming_it() {
  let key = DeviceKey::generate(&mut OsRng);
  let other = device_key::key_hex(DeviceKey::generate(&mut OsRng).public_key());
  let nonce = device_key::request_nonce(&mut OsRng);
  assert!(matches!(
    key.sign_request(&request(&other, &nonce, b""), &mut OsRng),
    Err(Error::Auth(_))
  ));
  // `GET` with a body is not a canonical request.
  let own = device_key::key_hex(key.public_key());
  let mut get = request(&own, &nonce, b"x");
  get.method = "GET";
  assert!(matches!(
    key.sign_request(&get, &mut OsRng),
    Err(Error::Auth(_))
  ));
}

#[test]
fn the_stored_key_has_one_encoding() {
  let key = DeviceKey::generate(&mut OsRng);
  let stored = key.export_secret();
  assert_eq!(stored.len(), HEADER_LEN + 32);
  let back = DeviceKey::import_secret(&stored).unwrap();
  assert_eq!(back.public_key(), key.public_key());
  // The other secret of the same x-only key (n - d) is refused.
  let mut d = [0u8; 32];
  d.copy_from_slice(&stored[HEADER_LEN..]);
  let negated = crate::point::scalar_from_be(&d).unwrap().negate();
  let mut other = stored.to_vec();
  other[HEADER_LEN..].copy_from_slice(&negated.to_bytes());
  assert!(DeviceKey::import_secret(&other).is_err());
  // Zero, the order, trailing bytes, another kind.
  let mut zero = stored.to_vec();
  zero[HEADER_LEN..].fill(0);
  assert!(DeviceKey::import_secret(&zero).is_err());
  let mut big = stored.to_vec();
  big[HEADER_LEN..].fill(0xff);
  assert!(DeviceKey::import_secret(&big).is_err());
  let mut longer = stored.to_vec();
  longer.push(0);
  assert!(DeviceKey::import_secret(&longer).is_err());
  let mut kind = stored.to_vec();
  kind[4] = crate::wire::Kind::ForServer as u8;
  assert!(DeviceKey::import_secret(&kind).is_err());
  // Debug shows only the public key.
  let secret_hex = hex::encode(d);
  assert!(!format!("{key:?}").contains(&secret_hex));
}

#[test]
fn ecdh_between_device_keys_is_symmetric() {
  let a = DeviceKey::generate(&mut OsRng);
  let b = DeviceKey::generate(&mut OsRng);
  assert_eq!(
    *a.ecdh_x(b.public_key()).unwrap(),
    *b.ecdh_x(a.public_key()).unwrap()
  );
  let c = DeviceKey::generate(&mut OsRng);
  assert_ne!(
    *a.ecdh_x(b.public_key()).unwrap(),
    *a.ecdh_x(c.public_key()).unwrap()
  );
}
