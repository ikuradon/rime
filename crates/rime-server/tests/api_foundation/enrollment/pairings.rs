use super::*;
use futures_util::StreamExt as _;
use rime_api::{PairingEntry, PairingKind as Kind, PairingMessage, PairingMessages, PairingRole};
use rime_core::sas::{SasAttempt, SasKind, SasMessage, SasPairing};
use rime_server::relay::{ForwardedHeader, RelayConfig};

struct Relay {
  sid: [u8; 16],
  create: String,
  messages: String,
}

impl Relay {
  fn new() -> Self {
    let sid = random();
    let create = format!("/v1/pairings/{}", Hex::from_bytes(&sid).as_str());
    let messages = format!("{create}/messages");
    Self {
      sid,
      create,
      messages,
    }
  }

  async fn put(&self, app: &Router, d2: &DeviceKey, value: &PairingMessage) -> StatusCode {
    signed(app, d2, "PUT", &self.create, json(value)).await.0
  }

  async fn append(&self, app: &Router, key: &DeviceKey, value: &PairingMessage) -> StatusCode {
    signed(app, key, "POST", &self.messages, json(value))
      .await
      .0
  }

  async fn read(&self, app: &Router, key: &DeviceKey) -> PairingMessages {
    ok(&signed(app, key, "GET", &self.messages, vec![]).await)
  }
}

fn message(kind: Kind, bytes: &[u8]) -> PairingMessage {
  PairingMessage {
    kind,
    value: URL_SAFE_NO_PAD.encode(bytes),
  }
}

fn commit2() -> PairingMessage {
  message(Kind::Commit2, &[2; 32])
}

fn local_rows(files: &Files) -> i64 {
  let db = Connection::open(files.data().join("local.db")).unwrap();
  row_count(&db, "SELECT count(*) FROM pairings")
}

#[tokio::test]
async fn unregistered_d2_relay_grants_no_account_or_enrollment_rights() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  let first = commit2();
  assert_eq!(r.put(&app, &d2, &first).await, StatusCode::NO_CONTENT);
  assert_eq!(r.put(&app, &d2, &first).await, StatusCode::NO_CONTENT);
  assert_eq!(
    r.put(&app, &d2, &message(Kind::Commit2, &[9; 32])).await,
    StatusCode::CONFLICT
  );
  assert_eq!(r.read(&app, &d2).await.messages[0].message, first);
  for (method, path, body) in [
    (
      "POST",
      START,
      start_body(EnrollmentSpec::Dkg {
        purpose: KeyPurpose::User,
      }),
    ),
    ("GET", "/v1/devices/self/enrollments", vec![]),
    ("GET", "/v1/devices", vec![]),
  ] {
    failure(
      &signed(&app, &d2, method, path, body).await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
  }
  for table in ["accounts", "devices", "enrollments"] {
    assert_eq!(
      row_count(&sql(&files), &format!("SELECT count(*) FROM {table}")),
      0
    );
  }
  assert_eq!(local_rows(&files), 1);
}

#[tokio::test]
async fn only_active_d1_can_claim_and_the_first_claim_wins() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, other, d2, creator] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  activate_account(&app, &other).await;
  create(&app, &creator).await;
  let r = Relay::new();
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  assert_eq!(
    r.read(&app, &d1).await.messages,
    [PairingEntry {
      role: PairingRole::D2,
      message: commit2()
    }]
  );
  let first = message(Kind::Commit1, &[1; 32]);
  assert_eq!(
    r.append(&app, &creator, &first).await,
    StatusCode::NOT_FOUND
  );
  assert_eq!(r.append(&app, &d2, &first).await, StatusCode::FORBIDDEN);
  assert_eq!(
    r.append(&app, &d1, &message(Kind::Cancel, &[])).await,
    StatusCode::CONFLICT
  );
  let (one, two) = tokio::join!(r.append(&app, &d1, &first), r.append(&app, &other, &first));
  let (winner, loser) = if one == StatusCode::NO_CONTENT {
    assert_eq!(two, StatusCode::NOT_FOUND);
    (&d1, &other)
  } else {
    assert_eq!(one, StatusCode::NOT_FOUND);
    assert_eq!(two, StatusCode::NO_CONTENT);
    (&other, &d1)
  };
  failure(
    &signed(&app, loser, "GET", &r.messages, vec![]).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  assert_eq!(r.put(&app, loser, &commit2()).await, StatusCode::NOT_FOUND);
  assert_eq!(r.read(&app, winner).await.messages.len(), 2);
  for path in ["/v1/pairings", &r.create] {
    failure(
      &signed(&app, winner, "GET", path, vec![]).await,
      StatusCode::NOT_FOUND,
      ErrorCode::NotFound,
    );
  }
}

#[tokio::test]
async fn a_revoked_d1_cannot_read_write_or_be_replaced() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, other, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  activate_account(&app, &other).await;
  let r = Relay::new();
  let c1 = message(Kind::Commit1, &[1; 32]);
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  assert_eq!(r.append(&app, &d1, &c1).await, StatusCode::NO_CONTENT);
  let _: RevokeDeviceResponse =
    ok(&signed(&app, &d1, "POST", &revoke_path(&d1), b"{}".to_vec()).await);
  for source in [&d1, &other] {
    assert_eq!(
      signed(&app, source, "GET", &r.messages, vec![]).await.0,
      StatusCode::NOT_FOUND
    );
    assert_eq!(r.append(&app, source, &c1).await, StatusCode::NOT_FOUND);
  }
  assert_eq!(r.read(&app, &d2).await.messages[1].message, c1);
}

fn to_wire(m: &SasMessage, kind: Kind) -> PairingMessage {
  message(kind, m.value())
}

fn from_wire(sid: [u8; 16], entry: &PairingEntry) -> SasMessage {
  let kind = match entry.message.kind {
    Kind::Commit1 => SasKind::Commit1,
    Kind::Commit2 => SasKind::Commit2,
    Kind::Open1 => SasKind::Open1,
    Kind::Open2 => SasKind::Open2,
    Kind::Confirm1 => SasKind::Confirm1,
    Kind::Confirm2 => SasKind::Confirm2,
    Kind::Cancel => SasKind::Cancel,
  };
  let value = URL_SAFE_NO_PAD.decode(&entry.message.value).unwrap();
  SasMessage::from_parts(sid, kind, &value).unwrap()
}

async fn comparison(
  app: &Router,
  r: &Relay,
  d1: &DeviceKey,
  d2: &DeviceKey,
) -> (SasAttempt, SasAttempt) {
  let (mut recipient, c2) =
    SasAttempt::start_recipient(d2.public_key(), ORIGIN, r.sid, &mut OsRng).unwrap();
  assert_eq!(
    r.put(app, d2, &to_wire(&c2, Kind::Commit2)).await,
    StatusCode::NO_CONTENT
  );
  let c2 = from_wire(r.sid, &r.read(app, d1).await.messages[0]);
  let (mut source, c1) =
    SasAttempt::accept_source(d1.public_key(), ORIGIN, r.sid, [42; 32], c2, &mut OsRng).unwrap();
  assert_eq!(
    r.append(app, d1, &to_wire(&c1, Kind::Commit1)).await,
    StatusCode::NO_CONTENT
  );
  let p2 = recipient
    .receive(from_wire(r.sid, &r.read(app, d2).await.messages[1]))
    .unwrap()
    .unwrap();
  let mut substituted = p2.value().to_vec();
  substituted[10..42].copy_from_slice(&d1.public_key().to_bytes());
  assert_eq!(
    r.append(app, d2, &message(Kind::Open2, &substituted)).await,
    StatusCode::FORBIDDEN
  );
  let mut malformed = p2.value().to_vec();
  malformed[45] = 0;
  assert_eq!(
    r.append(app, d2, &message(Kind::Open2, &malformed)).await,
    StatusCode::BAD_REQUEST
  );
  assert_eq!(
    r.append(app, d2, &message(Kind::Confirm2, &[0; 32])).await,
    StatusCode::CONFLICT
  );
  assert_eq!(
    r.append(app, d2, &to_wire(&p2, Kind::Open2)).await,
    StatusCode::NO_CONTENT
  );
  let p1 = source
    .receive(from_wire(r.sid, &r.read(app, d1).await.messages[2]))
    .unwrap()
    .unwrap();
  let mut substituted = p1.value().to_vec();
  substituted[10..42].copy_from_slice(&d2.public_key().to_bytes());
  assert_eq!(
    r.append(app, d1, &message(Kind::Open1, &substituted)).await,
    StatusCode::FORBIDDEN
  );
  assert_eq!(
    r.append(app, d1, &to_wire(&p1, Kind::Open1)).await,
    StatusCode::NO_CONTENT
  );
  recipient
    .receive(from_wire(r.sid, &r.read(app, d2).await.messages[3]))
    .unwrap();
  assert_eq!(
    source.emoji_indices().unwrap(),
    recipient.emoji_indices().unwrap()
  );
  (source, recipient)
}

#[tokio::test]
async fn ordered_role_bound_relay_supports_retry_after_lost_confirmation() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  let r = Relay::new();
  let (mut source, mut recipient) = comparison(&app, &r, &d1, &d2).await;
  // Confirmation order is whichever user presses first; reading twice does
  // not remove a message or advance the receiving core state a second time.
  let m2 = to_wire(&recipient.confirm_local().unwrap(), Kind::Confirm2);
  let m1 = to_wire(&source.confirm_local().unwrap(), Kind::Confirm1);
  assert_eq!(r.append(&app, &d1, &m2).await, StatusCode::FORBIDDEN);
  assert_eq!(r.append(&app, &d2, &m2).await, StatusCode::NO_CONTENT);
  assert_eq!(r.append(&app, &d1, &m1).await, StatusCode::NO_CONTENT);

  let listing = r.read(&app, &d1).await;
  assert_eq!(listing, r.read(&app, &d2).await);
  assert_eq!(
    listing
      .messages
      .iter()
      .map(|entry| entry.message.kind)
      .collect::<Vec<_>>(),
    [
      Kind::Commit2,
      Kind::Commit1,
      Kind::Open2,
      Kind::Open1,
      Kind::Confirm2,
      Kind::Confirm1
    ]
  );
  for entry in &listing.messages[1..] {
    let signer = if entry.role == PairingRole::D1 {
      &d1
    } else {
      &d2
    };
    assert_eq!(
      r.append(&app, signer, &entry.message).await,
      StatusCode::NO_CONTENT
    );
    let mut bytes = URL_SAFE_NO_PAD.decode(&entry.message.value).unwrap();
    let offset = if entry.message.kind == Kind::Open1 {
      113
    } else {
      bytes.len() - 1
    };
    bytes[offset] ^= 1;
    assert_eq!(
      r.append(&app, signer, &message(entry.message.kind, &bytes))
        .await,
      StatusCode::CONFLICT
    );
  }
  assert_eq!(r.read(&app, &d2).await, listing);
  let c2 = &listing.messages[4];
  assert!(source.receive(from_wire(r.sid, c2)).unwrap().is_none());
  assert!(source.receive(from_wire(r.sid, c2)).unwrap().is_none());
  assert!(matches!(source.finish().unwrap(), SasPairing::Source(_)));
  recipient
    .receive(from_wire(r.sid, &listing.messages[5]))
    .unwrap();
  assert!(matches!(
    recipient.finish().unwrap(),
    SasPairing::Recipient(_)
  ));
}

#[tokio::test]
async fn a_relay_receipt_cannot_replace_peer_confirmation() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  let r = Relay::new();
  let (mut source, mut recipient) = comparison(&app, &r, &d1, &d2).await;
  let m1 = source.confirm_local().unwrap();
  assert_eq!(
    r.append(&app, &d1, &to_wire(&m1, Kind::Confirm1)).await,
    StatusCode::NO_CONTENT
  );
  assert!(source.finish().is_err());
  recipient
    .receive(from_wire(r.sid, &r.read(&app, &d2).await.messages[4]))
    .unwrap();
  assert!(recipient.finish().is_err());
}

#[tokio::test]
async fn relayed_bytes_cannot_substitute_for_a_valid_directional_mac() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  let r = Relay::new();
  let (mut source, mut recipient) = comparison(&app, &r, &d1, &d2).await;
  let m1 = source.confirm_local().unwrap();
  recipient.confirm_local().unwrap();
  // Renaming D1's MAC and signing the request with D2 authenticates the
  // transport, but D1 still requires the MAC of the D2 transcript direction.
  assert_eq!(
    r.append(&app, &d2, &message(Kind::Confirm2, m1.value()))
      .await,
    StatusCode::NO_CONTENT
  );
  let reflected = from_wire(r.sid, &r.read(&app, &d1).await.messages[4]);
  assert!(source.receive(reflected).is_err());
  assert!(source.finish().is_err());
}

#[tokio::test]
async fn cancel_is_once_per_role_and_never_reopens_an_attempt() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  let r = Relay::new();
  let cancel = message(Kind::Cancel, &[]);
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  assert_eq!(r.append(&app, &d2, &cancel).await, StatusCode::NO_CONTENT);
  assert_eq!(r.read(&app, &d1).await.messages.len(), 1);
  assert_eq!(
    r.append(&app, &d1, &message(Kind::Commit1, &[0; 32])).await,
    StatusCode::CONFLICT
  );

  let r = Relay::new();
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  assert_eq!(
    r.append(&app, &d1, &message(Kind::Commit1, &[0; 32])).await,
    StatusCode::NO_CONTENT
  );
  for signer in [&d1, &d2, &d1, &d2] {
    assert_eq!(
      r.append(&app, signer, &cancel).await,
      StatusCode::NO_CONTENT
    );
  }
  let messages = r.read(&app, &d2).await.messages;
  assert_eq!(messages.len(), 4);
  assert_eq!(
    messages[2],
    PairingEntry {
      role: PairingRole::D1,
      message: cancel.clone()
    }
  );
  assert_eq!(
    messages[3],
    PairingEntry {
      role: PairingRole::D2,
      message: cancel
    }
  );
}

#[tokio::test]
async fn request_shape_body_limit_and_signature_bindings_are_enforced() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  for body in [
    br#"{"kind":"unknown","value":""}"#.to_vec(),
    br#"{"kind":"commit2","value":"AA"}"#.to_vec(),
    br#"{"kind":"commit2","value":"AA=="}"#.to_vec(),
    br#"{"kind":"commit2","value":"AB"}"#.to_vec(),
    br#"{"kind":"commit2","value":"","emoji":"fox"}"#.to_vec(),
    br#"{"kind":"cancel","value":"AA"}"#.to_vec(),
    json(&message(Kind::Commit1, &[0; 32])),
  ] {
    failure(
      &signed(&app, &d2, "PUT", &r.create, body).await,
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    );
  }
  let mut body = json(&commit2());
  body.resize(1025, b' ');
  failure(
    &signed(&app, &d2, "PUT", &r.create, body.clone()).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(local_rows(&files), 0);
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  body.truncate(1024);
  let request_auth = sign(&d2, "PUT", &r.create, &body, NOW);
  let header = request_auth.to_header();
  let other = Relay::new();
  for (method, path, payload) in [
    ("PUT", other.create.as_str(), body.clone()),
    ("POST", r.messages.as_str(), body.clone()),
    ("PUT", r.create.as_str(), json(&commit2())),
  ] {
    failure(
      &send(&app, request(method, path, Some(&header), payload, 1)).await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
  }
  let elsewhere = files.app(store, "https://other.example", Registration::Open);
  failure(
    &send(
      &elsewhere,
      request("PUT", &r.create, Some(&header), body.clone(), 1),
    )
    .await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  assert_eq!(
    send(
      &app,
      request("PUT", &r.create, Some(&header), body.clone(), 1)
    )
    .await
    .0,
    StatusCode::NO_CONTENT,
  );
  failure(
    &send(&app, request("PUT", &r.create, Some(&header), body, 1)).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  let short = "/v1/pairings/abc/messages";
  assert_eq!(
    signed(&app, &d2, "GET", short, vec![]).await.0,
    StatusCode::BAD_REQUEST
  );
  let uppercase = "/v1/pairings/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/messages";
  assert_eq!(
    send(&app, request("GET", uppercase, None, vec![], 1))
      .await
      .0,
    StatusCode::BAD_REQUEST
  );
  assert_eq!(
    r.append(&app, &d2, &commit2()).await,
    StatusCode::BAD_REQUEST
  );
}

fn streamed_request(
  method: &str,
  path: &str,
  header: Option<&str>,
  chunks: Vec<(u64, Vec<u8>)>,
) -> Request<Body> {
  let mut req = request(method, path, header, vec![], 1);
  let stream = futures_util::stream::iter(chunks).then(|(ms, bytes)| async move {
    tokio::time::sleep(Duration::from_millis(ms)).await;
    Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(bytes))
  });
  *req.body_mut() = Body::from_stream(stream);
  req
}

async fn slow_pairing_write(
  app: &Router,
  key: &DeviceKey,
  method: &str,
  path: &str,
  body: Vec<u8>,
) {
  let header = sign(key, method, path, &body, NOW).to_header();
  // Both chunks arrive within 10 s of the previous read, but the total is 11 s.
  let chunks = vec![(6000, body[..1].to_vec()), (5000, body[1..].to_vec())];
  let started = tokio::time::Instant::now();
  let (status, headers, body) =
    send_with_headers(app, streamed_request(method, path, Some(&header), chunks)).await;
  failure(
    &(status, body),
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(
    headers[axum::http::header::CONTENT_TYPE],
    "application/json"
  );
  assert_eq!(headers[axum::http::header::CACHE_CONTROL], "no-store");
  assert_eq!(started.elapsed(), Duration::from_secs(10));
}

#[tokio::test(start_paused = true)]
async fn pairing_body_deadline_refuses_slow_put_before_authentication_and_counts_it() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  slow_pairing_write(&app, &d2, "PUT", &r.create, json(&commit2())).await;
  assert_eq!(files.replay_count(), 0);
  assert_eq!(local_rows(&files), 0);
  for _ in 0..9 {
    assert_eq!(
      send(&app, request("PUT", &r.create, None, vec![], 1))
        .await
        .0,
      StatusCode::UNAUTHORIZED
    );
  }
  failure(
    &send(&app, request("PUT", &r.create, None, vec![], 1)).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
}

#[tokio::test(start_paused = true)]
async fn pairing_body_deadline_refuses_slow_post_before_authentication_or_append() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let [d1, d2] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  activate_account(&app, &d1).await;
  let r = Relay::new();
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  let before = r.read(&app, &d2).await;
  let replays = files.replay_count();
  let first = message(Kind::Commit1, &[1; 32]);
  slow_pairing_write(&app, &d1, "POST", &r.messages, json(&first)).await;
  assert_eq!(files.replay_count(), replays);
  assert_eq!(local_rows(&files), 1);
  assert_eq!(r.read(&app, &d1).await.messages, before.messages);
  // The first successful append claims D1, so a different active key must still be able to claim it.
  let other = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &other).await;
  assert_eq!(r.append(&app, &other, &first).await, StatusCode::NO_CONTENT);
}

#[tokio::test(start_paused = true)]
async fn pairing_body_deadline_accepts_in_time_at_size_limit_and_is_local_to_pairings() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  let mut body = json(&commit2());
  body.resize(1025, b' ');
  let header = sign(&d2, "PUT", &r.create, &body, NOW).to_header();
  failure(
    &send(
      &app,
      streamed_request("PUT", &r.create, Some(&header), vec![(1, body.clone())]),
    )
    .await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(local_rows(&files), 0);

  body.truncate(1024);
  let header = sign(&d2, "PUT", &r.create, &body, NOW).to_header();
  let chunks = vec![(6000, body[..1].to_vec()), (3990, body[1..].to_vec())];
  assert_eq!(
    send(
      &app,
      streamed_request("PUT", &r.create, Some(&header), chunks)
    )
    .await
    .0,
    StatusCode::NO_CONTENT,
  );
  assert_eq!(r.read(&app, &d2).await.messages.len(), 1);
  assert_eq!(
    send(
      &app,
      streamed_request("GET", "/v1/server", None, vec![(11_000, vec![])])
    )
    .await
    .0,
    StatusCode::OK,
  );
}

#[tokio::test]
async fn expiry_is_exclusive_fixed_across_retries_and_idle_cleanup_deletes_rows() {
  let files = Files::new();
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  let deadline = NOW + 600;
  assert_eq!(r.read(&app, &d2).await.expires_at, deadline);
  drop(app);

  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  files.clock.set(deadline - 1);
  assert_eq!(
    signed_at(&app, &d2, "PUT", &r.create, json(&commit2()), deadline - 1)
      .await
      .0,
    StatusCode::NO_CONTENT
  );
  let sig = sign(&d2, "GET", &r.messages, &[], deadline - 1).to_header();
  let response = app
    .clone()
    .oneshot(request("GET", &r.messages, Some(&sig), vec![], 1))
    .await
    .unwrap();
  assert_eq!(response.status(), StatusCode::OK);
  assert_eq!(response.headers()["cache-control"], "no-store");
  let body = response.into_body().collect().await.unwrap().to_bytes();
  assert_eq!(
    serde_json::from_slice::<PairingMessages>(&body)
      .unwrap()
      .expires_at,
    deadline
  );

  files.clock.set(deadline);
  let clock = files.clock.clone();
  let cleanup = tokio::spawn(async move { store.maintain_enrollments(clock).await });
  tokio::time::timeout(Duration::from_secs(3), async {
    while local_rows(&files) != 0 {
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await
  .unwrap();
  cleanup.abort();
  for method in ["GET", "POST"] {
    let body = if method == "GET" {
      vec![]
    } else {
      json(&message(Kind::Cancel, &[]))
    };
    failure(
      &signed_at(&app, &d2, method, &r.messages, body, deadline).await,
      StatusCode::NOT_FOUND,
      ErrorCode::NotFound,
    );
  }
  failure(
    &signed_at(&app, &d2, "PUT", &r.create, json(&commit2()), NOW).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  assert_eq!(local_rows(&files), 0);
}

#[tokio::test(start_paused = true)]
async fn creation_and_message_rates_apply_before_signature_using_tcp_peer() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let r = Relay::new();
  for (method, path, per_ip, total) in [
    ("PUT", r.create.as_str(), 10, 120),
    ("GET", r.messages.as_str(), 180, 1800),
  ] {
    for _ in 0..per_ip {
      assert_eq!(
        send(&app, request(method, path, None, vec![], 1)).await.0,
        StatusCode::UNAUTHORIZED
      );
    }
    let mut spoofed = request(method, path, None, vec![], 1);
    spoofed
      .headers_mut()
      .insert("x-forwarded-for", "198.51.100.1".parse().unwrap());
    failure(
      &send(&app, spoofed).await,
      StatusCode::TOO_MANY_REQUESTS,
      ErrorCode::RateLimited,
    );
    for i in per_ip..total {
      let ip = u8::try_from(i / per_ip + 1).unwrap();
      assert_eq!(
        send(&app, request(method, path, None, vec![], ip)).await.0,
        StatusCode::UNAUTHORIZED
      );
    }
    failure(
      &send(&app, request(method, path, None, vec![], 250)).await,
      StatusCode::TOO_MANY_REQUESTS,
      ErrorCode::RateLimited,
    );
  }
  assert_eq!(files.replay_count(), 0);
  assert_eq!(local_rows(&files), 0);
  tokio::time::advance(Duration::from_secs(60)).await;
  let d2 = DeviceKey::generate(&mut OsRng);
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  assert_eq!(r.read(&app, &d2).await.messages.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn pairing_request_limits_share_an_ipv6_prefix() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let r = Relay::new();
  let from = |method, path, peer: &str| {
    let mut req = request(method, path, None, vec![], 1);
    req
      .extensions_mut()
      .insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
    req
  };

  for (method, path, per_ip) in [
    ("PUT", r.create.as_str(), 10),
    ("GET", r.messages.as_str(), 180),
  ] {
    for _ in 0..per_ip {
      assert_eq!(
        send(&app, from(method, path, "[2001:db8:1:2::1]:80"))
          .await
          .0,
        StatusCode::UNAUTHORIZED
      );
    }
    let followup = if method == "GET" { "POST" } else { method };
    failure(
      &send(&app, from(followup, path, "[2001:db8:1:2::2]:81")).await,
      StatusCode::TOO_MANY_REQUESTS,
      ErrorCode::RateLimited,
    );
    assert_eq!(
      send(&app, from(followup, path, "[2001:db8:1:3::1]:80"))
        .await
        .0,
      StatusCode::UNAUTHORIZED
    );
  }
}

#[tokio::test(start_paused = true)]
async fn pairing_request_limits_only_use_forwarded_addresses_from_trusted_proxies() {
  let files = Files::new();
  let app = files
    .api(files.store(), ORIGIN, Registration::Open)
    .with_pairing_proxy_config(&RelayConfig {
      trusted_proxies: vec!["192.0.2.1/32".parse().unwrap()],
      ..RelayConfig::default()
    })
    .attach(router());
  let r = Relay::new();
  let from = |peer, forwarded: &str| {
    let mut req = request("PUT", &r.create, None, vec![], peer);
    req
      .headers_mut()
      .insert("x-forwarded-for", forwarded.parse().unwrap());
    req
  };
  for _ in 0..10 {
    assert_eq!(
      send(&app, from(1, "198.51.100.1")).await.0,
      StatusCode::UNAUTHORIZED
    );
    assert_eq!(
      send(&app, from(2, "198.51.100.1")).await.0,
      StatusCode::UNAUTHORIZED
    );
  }
  for (peer, forwarded) in [(1, "198.51.100.2, 198.51.100.1"), (2, "198.51.100.2")] {
    failure(
      &send(&app, from(peer, forwarded)).await,
      StatusCode::TOO_MANY_REQUESTS,
      ErrorCode::RateLimited,
    );
  }
  assert_eq!(
    send(&app, from(1, "198.51.100.2")).await.0,
    StatusCode::UNAUTHORIZED
  );
}

#[tokio::test]
async fn pairing_live_limit_uses_forwarded_ipv6_prefix_and_counts_existing_rows() {
  let files = Files::new();
  let relay = RelayConfig {
    trusted_proxies: vec!["192.0.2.1/32".parse().unwrap()],
    forwarded_header: ForwardedHeader::Forwarded,
    ipv6_prefix_length: 128,
    ..RelayConfig::default()
  };
  let app = || {
    files
      .api(files.store(), ORIGIN, Registration::Open)
      .with_pairing_proxy_config(&relay)
      .attach(router())
  };
  let put = |forwarded: &str| {
    let r = Relay::new();
    let key = DeviceKey::generate(&mut OsRng);
    let body = json(&commit2());
    let header = sign(&key, "PUT", &r.create, &body, NOW).to_header();
    let mut req = request("PUT", &r.create, Some(&header), body, 1);
    req
      .headers_mut()
      .insert("forwarded", forwarded.parse().unwrap());
    req
  };
  let first = app();
  for _ in 0..8 {
    assert_eq!(
      send(&first, put(r#"for="[2001:db8:1:2::1]""#)).await.0,
      StatusCode::NO_CONTENT
    );
  }
  drop(first);
  let db = Connection::open(files.data().join("local.db")).unwrap();
  assert_eq!(
    row_count(
      &db,
      "SELECT count(*) FROM pairings WHERE peer = '2001:db8:1:2::'"
    ),
    8
  );
  // Simulate rows saved before grouping was applied.
  db.execute("UPDATE pairings SET peer = '2001:db8:1:2::1'", [])
    .unwrap();
  drop(db);

  let reopened = app();
  failure(
    &send(&reopened, put(r#"for="[2001:db8:1:2::2]""#)).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  assert_eq!(
    send(&reopened, put(r#"for="[2001:db8:1:3::1]""#)).await.0,
    StatusCode::NO_CONTENT
  );
}

#[tokio::test]
async fn late_put_cannot_recreate_an_expired_mailbox_during_the_full_skew_window() {
  use rime_api::auth::MAX_SKEW_SECS;
  use sha2::{Digest as _, Sha256};

  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  let r = Relay::new();
  assert_eq!(r.put(&app, &d2, &commit2()).await, StatusCode::NO_CONTENT);
  let deadline = r.read(&app, &d2).await.expires_at;
  let body = json(&commit2());
  // A retry leaving just before expiry can bear a signature timestamp one
  // window ahead of server time, then arrive another window after that.
  let last_live = deadline - 1;
  files.clock.set(last_live);
  let retries = std::array::from_fn::<_, 2, _>(|_| {
    sign(&d2, "PUT", &r.create, &body, last_live + MAX_SKEW_SECS).to_header()
  });
  for (header, arrives_at) in retries
    .iter()
    .zip([deadline + 1, last_live + 2 * MAX_SKEW_SECS])
  {
    files.clock.set(arrives_at);
    failure(
      &send(
        &app,
        request("PUT", &r.create, Some(header), body.clone(), 1),
      )
      .await,
      StatusCode::NOT_FOUND,
      ErrorCode::NotFound,
    );
  }
  assert_eq!(local_rows(&files), 0);
  let db = Connection::open(files.data().join("local.db")).unwrap();
  let (sid_hash, delete_at): (Vec<u8>, u64) = db
    .query_row(
      "SELECT sid_hash, delete_at FROM pairing_sid_tombstones",
      [],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .unwrap();
  assert_eq!(sid_hash, Sha256::digest(r.sid).to_vec());
  assert_eq!(delete_at, deadline + 2 * MAX_SKEW_SECS);
  files.clock.set(delete_at);
  assert_eq!(
    signed_at(&app, &d2, "PUT", &r.create, body, delete_at)
      .await
      .0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(local_rows(&files), 1);
  assert_eq!(
    row_count(&db, "SELECT count(*) FROM pairing_sid_tombstones"),
    0
  );
}

#[tokio::test]
async fn live_mailboxes_are_capped_per_key_peer_and_globally() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let d2 = DeviceKey::generate(&mut OsRng);
  for _ in 0..2 {
    assert_eq!(
      Relay::new().put(&app, &d2, &commit2()).await,
      StatusCode::NO_CONTENT
    );
  }
  assert_eq!(
    Relay::new().put(&app, &d2, &commit2()).await,
    StatusCode::TOO_MANY_REQUESTS
  );

  for i in 2..256 {
    // Fresh routers isolate the durable occupancy cap from request limits.
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    let d2 = DeviceKey::generate(&mut OsRng);
    let r = Relay::new();
    let body = json(&commit2());
    let header = sign(&d2, "PUT", &r.create, &body, NOW).to_header();
    let ip = u8::try_from(i / 8 + 1).unwrap();
    if i == 8 {
      assert_eq!(
        r.put(&app, &d2, &commit2()).await,
        StatusCode::TOO_MANY_REQUESTS
      );
    }
    assert_eq!(
      send(&app, request("PUT", &r.create, Some(&header), body, ip))
        .await
        .0,
      StatusCode::NO_CONTENT
    );
  }
  // A fresh router gets fresh request-rate credit but shares durable capacity.
  let app = files.app(store, ORIGIN, Registration::Open);
  let r = Relay::new();
  let body = json(&commit2());
  let d2 = DeviceKey::generate(&mut OsRng);
  let header = sign(&d2, "PUT", &r.create, &body, NOW).to_header();
  assert_eq!(
    send(
      &app,
      request("PUT", &r.create, Some(&header), body.clone(), 250)
    )
    .await
    .0,
    StatusCode::TOO_MANY_REQUESTS
  );
  assert_eq!(local_rows(&files), 256);
  let expires_at = NOW + 600;
  files.clock.set(expires_at);
  let late = sign(&d2, "PUT", &r.create, &body, expires_at).to_header();
  assert_eq!(
    send(&app, request("PUT", &r.create, Some(&late), body, 250))
      .await
      .0,
    StatusCode::TOO_MANY_REQUESTS
  );
  assert_eq!(local_rows(&files), 0);
  let db = Connection::open(files.data().join("local.db")).unwrap();
  assert_eq!(
    row_count(&db, "SELECT count(*) FROM pairing_sid_tombstones"),
    256
  );
}

// Simulates an authenticated request held in the queue without sleeps or races.
struct WriterClock {
  calls: AtomicU64,
  writer_now: u64,
}

impl Clock for WriterClock {
  fn now(&self) -> u64 {
    if self.calls.fetch_add(1, Ordering::Relaxed) == 0 {
      NOW
    } else {
      self.writer_now
    }
  }
}

#[tokio::test]
async fn enrollment_writer_rechecks_signed_time_and_uses_same_now_for_expiry() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &d1).await;
  let body = start_body(reshare_spec(&d2, &a, KeyPurpose::User, &known(&a)));
  let rows = row_count(&sql(&files), "SELECT count(*) FROM enrollments");
  let delayed = |writer_now| {
    Api::new(
      store.clone(),
      Arc::new(WriterClock {
        calls: AtomicU64::new(0),
        writer_now,
      }),
      ORIGIN.into(),
      Registration::Open,
      vapid(),
      RELAY.into(),
    )
    .unwrap()
    .attach(router())
  };

  let stale = delayed(NOW + 61);
  let replays = files.replay_count();
  failure(
    &signed(&stale, &d1, "POST", START, body.clone()).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  assert_eq!(
    files.replay_count(),
    replays + 1,
    "HTTP authentication succeeded before the writer refused"
  );
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM enrollments"),
    rows
  );
  let accepted = delayed(NOW + 60);
  let ticket: EnrollmentTicket = ok(&signed(&accepted, &d1, "POST", START, body.clone()).await);
  assert_eq!(ticket.expires_at, NOW + 60 + 900);
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM enrollments"),
    rows + 1
  );
  // A fresh signature for the very same body gets the original deadline.
  files.clock.set(NOW + 61);
  let retry: EnrollmentTicket = ok(&signed_at(&app, &d1, "POST", START, body, NOW + 61).await);
  assert_eq!(retry, ticket);
}
