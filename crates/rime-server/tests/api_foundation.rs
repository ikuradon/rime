#![allow(clippy::unwrap_used)]

#[path = "api_foundation/enrollment.rs"]
mod enrollment;

use std::{
  fs::{self, OpenOptions},
  io::{Read as _, Write},
  net::{SocketAddr, TcpListener, TcpStream},
  os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
  path::PathBuf,
  process::{Child, Command, Stdio},
  sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
  },
  time::{Duration, Instant},
};

use axum::{
  Router,
  body::Body,
  extract::ConnectInfo,
  http::{Request, StatusCode},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use http_body_util::BodyExt as _;
use rime_api::{
  ApiError, CreateAccountRequest, CreateAccountResponse, ErrorCode, Hex, Hex32, Registration,
  ServerInfo,
  auth::{RequestAuth, RequestToSign},
};
use rime_core::{OsRng, RngCore as _, device::DeviceKey};
use rime_server::{
  api::Api,
  push::PushDestinations,
  router,
  store::{Clock, Store, Tombstone},
};
use rusqlite::Connection;
use serde::Deserialize;
use tower::ServiceExt as _;

const NOW: u64 = 1_790_000_000;
const ORIGIN: &str = "https://rime.example";
const RELAY: &str = "wss://rime.example/relay";
const ACCOUNT_PATH: &str = "/v1/accounts";
const KEY_BYTES: &[u8; 32] = b"synthetic master key marker here";

#[derive(Default)]
struct TestClock(AtomicU64);

impl TestClock {
  fn set(&self, now: u64) {
    self.0.store(now, Ordering::Relaxed);
  }
}

impl Clock for TestClock {
  fn now(&self) -> u64 {
    self.0.load(Ordering::Relaxed)
  }
}

struct Files {
  root: PathBuf,
  clock: Arc<TestClock>,
}

impl Files {
  fn new() -> Self {
    let suffix = Hex32::from_bytes(&random());
    let root = std::env::temp_dir().join(format!("rime-http-{}", suffix.as_str()));
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let files = Self {
      root,
      clock: Arc::default(),
    };
    OpenOptions::new()
      .write(true)
      .mode(0o600)
      .create_new(true)
      .open(files.key())
      .unwrap()
      .write_all(KEY_BYTES)
      .unwrap();
    OpenOptions::new()
      .write(true)
      .mode(0o600)
      .create_new(true)
      .open(files.vapid_key())
      .unwrap()
      .write_all(&[1; 32])
      .unwrap();
    let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".to_owned()])
      .unwrap()
      .cert;
    fs::write(files.push_ca(), cert.der()).unwrap();
    files.clock.set(NOW);
    files
  }

  fn key(&self) -> PathBuf {
    self.root.join("master.key")
  }
  fn vapid_key(&self) -> PathBuf {
    self.root.join("vapid.key")
  }

  fn push_ca(&self) -> PathBuf {
    self.root.join("push-ca.der")
  }

  fn data(&self) -> PathBuf {
    self.root.join("data")
  }
  fn store(&self) -> Store {
    Store::open(&self.data(), &self.key()).unwrap()
  }

  /// Copies both databases of a stopped server into a data directory of their own.
  fn copy(&self) -> Self {
    let copy = Self::new();
    copy.clock.set(self.clock.now());
    fs::DirBuilder::new()
      .mode(0o700)
      .create(copy.data())
      .unwrap();
    for name in ["main.db", "local.db"] {
      assert!(!self.data().join(format!("{name}-wal")).exists());
      fs::copy(self.data().join(name), copy.data().join(name)).unwrap();
    }
    copy
  }

  fn api(&self, store: Store, origin: &str, mode: Registration) -> Api {
    Api::new(
      store,
      self.clock.clone(),
      origin.into(),
      mode,
      vapid(),
      RELAY.into(),
    )
    .unwrap()
    .with_push(
      PushDestinations::default()
        .with_dev_loopback_ca(&self.push_ca())
        .unwrap(),
      None,
    )
  }

  fn app(&self, store: Store, origin: &str, mode: Registration) -> Router {
    self.api(store, origin, mode).attach(router())
  }

  fn replay_count(&self) -> u64 {
    Connection::open(self.data().join("local.db"))
      .unwrap()
      .query_row("SELECT count(*) FROM auth_replays", [], |r| r.get(0))
      .unwrap()
  }

  fn cli(&self, registration: Option<&str>, address: SocketAddr) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_rime-server"));
    command
      .env("RIME_DATA_DIR", self.data())
      .env("RIME_MASTER_KEY_FILE", self.key())
      .env("RIME_ADDR", address.to_string())
      .env("RIME_PUBLIC_ORIGIN", ORIGIN)
      .env("RIME_VAPID_PUBLIC_KEY", vapid())
      .env("RIME_VAPID_PRIVATE_KEY_FILE", self.vapid_key())
      .env_remove("RIME_PUSH_ALLOW")
      .env_remove("RIME_PUSH_DEV_LOOPBACK_CA_FILE")
      .env("RIME_RELAY_URL", RELAY)
      .env_remove("RIME_RELAY_CONFIG")
      .env_remove("REGISTRATION");
    if let Some(registration) = registration {
      command.env("REGISTRATION", registration);
    }
    command
  }
}

impl Drop for Files {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.root);
  }
}

fn random<const N: usize>() -> [u8; N] {
  let mut value = [0; N];
  OsRng.fill_bytes(&mut value);
  value
}

fn vapid() -> String {
  use p256::elliptic_curve::sec1::ToEncodedPoint as _;
  let key = p256::SecretKey::from_slice(&[1; 32]).unwrap();
  URL_SAFE_NO_PAD.encode(key.public_key().to_encoded_point(false).as_bytes())
}

#[tokio::test]
async fn kit_cors_is_exact_and_only_on_v1() {
  use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE,
    ACCESS_CONTROL_REQUEST_HEADERS, ACCESS_CONTROL_REQUEST_METHOD, ORIGIN as ORIGIN_HEADER,
  };

  const KIT: &str = "https://kit.rime.example";
  let files = Files::new();
  let api = Api::new(
    files.store(),
    files.clock.clone(),
    ORIGIN.into(),
    Registration::Open,
    vapid(),
    RELAY.into(),
  )
  .unwrap();
  assert!(api.clone().with_kit_origin("*").is_err());
  let off = api.clone().attach(router());
  let on = api.with_kit_origin(KIT).unwrap().attach(router());
  for (app, origin, path, requested_headers, allowed) in [
    (
      &on,
      KIT,
      "/v1/accounts",
      "authorization, content-type, X-Rime-Protocol",
      true,
    ),
    (
      &on,
      "https://kit.rime.example.attacker.test",
      "/v1/accounts",
      "authorization",
      false,
    ),
    (&on, KIT, "/v1/accounts", "x-other", false),
    (&on, KIT, "/v1", "authorization", true),
    (&on, KIT, "/v1/", "authorization", true),
    (&on, KIT, "/v1x", "authorization", false),
    (&on, KIT, "/healthz", "authorization", false),
    (&off, KIT, "/v1/accounts", "authorization", false),
  ] {
    let request = Request::builder()
      .method("OPTIONS")
      .uri(path)
      .header(ORIGIN_HEADER, origin)
      .header(ACCESS_CONTROL_REQUEST_METHOD, "POST")
      .header(ACCESS_CONTROL_REQUEST_HEADERS, requested_headers)
      .body(Body::empty())
      .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    if allowed {
      assert_eq!(response.status(), StatusCode::NO_CONTENT);
      assert_eq!(response.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], KIT);
      assert_eq!(response.headers()[ACCESS_CONTROL_MAX_AGE], "600");
      assert_eq!(
        response.headers()[ACCESS_CONTROL_ALLOW_HEADERS],
        "authorization, content-type, x-rime-protocol"
      );
    } else {
      assert!(!response.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
      assert!(
        !response
          .headers()
          .contains_key(ACCESS_CONTROL_ALLOW_HEADERS)
      );
    }
  }
  rejects_outside_preflight(&on, KIT).await;
  for (app, origin, allowed) in [
    (&on, KIT, true),
    (&on, "https://other.test", false),
    (&off, KIT, false),
  ] {
    let request = Request::builder()
      .uri("/v1/devices")
      .header(ORIGIN_HEADER, origin)
      .body(Body::empty())
      .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
      response
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_some(),
      allowed
    );
  }
}

// The app and the kit page each on their own origin. What a browser page may read is decided by the preflight and by
// the permission on the response, so both are checked for every origin.
#[tokio::test]
async fn cors_allows_exactly_the_app_and_kit_origins() {
  use axum::http::header::{
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_REQUEST_METHOD,
    ORIGIN as ORIGIN_HEADER, VARY,
  };

  const APP: &str = "https://app.rime.example";
  const KIT: &str = "https://kit.rime.example";
  let files = Files::new();
  let api = files.api(files.store(), ORIGIN, Registration::Open);
  for wrong in [
    "",
    "*",
    "null",
    "https://*.rime.example",
    "https://app.rime.example/",
    "https://app.rime.example,https://other.example",
    "http://app.rime.example",
  ] {
    let refused = api.clone().with_app_origin(wrong);
    assert_eq!(
      refused.err().unwrap().to_string(),
      "invalid RIME_APP_ORIGIN"
    );
  }
  let both = api
    .clone()
    .with_kit_origin(KIT)
    .unwrap()
    .with_app_origin(APP)
    .unwrap()
    .attach(router());
  let kit_only = api.with_kit_origin(KIT).unwrap().attach(router());
  for (app, origin, allowed) in [
    (&both, APP, true),
    (&both, KIT, true),
    (&kit_only, KIT, true),
    (&kit_only, APP, false),
    (&both, "null", false),
    (&both, "*", false),
    (&both, "https://other.example", false),
    (&both, "https://rime.example", false),
    (&both, "https://evil.app.rime.example", false),
    (&both, "https://app.rime.example.attacker.test", false),
    (&both, "https://evilapp.rime.example", false),
    (&both, "https://app.rime.example:8443", false),
    (&both, "https://app.rime.example/", false),
    (&both, "https://APP.rime.example", false),
    (&both, "http://app.rime.example", false),
    (
      &both,
      "https://app.rime.example, https://kit.rime.example",
      false,
    ),
  ] {
    for (method, plain) in [("OPTIONS", StatusCode::FORBIDDEN), ("GET", StatusCode::OK)] {
      let response = app
        .clone()
        .oneshot(
          Request::builder()
            .method(method)
            .uri("/v1/server")
            .header(ORIGIN_HEADER, origin)
            .header(ACCESS_CONTROL_REQUEST_METHOD, "GET")
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
      let expected = if allowed && method == "OPTIONS" {
        StatusCode::NO_CONTENT
      } else {
        plain
      };
      assert_eq!(response.status(), expected, "{method} {origin}");
      let headers = response.headers();
      let named = headers.get(ACCESS_CONTROL_ALLOW_ORIGIN);
      assert_eq!(
        named.map(axum::http::HeaderValue::as_bytes),
        allowed.then_some(origin.as_bytes()),
        "{method} {origin}"
      );
      assert!(!headers.contains_key(ACCESS_CONTROL_ALLOW_CREDENTIALS));
      assert!(headers[VARY].to_str().unwrap().starts_with("Origin"));
    }
  }
}

async fn rejects_outside_preflight(app: &Router, origin: &str) {
  use axum::http::header::{
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD,
    ORIGIN as ORIGIN_HEADER,
  };

  for (method, duplicate_origin) in [("PATCH", false), ("POST", true)] {
    let mut request = Request::builder()
      .method("OPTIONS")
      .uri("/v1/server")
      .header(ORIGIN_HEADER, origin)
      .header(ACCESS_CONTROL_REQUEST_METHOD, method);
    if duplicate_origin {
      request = request.header(ORIGIN_HEADER, origin);
    }
    let response = app
      .clone()
      .oneshot(request.body(Body::empty()).unwrap())
      .await
      .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(!response.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
    assert!(!response.headers().contains_key(ACCESS_CONTROL_MAX_AGE));
  }
  let response = app
    .clone()
    .oneshot(
      Request::builder()
        .uri("/healthz")
        .header(ORIGIN_HEADER, origin)
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(response.status(), StatusCode::OK);
  assert!(!response.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));
}

fn account_body(key: &DeviceKey, invite_code: Option<String>) -> Vec<u8> {
  serde_json::to_vec(&CreateAccountRequest {
    op_id: Hex32::from_bytes(&random()),
    device_key: Hex32::from_bytes(&key.public_key().to_bytes()),
    device_name: "test browser".into(),
    invite_code,
  })
  .unwrap()
}

fn sign(key: &DeviceKey, method: &str, target: &str, body: &[u8], ts: u64) -> RequestAuth {
  key
    .sign_request(
      &RequestToSign {
        origin: ORIGIN,
        method,
        target,
        body,
        ts,
        key: &Hex32::from_bytes(&key.public_key().to_bytes()),
        nonce: &Hex::<16>::from_bytes(&random()),
      },
      &mut OsRng,
    )
    .unwrap()
}

fn request(
  method: &str,
  target: &str,
  header: Option<&str>,
  body: Vec<u8>,
  ip: u8,
) -> Request<Body> {
  let mut request = Request::builder()
    .method(method)
    .uri(target)
    .header("host", "untrusted.example")
    .header("x-forwarded-for", "198.51.100.245")
    .extension(ConnectInfo(SocketAddr::from(([192, 0, 2, ip], 80))));
  if let Some(header) = header {
    request = request.header("authorization", header);
  }
  request.body(Body::from(body)).unwrap()
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>) {
  let (status, _, body) = send_with_headers(app, request).await;
  (status, body)
}

async fn send_with_headers(
  app: &Router,
  request: Request<Body>,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
  let (parts, body) = app.clone().oneshot(request).await.unwrap().into_parts();
  let body = body.collect().await.unwrap().to_bytes().to_vec();
  (parts.status, parts.headers, body)
}

fn failure(response: &(StatusCode, Vec<u8>), status: StatusCode, code: ErrorCode) {
  assert_eq!(response.0, status);
  let error: ApiError = serde_json::from_slice(&response.1).unwrap();
  assert_eq!(error.error.code, code);
}

fn created(response: &(StatusCode, Vec<u8>)) -> CreateAccountResponse {
  assert_eq!(response.0, StatusCode::OK);
  serde_json::from_slice(&response.1).unwrap()
}

async fn post(
  app: &Router,
  key: &DeviceKey,
  body: &[u8],
  now: u64,
  ip: u8,
) -> (StatusCode, Vec<u8>) {
  let header = sign(key, "POST", ACCOUNT_PATH, body, now).to_header();
  send(
    app,
    request("POST", ACCOUNT_PATH, Some(&header), body.to_vec(), ip),
  )
  .await
}

const VECTORS: &str = include_str!("../../../packages/api-types/vectors/request-auth.json");

#[derive(Deserialize)]
struct Fixture {
  valid: Vec<Valid>,
  invalid_header: Vec<BadHeader>,
  invalid_request: Vec<BadRequest>,
}

#[derive(Deserialize)]
struct Valid {
  body: String,
  header: String,
  method: String,
  origin: String,
  target: String,
  ts: u64,
}

#[derive(Deserialize)]
struct BadHeader {
  header: String,
}

#[derive(Deserialize)]
struct BadRequest {
  body: String,
  error: String,
  method: String,
  origin: String,
  target: String,
}

#[tokio::test]
async fn shared_request_auth_vectors_through_http() {
  let fixture: Fixture = serde_json::from_str(VECTORS).unwrap();
  for vector in &fixture.valid {
    let files = Files::new();
    files.clock.set(vector.ts);
    let app = files.app(files.store(), &vector.origin, Registration::Open);
    let response = send(
      &app,
      request(
        &vector.method,
        &vector.target,
        Some(&vector.header),
        vector.body.as_bytes().to_vec(),
        1,
      ),
    )
    .await;
    if vector.target == ACCOUNT_PATH {
      created(&response);
    } else {
      failure(&response, StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
    // All four signatures pass, even when the unknown device fails authorization.
    assert_eq!(files.replay_count(), 1);
  }

  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  for vector in &fixture.invalid_header {
    failure(
      &send(
        &app,
        request("GET", "/v1/devices", Some(&vector.header), Vec::new(), 1),
      )
      .await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
  }
  for vector in fixture.invalid_request {
    if vector.error == "origin" {
      assert!(
        Api::new(
          store.clone(),
          files.clock.clone(),
          vector.origin,
          Registration::Open,
          vapid(),
          RELAY.into()
        )
        .is_err()
      );
    } else {
      failure(
        &send(
          &app,
          request(
            &vector.method,
            &vector.target,
            Some(&fixture.valid[0].header),
            vector.body.into_bytes(),
            1,
          ),
        )
        .await,
        StatusCode::BAD_REQUEST,
        ErrorCode::BadRequest,
      );
    }
  }
  assert_eq!(files.replay_count(), 0);
}

#[tokio::test]
async fn raw_bytes_freshness_and_nonce_competition_survive_restart() {
  let files = Files::new();
  let key = DeviceKey::generate(&mut OsRng);
  let body = account_body(&key, None);
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let mut mutated = body.clone();
  mutated.push(b' ');
  let header = sign(&key, "POST", ACCOUNT_PATH, &body, NOW).to_header();
  for (method, target, payload) in [
    ("POST", ACCOUNT_PATH, mutated),
    ("PUT", ACCOUNT_PATH, body.clone()),
    ("POST", "/v1/else", body.clone()),
  ] {
    failure(
      &send(&app, request(method, target, Some(&header), payload, 1)).await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
  }
  assert_eq!(files.replay_count(), 0);

  for (timestamp, accepted) in [
    (NOW - 61, false),
    (NOW - 60, true),
    (NOW + 60, true),
    (NOW + 61, false),
  ] {
    let response = post(&app, &key, &body, timestamp, 1).await;
    if accepted {
      created(&response);
    } else {
      failure(&response, StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
    }
  }
  assert_eq!(files.replay_count(), 2);
  let (left, right) = tokio::join!(
    send(
      &app,
      request("POST", ACCOUNT_PATH, Some(&header), body.clone(), 1)
    ),
    send(
      &app,
      request("POST", ACCOUNT_PATH, Some(&header), body.clone(), 1)
    ),
  );
  let (winner, loser) = if left.0 == StatusCode::OK {
    (left, right)
  } else {
    (right, left)
  };
  assert_eq!(
    created(&winner),
    created(&post(&app, &key, &body, NOW, 1).await)
  );
  failure(&loser, StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized);
  drop(app);
  for delta in [60, 61] {
    files.clock.set(NOW + delta);
    let app = files.app(files.store(), ORIGIN, Registration::Open);
    failure(
      &send(
        &app,
        request("POST", ACCOUNT_PATH, Some(&header), body.clone(), 1),
      )
      .await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
    if delta == 61 {
      // A valid request triggers cleanup, after which the expired nonce can be reused with a fresh signature.
      let nonce = RequestAuth::parse(&header).unwrap().nonce;
      created(&post(&app, &key, &body, NOW + delta, 1).await);
      let replay_with_new_timestamp = key
        .sign_request(
          &RequestToSign {
            origin: ORIGIN,
            method: "POST",
            target: ACCOUNT_PATH,
            body: &body,
            ts: NOW + delta,
            key: &Hex32::from_bytes(&key.public_key().to_bytes()),
            nonce: &nonce,
          },
          &mut OsRng,
        )
        .unwrap()
        .to_header();
      created(
        &send(
          &app,
          request(
            "POST",
            ACCOUNT_PATH,
            Some(&replay_with_new_timestamp),
            body.clone(),
            1,
          ),
        )
        .await,
      );
    }
  }
}

#[tokio::test]
async fn body_bound_public_contract_and_auth_failures_after_consumption() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  let legitimate = account_body(&key, None);
  let mut max = legitimate.clone();
  max.resize(65_536, b' ');
  let mut too_long = max.clone();
  too_long.push(b' ');
  failure(
    &post(&app, &key, &too_long, NOW, 1).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(files.replay_count(), 0);
  created(&post(&app, &key, &max, NOW, 1).await);

  for (method, uri, body) in [
    ("GET", "/v1/server", b"{}".to_vec()),
    ("GET", "/v1/server?q=1", Vec::new()),
    ("GET", "/v1/server/", Vec::new()),
    ("DELETE", "/v1/devices/self/push", b"{}".to_vec()),
  ] {
    failure(
      &send(&app, request(method, uri, None, body, 1)).await,
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    );
  }
  let response = send(&app, request("GET", "/v1/server", None, Vec::new(), 1)).await;
  assert_eq!(response.0, StatusCode::OK);
  let info: ServerInfo = serde_json::from_slice(&response.1).unwrap();
  assert_eq!(info.registration, Registration::Open);
  assert_eq!(info.server_time, NOW);
  assert_eq!(info.api_version, rime_api::API_VERSION);
  assert_eq!(info.relay_url, RELAY);
  assert_eq!(info.vapid_public_key.as_str(), vapid());
  for (body, expected_status, error) in [
    (
      b"not JSON".to_vec(),
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    ),
    (
      account_body(&DeviceKey::generate(&mut OsRng), None),
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    ),
  ] {
    let header = sign(&key, "POST", ACCOUNT_PATH, &body, NOW).to_header();
    failure(
      &send(
        &app,
        request("POST", ACCOUNT_PATH, Some(&header), body.clone(), 1),
      )
      .await,
      expected_status,
      error,
    );
    failure(
      &send(&app, request("POST", ACCOUNT_PATH, Some(&header), body, 1)).await,
      StatusCode::UNAUTHORIZED,
      ErrorCode::Unauthorized,
    );
  }
}

#[tokio::test]
async fn concurrent_invite_use_retry_conflict_and_creator_permissions() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Invite);
  let creator = DeviceKey::generate(&mut OsRng);
  let other = DeviceKey::generate(&mut OsRng);
  let code = store.create_invite(NOW + 10).await.unwrap();
  let body = account_body(&creator, Some(code.clone()));
  let alternate = account_body(&other, Some(code));
  let (a, b) = tokio::join!(
    post(&app, &creator, &body, NOW, 1),
    post(&app, &other, &alternate, NOW, 2),
  );
  let (creator, body, response, invalid) = if a.0 == StatusCode::OK {
    (&creator, body, a, b)
  } else {
    (&other, alternate, b, a)
  };
  failure(&invalid, StatusCode::FORBIDDEN, ErrorCode::InviteInvalid);
  let result = created(&response);
  let (a, b) = tokio::join!(
    post(&app, creator, &body, NOW, 1),
    post(&app, creator, &body, NOW, 1),
  );
  assert_eq!(created(&a), result);
  assert_eq!(created(&b), result);
  let closed = files.app(store.clone(), ORIGIN, Registration::Closed);
  assert_eq!(
    created(&post(&closed, creator, &body, NOW, 1).await),
    result
  );
  let mut different = body.clone();
  different.push(b' ');
  failure(
    &post(&app, creator, &different, NOW, 1).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  failure(
    &post(&app, creator, &account_body(creator, None), NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let new = DeviceKey::generate(&mut OsRng);
  failure(
    &post(&app, &new, &account_body(&new, None), NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::RegistrationClosed,
  );
  let expired = store.create_invite(NOW - 1).await.unwrap();
  failure(
    &post(&app, &new, &account_body(&new, Some(expired)), NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::InviteInvalid,
  );
  failure(
    &post(&closed, &new, &account_body(&new, None), NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::RegistrationClosed,
  );
  for _ in 0..2 {
    let header = sign(creator, "GET", "/v1/devices", b"", NOW).to_header();
    failure(
      &send(
        &app,
        request("GET", "/v1/devices", Some(&header), Vec::new(), 1),
      )
      .await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
  }
}

#[tokio::test]
async fn tombstone_denies_http_before_main_update_and_retries_in_process() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let body = account_body(&creator, None);
  let result = created(&post(&app, &creator, &body, NOW, 1).await);
  let main = Connection::open(files.data().join("main.db")).unwrap();
  main
    .execute_batch(
      "CREATE TRIGGER fail_revoke BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
    )
    .unwrap();
  let mark = Tombstone {
    account: result.account_id.to_bytes(),
    device: creator.public_key().to_bytes(),
    pair: None,
    at: NOW,
  };
  assert!(store.revoke(mark).await.is_err());
  assert!(
    store
      .pair_revoked(mark.account, mark.device, [1; 32])
      .await
      .unwrap()
  );
  failure(
    &post(&app, &creator, &body, NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  main.execute("DROP TRIGGER fail_revoke", []).unwrap();
  failure(
    &post(&app, &creator, &body, NOW, 1).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let applied = main
    .query_row("SELECT count(*) FROM tombstones", [], |r| {
      r.get::<_, u32>(0)
    })
    .unwrap();
  assert_eq!(applied, 1);
}

#[tokio::test]
async fn simultaneous_new_same_operation_returns_same_account() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Invite);
  let creator = DeviceKey::generate(&mut OsRng);
  let code = store.create_invite(NOW).await.unwrap();
  let body = account_body(&creator, Some(code));
  let (a, b) = tokio::join!(
    post(&app, &creator, &body, NOW, 1),
    post(&app, &creator, &body, NOW, 1)
  );
  assert_eq!(created(&a), created(&b));
  let main = Connection::open(files.data().join("main.db")).unwrap();
  for table in ["accounts", "devices", "operations"] {
    assert_eq!(
      main
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
          .get::<_, u32>(0))
        .unwrap(),
      1
    );
  }
}

#[tokio::test]
async fn injected_clock_limits_global_and_peer_ip_but_not_retries() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let first = DeviceKey::generate(&mut OsRng);
  let body = account_body(&first, None);
  let first_result = created(&post(&app, &first, &body, NOW, 1).await);
  for ip in 1..=12 {
    for _ in u8::from(ip == 1)..5 {
      let key = DeviceKey::generate(&mut OsRng);
      created(&post(&app, &key, &account_body(&key, None), NOW, ip).await);
    }
    if ip == 1 {
      let key = DeviceKey::generate(&mut OsRng);
      failure(
        &post(&app, &key, &account_body(&key, None), NOW, 1).await,
        StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::RateLimited,
      );
    }
  }
  let key = DeviceKey::generate(&mut OsRng);
  let next = account_body(&key, None);
  let response = post(&app, &key, &next, NOW, 13).await;
  let error: ApiError = serde_json::from_slice(&response.1).unwrap();
  assert_eq!(error.error.retry_after_ms, Some(60_000));
  failure(
    &response,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  assert_eq!(
    created(&post(&app, &first, &body, NOW, 1).await),
    first_result
  );
  files.clock.set(NOW + 59);
  failure(
    &post(&app, &key, &next, NOW + 59, 13).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  files.clock.set(NOW + 60);
  created(&post(&app, &key, &next, NOW + 60, 13).await);
}

#[tokio::test]
async fn snapshot_safe_mode_gates_http_and_lost_open_operation_is_created_again() {
  let files = Files::new();
  let store = files.store();
  let backup = files.root.join("backup.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  let app = files.app(store, ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  let body = account_body(&device, None);
  let auth = sign(&device, "POST", ACCOUNT_PATH, &body, NOW).to_header();
  let first = created(
    &send(
      &app,
      request("POST", ACCOUNT_PATH, Some(&auth), body.clone(), 1),
    )
    .await,
  );
  drop(app);
  fs::copy(backup, files.data().join("main.db")).unwrap();

  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  for path in ["/healthz", "/v1/server"] {
    assert_eq!(
      send(&app, request("GET", path, None, Vec::new(), 1))
        .await
        .0,
      StatusCode::OK
    );
  }
  for path in [ACCOUNT_PATH, "/relay", "/v1/devices"] {
    failure(
      &send(&app, request("POST", path, None, Vec::new(), 1)).await,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
  }
  let ready = |method| request(method, "/v1/ready", None, Vec::new(), 1);
  failure(
    &send(&app, ready("GET")).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(
    send(&app, ready("HEAD")).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert!(store.confirm_restore().await.unwrap());
  for method in ["GET", "HEAD"] {
    assert_eq!(send(&app, ready(method)).await.0, StatusCode::NO_CONTENT);
  }
  failure(
    &send(
      &app,
      request("POST", ACCOUNT_PATH, Some(&auth), body.clone(), 1),
    )
    .await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  assert_ne!(created(&post(&app, &device, &body, NOW, 1).await), first);
}

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);

impl Write for Capture {
  fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
    self.0.lock().unwrap().extend(bytes);
    Ok(bytes.len())
  }
  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

#[tokio::test]
async fn traced_failure_and_api_error_do_not_echo_secrets() {
  let capture = Capture::default();
  let writer = capture.clone();
  let subscriber = tracing_subscriber::fmt()
    .with_ansi(false)
    .without_time()
    .with_writer(move || writer.clone())
    .finish();
  let _guard = tracing::subscriber::set_default(subscriber);
  let files = Files::new();
  let store = files.store();
  let invite = store.create_invite(NOW).await.unwrap();
  let key = DeviceKey::generate(&mut OsRng);
  let body = account_body(&key, Some(invite.clone()));
  let auth = sign(&key, "POST", ACCOUNT_PATH, &body, NOW);
  let share = "synthetic secret share in backend failure";
  let raw_key = std::str::from_utf8(KEY_BYTES).unwrap();
  let nonce = auth.nonce.as_str();
  Connection::open(files.data().join("main.db"))
    .unwrap()
    .execute_batch(&format!(
      "CREATE TRIGGER test_failure BEFORE INSERT ON accounts
     BEGIN SELECT RAISE(ABORT, '{share} {invite} {nonce} {raw_key}'); END;"
    ))
    .unwrap();
  let app = files.app(store, ORIGIN, Registration::Invite);
  let response = send(
    &app,
    request("POST", ACCOUNT_PATH, Some(&auth.to_header()), body, 1),
  )
  .await;
  let log = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
  assert!(log.contains("API storage operation failed"));
  let response_body = std::str::from_utf8(&response.1).unwrap();
  for secret in [share, invite.as_str(), nonce, raw_key] {
    assert!(!log.contains(secret));
    assert!(!response_body.contains(secret));
  }
  failure(
    &response,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
}

struct Running(Child);

impl Drop for Running {
  fn drop(&mut self) {
    let _ = self.0.kill();
    let _ = self.0.wait();
  }
}

fn tcp_request(address: SocketAddr, bytes: &[u8]) -> String {
  let mut stream = TcpStream::connect(address).unwrap();
  stream
    .set_read_timeout(Some(Duration::from_secs(5)))
    .unwrap();
  stream.write_all(bytes).unwrap();
  let mut output = String::new();
  stream.read_to_string(&mut output).unwrap();
  output
}

#[test]
fn binary_retains_legacy_diagnostics_until_log_scrubbing_is_enabled() {
  let files = Files::new();
  let config = files.root.join("relay.json");
  fs::write(&config, r#"{"relay":{"policy":"signers_only"}}"#).unwrap();
  let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
  for (metrics, json) in [(false, false), (true, false), (false, true)] {
    let mut server = Command::new(env!("CARGO_BIN_EXE_rime-server"));
    server
      .env_clear()
      .env("RIME_RELAY_CONFIG", &config)
      .env("RIME_ADDR", occupied.local_addr().unwrap().to_string());
    if metrics {
      server
        .env("RIME_METRICS", "1")
        .env("RIME_METRICS_ADDR", "127.0.0.1:0");
    }
    if json {
      server.env("RIME_JSON_LOGS", "1");
    }
    let output = server.output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    // The fixed text of a message is shown in both forms, the text of an error is not.
    assert!(stdout.contains("signers_only relay has an empty signer_keys list"));
    assert!(!json || !stdout.contains("Address already in use"));
    assert_eq!(stderr.contains("failed to bind"), !json);
    assert_eq!(stderr.contains("Address already in use"), !json);
    if json {
      assert!(stderr.contains("rime-server failed"));
      let last: serde_json::Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
      assert_eq!(last["error_type"], "server");
    }
  }
}

#[test]
fn binary_metrics_are_opt_in_and_separate_from_application_listener() {
  const SCRAPE: &[u8] = b"GET /metrics HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n";
  let app_socket = TcpListener::bind("127.0.0.1:0").unwrap();
  let metrics_socket = TcpListener::bind("127.0.0.1:0").unwrap();
  let app = app_socket.local_addr().unwrap();
  let metrics = metrics_socket.local_addr().unwrap();
  drop((app_socket, metrics_socket));

  for enabled in [false, true] {
    let mut command = Command::new(env!("CARGO_BIN_EXE_rime-server"));
    command
      .env_clear()
      .env("RIME_ADDR", format!("0.0.0.0:{}", app.port()))
      .env("RIME_METRICS_ADDR", metrics.to_string())
      .stdout(Stdio::null());
    if enabled {
      command.env("RIME_METRICS", "1");
    }
    let _server = Running(command.spawn().unwrap());
    let deadline = Instant::now() + Duration::from_secs(10);
    while TcpStream::connect(app).is_err() {
      assert!(Instant::now() < deadline, "server did not bind");
      std::thread::sleep(Duration::from_millis(10));
    }
    assert!(tcp_request(app, SCRAPE).starts_with("HTTP/1.1 404"));
    if enabled {
      let response = tcp_request(metrics, SCRAPE);
      assert!(response.starts_with("HTTP/1.1 200"));
      assert!(response.contains("text/plain; version=0.0.4; charset=utf-8"));
      assert!(response.contains("rime_relay_connections{direction=\"inbound\"} 0"));
      let stream = TcpStream::connect(app).unwrap();
      stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
      let (relay, _) =
        tokio_tungstenite::tungstenite::client(format!("ws://{app}/relay"), stream).unwrap();
      let wait_for_connections = |expected: u32| {
        let sample = format!("rime_relay_connections{{direction=\"inbound\"}} {expected}\n");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !tcp_request(metrics, SCRAPE).contains(&sample) {
          assert!(
            Instant::now() < deadline,
            "missing connection sample {expected}"
          );
          std::thread::sleep(Duration::from_millis(10));
        }
      };
      wait_for_connections(1);
      drop(relay);
      wait_for_connections(0);
    } else {
      assert!(
        TcpStream::connect(metrics).is_err(),
        "metrics listened without opt-in"
      );
    }
  }
}

#[test]
fn binary_validates_before_bind_and_excludes_other_server_and_admin_processes() {
  let files = Files::new();
  let address = TcpListener::bind("127.0.0.1:0")
    .unwrap()
    .local_addr()
    .unwrap();
  let bad = files.cli(Some("Open"), address).output().unwrap();
  assert!(!bad.status.success());
  assert!(
    String::from_utf8_lossy(&bad.stderr).contains("REGISTRATION must be invite, open or closed")
  );
  assert!(!files.data().exists());
  let partial = files
    .cli(None, address)
    .env_remove("RIME_MASTER_KEY_FILE")
    .output()
    .unwrap();
  assert!(!partial.status.success());
  assert!(String::from_utf8_lossy(&partial.stderr).contains("RIME_MASTER_KEY_FILE is required"));
  assert!(!files.data().exists());

  let invite = files
    .cli(None, address)
    .args(["invite", "create"])
    .output()
    .unwrap();
  assert!(invite.status.success());
  let code = String::from_utf8(invite.stdout).unwrap().trim().to_owned();
  assert_eq!(code.len(), 64);

  let wide = files
    .cli(None, address)
    .env("RIME_APP_ORIGIN", "*")
    .output()
    .unwrap();
  assert!(!wide.status.success());
  assert!(String::from_utf8_lossy(&wide.stderr).contains("invalid RIME_APP_ORIGIN"));
  let _server = Running(
    files
      .cli(None, address)
      .stdout(Stdio::null())
      .spawn()
      .unwrap(),
  );
  let deadline = Instant::now() + Duration::from_secs(10);
  while TcpStream::connect(address).is_err() {
    assert!(Instant::now() < deadline, "server did not bind");
    std::thread::sleep(Duration::from_millis(10));
  }
  for args in [
    &[][..],
    &["invite", "create"][..],
    &["keys", "rotate"],
    &["keys", "retire"],
    &["restore", "confirm"],
    &["backup", "ignored.db"],
  ] {
    let refusal = files.cli(None, address).args(args).output().unwrap();
    assert!(!refusal.status.success());
    assert!(String::from_utf8_lossy(&refusal.stderr).contains("data directory is already locked"));
  }

  let server = tcp_request(
    address,
    b"GET /v1/server HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
  );
  assert!(server.starts_with("HTTP/1.1 200"));
  assert!(server.contains(r#""registration":"invite""#));
  let invalid = tcp_request(
    address,
    b"GET /v1/server?x=1 HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n",
  );
  assert!(invalid.starts_with("HTTP/1.1 400"));

  let key = DeviceKey::generate(&mut OsRng);
  let info: ServerInfo = serde_json::from_str(server.split_once("\r\n\r\n").unwrap().1).unwrap();
  let body = String::from_utf8(account_body(&key, Some(code))).unwrap();
  let header = sign(
    &key,
    "POST",
    ACCOUNT_PATH,
    body.as_bytes(),
    info.server_time,
  )
  .to_header();
  let request = format!(
    "POST /v1/accounts HTTP/1.1\r\nHost: proxy\r\nAuthorization: {header}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
    body.len(),
  );
  assert!(tcp_request(address, request.as_bytes()).starts_with("HTTP/1.1 200"));
  assert!(tcp_request(address, request.as_bytes()).starts_with("HTTP/1.1 401"));
}

#[test]
fn offline_administration_creates_and_confirms_snapshot_and_rotates_keys() {
  let files = Files::new();
  let address = "127.0.0.1:0".parse().unwrap();
  let backup = files.root.join("backup.db");
  let output = files
    .cli(None, address)
    .arg("backup")
    .arg(&backup)
    .output()
    .unwrap();
  assert!(output.status.success());
  assert!(String::from_utf8_lossy(&output.stdout).contains("30 days"));
  let repeat = files
    .cli(None, address)
    .arg("backup")
    .arg(&backup)
    .output()
    .unwrap();
  assert!(!repeat.status.success());
  assert!(
    files
      .cli(None, address)
      .args(["keys", "rotate"])
      .output()
      .unwrap()
      .status
      .success()
  );
  let retire = files
    .cli(None, address)
    .args(["keys", "retire"])
    .output()
    .unwrap();
  assert!(retire.status.success());
  assert!(String::from_utf8_lossy(&retire.stdout).contains("Retired 0"));
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let confirmed = files
    .cli(None, address)
    .args(["restore", "confirm"])
    .output()
    .unwrap();
  assert!(confirmed.status.success());
  assert!(String::from_utf8_lossy(&confirmed.stdout).contains("Restore confirmed"));
  let repeat = files
    .cli(None, address)
    .args(["restore", "confirm"])
    .output()
    .unwrap();
  assert!(repeat.status.success());
  assert!(String::from_utf8_lossy(&repeat.stdout).contains("No restore to confirm"));
}
