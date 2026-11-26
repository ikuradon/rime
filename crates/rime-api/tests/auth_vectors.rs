//! Request-auth test vectors (`packages/api-types/vectors/request-auth.json`):
//! the canonical form, the digest, BIP-340 signatures over it, the header
//! format, the freshness window and the replay rule. The TypeScript side
//! (`packages/api-types/test/auth.test.ts`) recomputes the digests on its own.
//!
//! Regenerate: `cargo test -p rime-api --test auth_vectors -- --ignored write_auth_vectors`.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "test")]

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use k256::schnorr::{Signature, SigningKey, VerifyingKey};
use rime_api::auth::{
  AuthError, MAX_SKEW_SECS, Nonce16, RequestAuth, RequestToSign, is_fresh, signing_digest,
  signing_parts,
};
use rime_api::{Hex, Hex32, Hex64};
use serde_json::{Value, json};

fn path() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    .join("../../packages/api-types/vectors/request-auth.json")
}

fn hex(bytes: &[u8]) -> String {
  use std::fmt::Write as _;
  bytes.iter().fold(String::new(), |mut s, b| {
    let _ = write!(s, "{b:02x}");
    s
  })
}

fn error_name(e: AuthError) -> &'static str {
  match e {
    AuthError::Origin => "origin",
    AuthError::Method => "method",
    AuthError::Target => "target",
    AuthError::Body => "body",
    AuthError::Header => "header",
  }
}

struct Case {
  name: &'static str,
  secret: [u8; 32],
  origin: &'static str,
  method: &'static str,
  target: &'static str,
  body: &'static str,
  ts: u64,
  nonce: [u8; 16],
}

fn valid_cases() -> Vec<Case> {
  vec![
    Case {
      name: "create account (key not yet known)",
      secret: [1; 32],
      origin: "https://rime.example",
      method: "POST",
      target: "/v1/accounts",
      body: r#"{"op_id":"1111111111111111111111111111111111111111111111111111111111111111","device_key":"KEY","device_name":"iPhone"}"#,
      ts: 1_790_000_000,
      nonce: [0xa1; 16],
    },
    Case {
      name: "GET with an empty body",
      secret: [2; 32],
      origin: "https://rime.example",
      method: "GET",
      target: "/v1/devices",
      body: "",
      ts: 1_790_000_001,
      nonce: [0xb2; 16],
    },
    Case {
      name: "non-ASCII body, nested path, explicit port",
      secret: [3; 32],
      origin: "https://rime.example:8443",
      method: "POST",
      target: "/v1/jobs/4444444444444444444444444444444444444444444444444444444444444444/complete",
      body: r#"{"note":"こんにちは"}"#,
      ts: 1_790_000_002,
      nonce: [0xc3; 16],
    },
    Case {
      name: "development origin",
      secret: [4; 32],
      origin: "http://localhost:8080",
      method: "DELETE",
      target: "/v1/devices/self/push",
      body: "",
      ts: 0,
      nonce: [0; 16],
    },
  ]
}

type BadRequest = (
  &'static str,
  &'static str,
  &'static str,
  &'static str,
  AuthError,
);

const INVALID_REQUESTS: &[BadRequest] = &[
  (
    "https://rime.example/",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "https://Rime.example",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "https://rime.example:443",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "https://rime.example:08443",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "http://rime.example",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "https://user@rime.example",
    "GET",
    "/v1/devices",
    "",
    AuthError::Origin,
  ),
  (
    "https://rime.example",
    "get",
    "/v1/devices",
    "",
    AuthError::Method,
  ),
  (
    "https://rime.example",
    "PATCH",
    "/v1/devices",
    "",
    AuthError::Method,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/devices",
    "{}",
    AuthError::Body,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/devices/",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1//devices",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/devices?x=1",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/./devices",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/%64evices",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v1/Devices",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "/v2/devices",
    "",
    AuthError::Target,
  ),
  (
    "https://rime.example",
    "GET",
    "https://rime.example/v1/devices",
    "",
    AuthError::Target,
  ),
];

fn good_header() -> String {
  format!(
    "Rime-v1 key={}, ts=1790000000, nonce={}, sig={}",
    "11".repeat(32),
    "22".repeat(16),
    "33".repeat(64)
  )
}

fn invalid_headers() -> Vec<(&'static str, String)> {
  let g = good_header();
  vec![
    ("lowercase scheme", g.replacen("Rime-v1", "rime-v1", 1)),
    (
      "two spaces after the scheme",
      g.replacen("Rime-v1 ", "Rime-v1  ", 1),
    ),
    ("no space after a comma", g.replacen(", ts", ",ts", 1)),
    (
      "fields out of order",
      format!(
        "Rime-v1 ts=1790000000, key={}, nonce={}, sig={}",
        "11".repeat(32),
        "22".repeat(16),
        "33".repeat(64)
      ),
    ),
    (
      "leading zero in ts",
      g.replacen("ts=1790000000", "ts=01790000000", 1),
    ),
    (
      "signed ts",
      g.replacen("ts=1790000000", "ts=+1790000000", 1),
    ),
    (
      "ts over u64",
      g.replacen("ts=1790000000", "ts=18446744073709551616", 1),
    ),
    (
      "uppercase hex",
      g.replacen(&"11".repeat(32), &"AA".repeat(32), 1),
    ),
    (
      "short nonce",
      g.replacen(&"22".repeat(16), &"22".repeat(15), 1),
    ),
    ("missing sig", g.split(", sig=").next().unwrap().to_owned()),
    ("extra field", format!("{g}, x=1")),
    ("trailing comma", format!("{g},")),
    ("Bearer token", "Bearer abc".to_owned()),
  ]
}

fn freshness() -> Vec<(u64, u64)> {
  let now = 1_790_000_000;
  vec![
    (now, now),
    (now - MAX_SKEW_SECS, now),
    (now - MAX_SKEW_SECS - 1, now),
    (now + MAX_SKEW_SECS, now),
    (now + MAX_SKEW_SECS + 1, now),
    (0, now),
    (u64::MAX, now),
  ]
}

/// Replay rule as a reference model: fresh → unique insert of (key, nonce);
/// rows are purged once `now > ts + MAX_SKEW_SECS`.
struct NonceTable(BTreeMap<(String, String), u64>);

impl NonceTable {
  fn accept(&mut self, key: &str, nonce: &str, ts: u64, now: u64) -> bool {
    self.0.retain(|_, ts| now <= *ts + MAX_SKEW_SECS);
    if !is_fresh(ts, now) {
      return false;
    }
    self
      .0
      .insert((key.to_owned(), nonce.to_owned()), ts)
      .is_none()
  }
}

fn replay_steps() -> Vec<(&'static str, &'static str, &'static str, u64, u64)> {
  let (k1, k2) = ("k1", "k2");
  let t = 1_790_000_000;
  vec![
    ("first use", k1, "n1", t, t),
    ("same key and nonce again", k1, "n1", t, t + 1),
    ("same nonce, other key", k2, "n1", t, t + 1),
    ("same key, new nonce", k1, "n2", t, t + 1),
    (
      "replay at the end of the window",
      k1,
      "n1",
      t,
      t + MAX_SKEW_SECS,
    ),
    (
      "replay after the window (stale)",
      k1,
      "n1",
      t,
      t + MAX_SKEW_SECS + 1,
    ),
    (
      "reused nonce with a new ts after purge",
      k1,
      "n1",
      t + 200,
      t + 200,
    ),
  ]
}

fn build() -> Value {
  let valid: Vec<Value> = valid_cases()
    .into_iter()
    .map(|c| {
      let sk = SigningKey::from_bytes(&c.secret).unwrap();
      let key = Hex32::from_bytes(&sk.verifying_key().to_bytes().into());
      let body = c.body.replace("KEY", key.as_str());
      let nonce = Nonce16::from_bytes(&c.nonce);
      let req = RequestToSign {
        origin: c.origin,
        method: c.method,
        target: c.target,
        body: body.as_bytes(),
        key: &key,
        ts: c.ts,
        nonce: &nonce,
      };
      let parts = signing_parts(&req).unwrap();
      let digest = signing_digest(&req).unwrap();
      let sig: Signature = sk.sign_raw(&digest, &[0; 32]).unwrap();
      let sig = Hex64::from_bytes(&sig.to_bytes());
      let header = RequestAuth {
        key: key.clone(),
        ts: c.ts,
        nonce,
        sig,
      }
      .to_header();
      json!({
        "name": c.name,
        "secret_key": hex(&c.secret),
        "origin": c.origin,
        "method": c.method,
        "target": c.target,
        "body": body,
        "key": key.as_str(),
        "ts": c.ts,
        "nonce": hex(&c.nonce),
        "parts": parts.iter().map(|p| hex(p)).collect::<Vec<_>>(),
        "digest": hex(&digest),
        "header": header,
      })
    })
    .collect();
  let invalid_request: Vec<Value> = INVALID_REQUESTS
    .iter()
    .copied()
    .map(|(origin, method, target, body, e)| {
      json!({ "origin": origin, "method": method, "target": target, "body": body, "error": error_name(e) })
    })
    .collect();
  let invalid_header: Vec<Value> = invalid_headers()
    .into_iter()
    .map(|(name, header)| json!({ "name": name, "header": header }))
    .collect();
  let fresh: Vec<Value> = freshness()
    .into_iter()
    .map(|(ts, now)| json!({ "ts": ts, "now": now, "fresh": is_fresh(ts, now) }))
    .collect();
  let mut table = NonceTable(BTreeMap::new());
  let replay: Vec<Value> = replay_steps()
    .into_iter()
    .map(|(name, key, nonce, ts, now)| {
      json!({ "name": name, "key": key, "nonce": nonce, "ts": ts, "now": now,
              "accept": table.accept(key, nonce, ts, now) })
    })
    .collect();
  json!({
    "tag": rime_api::auth::AUTH_TAG,
    "max_skew_secs": MAX_SKEW_SECS,
    "valid": valid,
    "invalid_request": invalid_request,
    "invalid_header": invalid_header,
    "freshness": fresh,
    "replay": replay,
  })
}

#[test]
#[ignore = "writes the vector file"]
fn write_auth_vectors() {
  let text = serde_json::to_string_pretty(&build()).unwrap();
  fs::write(path(), format!("{text}\n")).unwrap();
}

#[test]
fn vectors_match() {
  let file: Value = serde_json::from_str(&fs::read_to_string(path()).unwrap()).unwrap();
  assert_eq!(
    file,
    build(),
    "regenerate with write_auth_vectors and review the diff"
  );
}

/// The file's signatures verify under its keys, and its headers parse back.
#[test]
fn signatures_and_headers() {
  let file: Value = serde_json::from_str(&fs::read_to_string(path()).unwrap()).unwrap();
  for v in file["valid"].as_array().unwrap() {
    let auth = RequestAuth::parse(v["header"].as_str().unwrap()).unwrap();
    assert_eq!(auth.to_header(), v["header"].as_str().unwrap());
    let key = Hex::<32>::try_from(v["key"].as_str().unwrap().to_owned()).unwrap();
    assert_eq!(auth.key, key);
    let vk = VerifyingKey::from_bytes(&key.to_bytes()).unwrap();
    let digest = signing_digest(&RequestToSign {
      origin: v["origin"].as_str().unwrap(),
      method: v["method"].as_str().unwrap(),
      target: v["target"].as_str().unwrap(),
      body: v["body"].as_str().unwrap().as_bytes(),
      key: &key,
      ts: v["ts"].as_u64().unwrap(),
      nonce: &auth.nonce,
    })
    .unwrap();
    let sig = Signature::try_from(auth.sig.to_bytes().as_slice()).unwrap();
    assert!(vk.verify_raw(&digest, &sig).is_ok(), "{}", v["name"]);
    // Any change to what is signed breaks the signature.
    let mut other = digest;
    other[0] ^= 1;
    assert!(vk.verify_raw(&other, &sig).is_err());
  }
  for v in file["invalid_header"].as_array().unwrap() {
    assert_eq!(
      RequestAuth::parse(v["header"].as_str().unwrap()),
      Err(AuthError::Header),
      "{}",
      v["name"]
    );
  }
  assert!(RequestAuth::parse(&good_header()).is_ok());
  let nonce = Nonce16::from_bytes(&[0; 16]);
  let key = Hex32::from_bytes(&[1; 32]);
  for (origin, method, target, body, error) in INVALID_REQUESTS.iter().copied() {
    let req = RequestToSign {
      origin,
      method,
      target,
      body: body.as_bytes(),
      key: &key,
      ts: 0,
      nonce: &nonce,
    };
    assert_eq!(
      signing_digest(&req),
      Err(error),
      "{origin} {method} {target}"
    );
  }
}
