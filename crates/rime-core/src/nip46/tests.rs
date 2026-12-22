#![allow(clippy::unwrap_used, reason = "test fixtures and assertions")]

use super::*;

const A: &str = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const PEER: &str = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const DRAFT: &str = r#"{"created_at":1,"kind":1,"tags":[["t","note"]],"content":"hello"}"#;

fn parse(name: &str, params: &Value) -> std::result::Result<Request, RequestError> {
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
    ("connect", json!([PEER, "", "", "not json"])),
    ("connect", json!([PEER, "", "", r#"{"name":false}"#])),
    ("get_public_key", json!(["", "extra"])),
    ("ping", json!(["", "extra"])),
    ("sign_event", json!([r#"{"kind":1}"#])),
    ("sign_event", json!([DRAFT, "extra"])),
    ("nip44_encrypt", json!([PEER, ""])),
    ("nip44_decrypt", json!([PEER])),
    ("nip04_encrypt", json!(["bad key", "hello"])),
    ("nip04_decrypt", json!([PEER, 12])),
    ("switch_relays", json!(["wss://example.org"])),
    ("logout", json!({})),
    (
      "sign_event",
      json!([{"kind":1,"created_at":1,"content":"","tags":[]}]),
    ),
    (
      "sign_event",
      json!([r#"{"kind":1,"created_at":1,"content":""}"#]),
    ),
  ] {
    assert_eq!(
      parse(name, &params).unwrap_err().id(),
      Some("request-1"),
      "{name}"
    );
  }
}

#[test]
fn accepts_the_harmless_deviations_of_real_clients() {
  let connect = |secret: &str| Method::Connect {
    secret: Some(secret.into()),
    requested_permissions: None,
    metadata: None,
  };
  // NDK leaves the first parameter empty, or sends the user's key after a login.
  for first in ["", A, PEER, "npub"] {
    let request = parse("connect", &json!([first, "token"])).unwrap();
    assert_eq!(request.method, connect("token"));
  }
  assert_eq!(
    parse("connect", &json!([PEER, "token", "", ""]))
      .unwrap()
      .method,
    connect("token")
  );
  let nulls = r#"{"name":null,"url":"https://example.org","image":null}"#;
  assert_eq!(
    parse("connect", &json!([PEER, "token", "", nulls]))
      .unwrap()
      .method,
    Method::Connect {
      secret: Some("token".into()),
      requested_permissions: None,
      metadata: Some(ClientMetadata {
        name: None,
        url: Some("https://example.org".into()),
        image: None,
      }),
    }
  );
  assert_eq!(
    parse("get_public_key", &json!([""])).unwrap().method,
    Method::GetPublicKey
  );
  assert_eq!(parse("ping", &json!(["x"])).unwrap().method, Method::Ping);
  let user = PublicKey::from_hex(A).unwrap();
  let mut draft: Value = serde_json::from_str(DRAFT).unwrap();
  draft["pubkey"] = json!("");
  assert_eq!(
    user_event(&draft.to_string(), user).unwrap(),
    user_event(DRAFT, user).unwrap()
  );
  let extra = r#"{"id":"r","jsonrpc":"2.0","method":"ping","params":[],"x":{"a":[1e999]}}"#;
  assert_eq!(parse_request(extra, user).unwrap().method, Method::Ping);
}

#[test]
fn an_unusable_request_keeps_its_id_and_a_repeated_field_does_not() {
  let user = PublicKey::from_hex(A).unwrap();
  let deep = format!(
    r#"{{"id":"r","method":"ping","params":{}{}}}"#,
    "[".repeat(1000),
    "]".repeat(1000)
  );
  for text in [
    r#"{"id":"r"}"#,
    r#"{"id":"r","params":[]}"#,
    r#"{"id":"r","method":null,"params":[]}"#,
    r#"{"id":"r","method":"ping","params":null}"#,
    r#"{"id":"r","method":"ping","params":[1e999]}"#,
    r#"{"id":"r","method":"nip44_encrypt","params":["x","\ud83d"]}"#,
    &deep,
  ] {
    assert_eq!(parse_request(text, user).unwrap_err().id(), Some("r"));
  }
  for text in [
    r#"{"id":"r","\u0069d":"r","method":"ping","params":[]}"#,
    r#"{"id":"r","method":"ping","method":"logout","params":[]}"#,
    r#"{"id":"r","method":"ping","params":[],"params":[]}"#,
    r#"["r","ping",[]]"#,
  ] {
    assert_eq!(parse_request(text, user).unwrap_err().id(), None);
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
    assert_eq!(parse_request(&text, user).unwrap_err().id(), None);
  }
  for text in [
    r#"{"id":"some","method":"ping"}"#,
    r#"{"id":"some","method":42,"params":[]}"#,
  ] {
    assert_eq!(parse_request(text, user).unwrap_err().id(), Some("some"));
  }
  assert_eq!(
    parse_request(r#"{"id":"some","method":"#, user)
      .unwrap_err()
      .id(),
    None
  );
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
  assert_eq!(
    parse("sign_event", &json!([draft.to_string()]))
      .unwrap_err()
      .id(),
    Some("request-1")
  );
}

#[test]
fn signing_draft_size_limit_preserves_request_id() {
  let mut draft: Value = serde_json::from_str(DRAFT).unwrap();
  draft["content"] = json!("");
  let overhead = draft.to_string().len();
  draft["content"] = json!("x".repeat(MAX_EVENT_DRAFT_BYTES - overhead));
  assert!(parse("sign_event", &json!([draft.to_string()])).is_ok());
  draft["content"] = json!("x".repeat(MAX_EVENT_DRAFT_BYTES - overhead + 1));
  let rejection = parse("sign_event", &json!([draft.to_string()])).unwrap_err();
  assert_eq!(rejection.id(), Some("request-1"));
  assert!(rejection.to_string().contains("length limit"));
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

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn nip44_v2_envelope_is_not_nip04_content() {
  let key =
    crate::nip44::ConversationKey::from_bytes_for_tests(crate::share::KeyPurpose::Signer, [1; 32]);
  let ciphertext = crate::nip44::encrypt_nip46(
    &key,
    r#"{"id":"xyz","method":"ping","params":[]}"#,
    &mut rand_core::OsRng,
  )
  .unwrap();
  assert!(!is_nip04_content(&ciphertext));
}
