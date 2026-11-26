#![allow(clippy::unwrap_used, reason = "test fixtures and assertions")]

use super::*;

const A: &str = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PEER: &str = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const DRAFT: &str = r#"{"created_at":1,"kind":1,"tags":[["t","note"]],"content":"hello"}"#;

fn parse(name: &str, params: &Value) -> Result<Request> {
  parse_request(
    &json!({"id":"request-1","method":name,"params":params}).to_string(),
    PublicKey::from_hex(A).unwrap(),
  )
}

#[test]
fn interprets_all_ten_methods() {
  let peer = PublicKey::from_hex(PEER).unwrap();
  let connect = parse(
    "connect",
    &json!([PEER, "token", "sign_event:1", r#"{"name":"Client"}"#]),
  )
  .unwrap();
  assert_eq!(
    connect.method,
    Method::Connect {
      signer: peer,
      secret: Some("token".into()),
      requested_permissions: Some("sign_event:1".into()),
      metadata: Some(ClientMetadata {
        name: Some("Client".into()),
        url: None,
        image: None
      }),
    }
  );
  assert_eq!(
    parse("connect", &json!([PEER])).unwrap().method,
    Method::Connect {
      signer: peer,
      secret: None,
      requested_permissions: None,
      metadata: None,
    }
  );
  for (name, method) in [
    ("get_public_key", Method::GetPublicKey),
    ("ping", Method::Ping),
    ("switch_relays", Method::SwitchRelays),
    ("logout", Method::Logout),
  ] {
    assert_eq!(parse(name, &json!([])).unwrap().method, method);
  }
  let user = PublicKey::from_hex(A).unwrap();
  assert_eq!(
    parse("sign_event", &json!([DRAFT])).unwrap().method,
    Method::SignEvent(user_event(DRAFT, user).unwrap())
  );
  for (name, body, method) in [
    (
      "nip44_encrypt",
      "hello",
      Method::Nip44Encrypt {
        peer,
        plaintext: "hello".into(),
      },
    ),
    (
      "nip44_decrypt",
      "payload",
      Method::Nip44Decrypt {
        peer,
        ciphertext: "payload".into(),
      },
    ),
    (
      "nip04_encrypt",
      "",
      Method::Nip04Encrypt {
        peer,
        plaintext: String::new(),
      },
    ),
    (
      "nip04_decrypt",
      "eA==?iv=eA==",
      Method::Nip04Decrypt {
        peer,
        ciphertext: "eA==?iv=eA==".into(),
      },
    ),
  ] {
    assert_eq!(parse(name, &json!([PEER, body])).unwrap().method, method);
  }
}

#[test]
fn rejects_invalid_parameters_for_all_ten_methods() {
  for (name, params) in [
    ("connect", json!([])),
    ("connect", json!(["bad key"])),
    ("connect", json!([PEER, "", "", r#"{"name":false}"#])),
    ("get_public_key", json!(["extra"])),
    ("ping", json!(["extra"])),
    ("sign_event", json!([r#"{"kind":1}"#])),
    ("sign_event", json!([DRAFT, "extra"])),
    ("nip44_encrypt", json!([PEER, ""])),
    ("nip44_decrypt", json!([PEER])),
    ("nip04_encrypt", json!(["bad key", "hello"])),
    ("nip04_decrypt", json!([PEER, 12])),
    ("switch_relays", json!(["wss://example.org"])),
    ("logout", json!({})),
  ] {
    assert!(parse(name, &params).is_err(), "{name}");
  }
}

#[test]
fn validates_envelope_ids_and_preserves_unknown_request_id() {
  let request = parse("future_method", &json!(["arg"])).unwrap();
  assert_eq!(request.id, "request-1");
  assert_eq!(request.method, Method::Unsupported);
  let user = PublicKey::from_hex(A).unwrap();
  for id in [
    json!(null),
    json!(7),
    json!(""),
    json!("\tbad"),
    json!("trailing "),
    json!("x\u{0000}y"),
    json!("a".repeat(MAX_ID_BYTES + 1)),
  ] {
    let text = json!({"id": id,"method": "ping","params":[]}).to_string();
    assert!(parse_request(&text, user).is_err());
  }
  assert!(parse_request(r#"{"id":"some","method":"ping"}"#, user).is_err());
}

#[test]
fn checks_message_parameter_and_tag_limits() {
  let user = PublicKey::from_hex(A).unwrap();
  assert!(parse_request(&" ".repeat(MAX_PLAINTEXT + 1), user).is_err());
  assert!(parse("future_method", &json!(["", "", "", "", ""])).is_err());
  assert!(parse(&"m".repeat(MAX_METHOD_BYTES + 1), &json!([])).is_err());
  assert!(
    parse(
      "connect",
      &json!([PEER, "s".repeat(MAX_CONNECT_FIELD_BYTES + 1)])
    )
    .is_err()
  );
  assert!(
    parse(
      "connect",
      &json!([PEER, "", "", " ".repeat(MAX_CONNECT_FIELD_BYTES + 1)])
    )
    .is_err()
  );
  for tags in [
    json!(vec![Vec::<String>::new(); MAX_TAGS + 1]),
    json!([vec![""; MAX_TAG_FIELDS + 1]]),
    json!([["t", 1]]),
  ] {
    let text = json!({"kind":1, "created_at":0, "content":"", "tags":tags}).to_string();
    assert!(user_event(&text, user).is_err());
  }
  let text = json!({"kind":1,"created_at":MAX_SAFE_TIMESTAMP+1,"content":"","tags":[]}).to_string();
  assert!(user_event(&text, user).is_err());
}

#[test]
fn draft_id_matches_nostr_tools_and_never_uses_client_id_or_signature() {
  let vector: Value = serde_json::from_str(include_str!("event-vector.json")).unwrap();
  let user = PublicKey::from_hex(vector["pubkey"].as_str().unwrap()).unwrap();
  let mut draft = vector["draft"].clone();
  let event = user_event(&draft.to_string(), user).unwrap();
  assert_eq!(event.pubkey, user);
  assert_eq!(hex::encode(event.id()), vector["id"].as_str().unwrap());

  draft["pubkey"] = json!(A);
  draft["id"] = json!("untrusted");
  draft["sig"] = json!("ignored");
  assert_eq!(user_event(&draft.to_string(), user).unwrap(), event);

  for wrong_author in [json!(PEER), Value::Null, json!("bad")] {
    draft["pubkey"] = wrong_author;
    assert!(user_event(&draft.to_string(), user).is_err());
  }
  draft["pubkey"] = json!(A);
  draft["kind"] = json!(KIND_NIP46);
  assert!(parse("sign_event", &json!([draft.to_string()])).is_err());
}

#[test]
fn responses_carry_one_outcome_and_escape_strings() {
  for (outcome, expected) in [
    (Ok("pong"), json!({"id":"i","result":"pong"})),
    (Ok(""), json!({"id":"i","result":""})),
    (Ok("null"), json!({"id":"i","result":"null"})),
    (Err("unsupported"), json!({"id":"i","error":"unsupported"})),
    (
      Err("bad\nrequest"),
      json!({"id":"i","error":"bad\nrequest"}),
    ),
  ] {
    let response = response("i", outcome).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&response).unwrap(), expected);
  }
  assert!(response("", Ok("pong")).is_err());
  assert!(response("i", Ok(&"x".repeat(MAX_PLAINTEXT))).is_err());
}

#[test]
fn recognizes_only_nip04_wire_shape() {
  assert!(is_nip04_content(
    "asChNsTlc0FxyVR/2kKscg==?iv=4XzKUzg4hc7Xv9m8LchTdw=="
  ));
  assert!(is_nip04_content("eA==?iv=eA=="));
  for content in [
    "",
    "YWJj",
    "YWJj?iv=",
    "?iv=YWJj",
    "YWJj?iv=YWJj?iv=YWJj",
    "YWJj?iv=YW_J",
    "====?iv=YWJj",
    "abc=\n?iv=YWJj",
  ] {
    assert!(!is_nip04_content(content));
  }
}
