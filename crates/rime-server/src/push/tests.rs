#![allow(clippy::unwrap_used)]

mod probe;

use std::{
  fs::{self, OpenOptions},
  io::Write as _,
  os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
  path::PathBuf,
  sync::atomic::{AtomicU64, Ordering},
};

use aes_gcm::{Aes128Gcm, KeyInit as _, Nonce, aead::Aead as _};
use axum::http::Response;
use hkdf::Hkdf;
use http_body_util::BodyExt as _;
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use p256::{PublicKey, SecretKey, ecdh::diffie_hellman, elliptic_curve::sec1::ToEncodedPoint as _};
use rcgen::{CertifiedKey, generate_simple_self_signed};
use rime_api::{B64, Hex32, PushKeys, PutPushSubscription};
use rusqlite::{Connection, params};
use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle};
use tokio_rustls::TlsAcceptor;

use crate::{
  kms::random,
  store::{EnrollmentRoute, Id, Reply},
};

use super::*;

const ACCOUNT: Id = [6; 32];
const FIRST: Id = [1; 32];
const SECOND: Id = [2; 32];
const REVOKED: Id = [3; 32];
const NOW: u64 = 1_790_000_000;

struct MockClock(AtomicU64);

impl Clock for MockClock {
  fn now(&self) -> u64 {
    self.0.load(Ordering::Relaxed)
  }
}

struct Files {
  root: PathBuf,
  public: String,
}

impl Files {
  fn new() -> Self {
    let id = Hex32::from_bytes(&random().unwrap());
    let root = std::env::temp_dir().join(format!("rime-push-{}", id.as_str()));
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    OpenOptions::new()
      .create_new(true)
      .write(true)
      .mode(0o600)
      .open(root.join("master.key"))
      .unwrap()
      .write_all(&[7; 32])
      .unwrap();
    let public = generate(&root.join("vapid.key")).unwrap();
    Self { root, public }
  }

  fn store(&self) -> Store {
    Store::open(&self.root.join("data"), &self.root.join("master.key")).unwrap()
  }

  fn sql(&self) -> Connection {
    let db = Connection::open(self.root.join("data/main.db")).unwrap();
    db.busy_timeout(Duration::from_secs(3)).unwrap();
    db
  }

  fn seed_devices(&self, devices: &[Id]) {
    let db = self.sql();
    db.execute("INSERT INTO accounts VALUES (?1)", [ACCOUNT])
      .unwrap();
    for device in devices {
      db.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
         VALUES (?1, ?2, 'Browser', ?3, 0, 'active')",
        params![device, ACCOUNT, NOW],
      )
      .unwrap();
    }
  }

  fn count(&self, table: &str) -> u64 {
    self
      .sql()
      .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
        row.get(0)
      })
      .unwrap()
  }

  fn sender(&self, store: &Store, clock: Arc<MockClock>) -> WebPush {
    let policy = PushDestinations::default()
      .with_dev_loopback_ca(&self.root.join("ca.der"))
      .unwrap();
    WebPush::new(
      store.clone(),
      clock,
      &self.root.join("vapid.key"),
      &self.public,
      "https://rime.example",
      "https://app.rime.example",
      policy,
    )
    .unwrap()
  }
}

impl Drop for Files {
  fn drop(&mut self) {
    fs::remove_dir_all(&self.root).unwrap();
  }
}

type PendingRequest = (Request<Vec<u8>>, oneshot::Sender<StatusCode>);
type HandshakePause = (oneshot::Sender<()>, oneshot::Receiver<()>);

struct MockPush {
  origin: String,
  requests: mpsc::UnboundedReceiver<PendingRequest>,
  task: JoinHandle<()>,
}

impl MockPush {
  async fn start(files: &Files) -> Self {
    Self::serve(files, None).await
  }

  async fn start_paused(files: &Files) -> (Self, oneshot::Receiver<()>, oneshot::Sender<()>) {
    let (connected, on_connect) = oneshot::channel();
    let (resume, wait) = oneshot::channel();
    let service = Self::serve(files, Some((connected, wait))).await;
    (service, on_connect, resume)
  }

  async fn serve(files: &Files, mut pause: Option<HandshakePause>) -> Self {
    let CertifiedKey { cert, signing_key } =
      generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    fs::write(files.root.join("ca.der"), cert.der()).unwrap();
    let config =
      ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
          vec![cert.der().clone()],
          PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )
        .unwrap();
    let tls = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("https://{}", listener.local_addr().unwrap());
    let location = format!("{origin}/redirect-target");
    let (tx, requests) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
      while let Ok((socket, _)) = listener.accept().await {
        let tls = tls.clone();
        let tx = tx.clone();
        let location = location.clone();
        let pause = pause.take();
        tokio::spawn(async move {
          if let Some((connected, resume)) = pause {
            let _ = connected.send(());
            let _ = resume.await;
          }
          let Ok(stream) = tls.accept(socket).await else {
            return;
          };
          let service = service_fn(move |request: Request<Incoming>| {
            let tx = tx.clone();
            let location = location.clone();
            async move {
              let (parts, body) = request.into_parts();
              let request =
                Request::from_parts(parts, body.collect().await.unwrap().to_bytes().to_vec());
              let (status, wait) = oneshot::channel();
              tx.send((request, status)).unwrap();
              let status = wait.await.unwrap();
              let mut response = Response::builder().status(status);
              if status == StatusCode::TEMPORARY_REDIRECT {
                response = response.header(header::LOCATION, location);
              }
              Ok::<_, std::convert::Infallible>(response.body(Body::empty()).unwrap())
            }
          });
          let _ = http1::Builder::new()
            .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
            .await;
        });
      }
    });
    Self {
      origin,
      requests,
      task,
    }
  }

  async fn next(&mut self) -> PendingRequest {
    tokio::time::timeout(Duration::from_secs(5), self.requests.recv())
      .await
      .unwrap()
      .unwrap()
  }

  fn subscription(&self, path: &str) -> WebPushSubscription {
    WebPushSubscription {
      endpoint: format!("{}{path}", self.origin),
      keys: receiver_keys(),
    }
  }
}

#[tokio::test]
async fn revocation_during_tls_prevents_device_post_but_snapshot_still_sends() {
  let files = Files::new();
  let (mut mock, connected, resume) = MockPush::start_paused(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST, REVOKED]);
  put(&store, &clock, REVOKED, mock.subscription("/device")).await;
  let sender = files.sender(&store, clock.clone());
  let account_id = Hex32::from_bytes(&ACCOUNT);
  let device_key = Hex32::from_bytes(&REVOKED);
  let normal = {
    let sender = sender.clone();
    let target = PushTarget::Device(device_key.clone());
    let message = PushMessage::DevicesChanged {
      account_id: account_id.clone(),
      repair_target_count: None,
    };
    tokio::spawn(async move { sender.attempt(target, &message, None).await })
  };
  // The attempt has already loaded the subscription and opened TCP. Hold
  // the mock's TLS handshake until the writer has committed revocation.
  tokio::time::timeout(Duration::from_secs(5), connected)
    .await
    .unwrap()
    .unwrap();
  store
    .enroll(FIRST, EnrollmentRoute::Revoke(REVOKED), clock.clone())
    .await
    .unwrap();
  resume.send(()).unwrap();
  assert_eq!(normal.await.unwrap(), Delivery::Failed);
  assert!(mock.requests.try_recv().is_err());

  let drain = tokio::spawn(async move { sender.drain_once(false).await.unwrap() });
  let (request, reply) = mock.next().await;
  assert_eq!(request.uri(), "/device");
  assert_eq!(
    decrypt(request.body()),
    PushMessage::Revoked {
      account_id,
      device_key
    }
  );
  reply.send(StatusCode::CREATED).unwrap();
  drain.await.unwrap();
  assert_eq!(files.count("revocation_push"), 0);
}

#[tokio::test]
async fn repair_start_push_reaches_a_target_revoked_before_delivery() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST, REVOKED]);
  put(&store, &clock, FIRST, mock.subscription("/first")).await;
  put(&store, &clock, REVOKED, mock.subscription("/target")).await;
  store.queue_test_repair_start(ACCOUNT, NOW).await.unwrap();
  store
    .enroll(FIRST, EnrollmentRoute::Revoke(REVOKED), clock.clone())
    .await
    .unwrap();

  let sender = files.sender(&store, clock);
  let drain = tokio::spawn(async move { sender.drain_once(false).await.unwrap() });
  let mut starts = Vec::new();
  for _ in 0..4 {
    let (request, reply) = mock.next().await;
    if let PushMessage::DevicesChanged {
      repair_target_count: Some(2),
      account_id,
    } = decrypt(request.body())
    {
      assert_eq!(account_id.to_bytes(), ACCOUNT);
      starts.push(request.uri().path().to_owned());
    }
    reply.send(StatusCode::CREATED).unwrap();
  }
  drain.await.unwrap();
  starts.sort_unstable();
  assert_eq!(starts, ["/first", "/target"]);
  assert_eq!(files.count("repair_push_snapshots"), 0);
}

#[tokio::test]
async fn replacing_subscription_during_tls_prevents_post_to_old_version() {
  let files = Files::new();
  let (mut mock, connected, resume) = MockPush::start_paused(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/old")).await;
  let sender = files.sender(&store, clock.clone());
  let target = PushTarget::Device(Hex32::from_bytes(&FIRST));
  let message = PushMessage::DevicesChanged {
    account_id: Hex32::from_bytes(&ACCOUNT),
    repair_target_count: None,
  };
  let attempt = {
    let sender = sender.clone();
    let target = target.clone();
    let message = message.clone();
    tokio::spawn(async move { sender.attempt(target, &message, None).await })
  };
  tokio::time::timeout(Duration::from_secs(5), connected)
    .await
    .unwrap()
    .unwrap();
  put(&store, &clock, FIRST, mock.subscription("/new")).await;
  resume.send(()).unwrap();
  assert_eq!(attempt.await.unwrap(), Delivery::Retry);
  assert!(mock.requests.try_recv().is_err());

  let retry = sender.send(target, message);
  let (request, reply) = mock.next().await;
  assert_eq!(request.uri(), "/new");
  reply.send(StatusCode::CREATED).unwrap();
  assert_eq!(retry.await.unwrap(), PushOutcome::Accepted);
}

impl Drop for MockPush {
  fn drop(&mut self) {
    self.task.abort();
  }
}

fn receiver_key() -> SecretKey {
  SecretKey::from_slice(&[8; 32]).unwrap()
}

fn receiver_keys() -> PushKeys {
  let encode = |bytes: &[u8]| B64::try_from(URL_SAFE_NO_PAD.encode(bytes)).unwrap();
  PushKeys {
    auth: encode(&[9; 16]),
    p256dh: encode(
      receiver_key()
        .public_key()
        .to_encoded_point(false)
        .as_bytes(),
    ),
  }
}

// The receiving side derives keys from the wire header and its own ECDH key.
fn decrypt(body: &[u8]) -> PushMessage {
  serde_json::from_slice(&decrypt_payload(body)).unwrap()
}

fn decrypt_payload(body: &[u8]) -> Vec<u8> {
  assert_eq!(&body[16..21], &[0, 0, 16, 0, 65]);
  let private = receiver_key();
  let public = private.public_key().to_encoded_point(false);
  let peer = PublicKey::from_sec1_bytes(&body[21..86]).unwrap();
  let shared = diffie_hellman(private.to_nonzero_scalar(), peer.as_affine());
  let mut ikm = [0; 32];
  Hkdf::<Sha256>::new(Some(&[9; 16]), shared.raw_secret_bytes())
    .expand(
      &[
        b"WebPush: info\0".as_slice(),
        public.as_bytes(),
        &body[21..86],
      ]
      .concat(),
      &mut ikm,
    )
    .unwrap();
  let content = Hkdf::<Sha256>::new(Some(&body[..16]), &ikm);
  let mut key = [0; 16];
  let mut nonce = [0; 12];
  content
    .expand(b"Content-Encoding: aes128gcm\0", &mut key)
    .unwrap();
  content
    .expand(b"Content-Encoding: nonce\0", &mut nonce)
    .unwrap();
  let mut decoded = Aes128Gcm::new_from_slice(&key)
    .unwrap()
    .decrypt(Nonce::from_slice(&nonce), &body[86..])
    .unwrap();
  assert_eq!(decoded.pop(), Some(2));
  decoded
}

async fn put(store: &Store, clock: &Arc<MockClock>, device: Id, subscription: WebPushSubscription) {
  let result = store
    .enroll(
      device,
      EnrollmentRoute::SetPush(PutPushSubscription { subscription }),
      clock.clone(),
    )
    .await
    .unwrap();
  assert!(matches!(result, (Reply::Empty, None)));
}

fn job(id: Id, deadline: u64) -> PushMessage {
  PushMessage::Job {
    job_id: Hex32::from_bytes(&id),
    account_id: Hex32::from_bytes(&ACCOUNT),
    deadline,
    lane: Some(Hex32::from_bytes(&[0; 32])),
  }
}

#[test]
fn the_push_service_cannot_tell_an_app_from_a_stranger() {
  let keys = receiver_keys();
  let seen = [[0; 32], [1; 32], [255; 32]].map(|app| {
    let mut message = job(FIRST, NOW + 120);
    if let PushMessage::Job { lane, .. } = &mut message {
      *lane = Some(Hex32::from_bytes(&app));
    }
    let headers = DeliveryHeaders::for_message(&message, NOW, None).unwrap();
    let body = crypto::encrypt(&keys, &serde_json::to_vec(&message).unwrap()).unwrap();
    (body.len(), headers.ttl, headers.urgency, headers.topic)
  });
  assert_eq!(seen[0], seen[1]);
  assert_eq!(seen[0], seen[2]);
}

#[test]
fn job_headers_follow_deadline_and_use_a_distinct_base64url_topic() {
  let headers = DeliveryHeaders::for_message(&job(FIRST, NOW + 15), NOW, None).unwrap();
  assert_eq!(headers.ttl, 15);
  assert_eq!(headers.urgency, "high");
  let topic = headers.topic.unwrap();
  assert_eq!(topic.len(), 32);
  assert_eq!(URL_SAFE_NO_PAD.decode(&topic).unwrap().len(), 24);
  assert_eq!(
    Some(topic.clone()),
    DeliveryHeaders::for_message(&job(FIRST, NOW + 40), NOW, None)
      .unwrap()
      .topic
  );
  assert_ne!(
    Some(topic),
    DeliveryHeaders::for_message(&job(SECOND, NOW + 15), NOW, None)
      .unwrap()
      .topic
  );
  assert!(DeliveryHeaders::for_message(&job(FIRST, NOW), NOW, None).is_none());
}

#[test]
fn http_statuses_classify_without_request_or_response_data() {
  for (code, expected) in [
    (201, Delivery::Accepted),
    (404, Delivery::Gone(17)),
    (410, Delivery::Gone(17)),
    (429, Delivery::Retry),
    (500, Delivery::Retry),
    (503, Delivery::Retry),
    (200, Delivery::Failed),
    (302, Delivery::Failed),
    (401, Delivery::Failed),
  ] {
    assert_eq!(classify(StatusCode::from_u16(code).unwrap(), 17), expected);
  }
}

#[tokio::test(start_paused = true)]
async fn terminal_client_errors_warn_at_most_once_per_status_per_minute() {
  #[derive(Default, Clone)]
  struct Capture(Arc<Mutex<Vec<u8>>>);

  impl std::io::Write for Capture {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
      self.0.lock().unwrap().write(data)
    }

    fn flush(&mut self) -> std::io::Result<()> {
      Ok(())
    }
  }

  let capture = Capture::default();
  let writer = capture.clone();
  let subscriber = tracing_subscriber::fmt()
    .without_time()
    .with_target(false)
    .with_ansi(false)
    .with_max_level(tracing::Level::INFO)
    .with_writer(move || writer.clone())
    .finish();
  let _guard = tracing::subscriber::set_default(subscriber);
  let warnings = ResponseWarnings::default();
  let record = |status| warnings.record(status, classify(status, 1));
  for status in [
    StatusCode::BAD_REQUEST,
    StatusCode::UNAUTHORIZED,
    StatusCode::FORBIDDEN,
    StatusCode::PAYLOAD_TOO_LARGE,
    StatusCode::GONE,
    StatusCode::TOO_MANY_REQUESTS,
    StatusCode::SERVICE_UNAVAILABLE,
    StatusCode::CREATED,
  ] {
    record(status);
    record(status);
  }
  tokio::time::advance(Duration::from_secs(59)).await;
  record(StatusCode::UNAUTHORIZED);
  tokio::time::advance(Duration::from_secs(1)).await;
  record(StatusCode::UNAUTHORIZED);
  let captured = capture.0.lock().unwrap();
  let logs: Vec<_> = std::str::from_utf8(&captured)
    .unwrap()
    .lines()
    .map(str::trim)
    .collect();
  let prefix = "WARN Web Push service rejected the request status=";
  let statuses: Vec<_> = logs
    .iter()
    .map(|line| line.strip_prefix(prefix).unwrap())
    .collect();
  assert_eq!(statuses, ["400", "401", "403", "413", "401"]);
}

#[tokio::test]
async fn tls_delivery_decrypts_and_does_not_follow_redirects() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/job?opaque=x")).await;
  let sender = files.sender(&store, clock);
  let target = PushTarget::Device(Hex32::from_bytes(&FIRST));
  let message = job(FIRST, NOW + 30);

  let response = sender.send(target.clone(), message.clone());
  let (request, status) = mock.next().await;
  assert_eq!(request.uri(), "/job?opaque=x");
  assert_eq!(request.method(), "POST");
  assert_eq!(request.headers()["ttl"], "30");
  assert_eq!(request.headers()["urgency"], "high");
  assert_eq!(request.headers()["topic"].len(), 32);
  assert_eq!(request.headers()[header::CONTENT_ENCODING], "aes128gcm");
  assert!(
    request.headers()[header::AUTHORIZATION]
      .to_str()
      .unwrap()
      .starts_with("vapid t=")
  );
  assert_eq!(decrypt(request.body()), message);
  status.send(StatusCode::CREATED).unwrap();
  assert_eq!(response.await.unwrap(), PushOutcome::Accepted);

  let response = sender.send(target, message);
  let (_, status) = mock.next().await;
  status.send(StatusCode::TEMPORARY_REDIRECT).unwrap();
  assert_eq!(response.await.unwrap(), PushOutcome::Failed);
  assert!(mock.requests.try_recv().is_err());
}

#[tokio::test]
async fn a_failed_delivery_says_why_and_names_the_device_and_the_job() {
  let files = Files::new();
  // The first connection never gets a TLS answer.
  let (mut mock, _connected, _resume) = MockPush::start_paused(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  let subscription = mock.subscription("/secret-endpoint");
  put(&store, &clock, FIRST, subscription.clone()).await;
  let sender = files.sender(&store, clock.clone());
  let target = PushTarget::Device(Hex32::from_bytes(&FIRST));
  let id = Hex32::from_bytes(&[0xab; 32]);
  let (_guard, logs) = crate::observability::tests::LogBuffer::json();

  let response = sender.send(target.clone(), job([0xab; 32], NOW + 30));
  assert_eq!(response.await.unwrap(), PushOutcome::Failed);
  let response = sender.send(target.clone(), job([0xab; 32], NOW + 30));
  let (_, status) = mock.next().await;
  status.send(StatusCode::SERVICE_UNAVAILABLE).unwrap();
  assert_eq!(response.await.unwrap(), PushOutcome::Failed);
  // Nothing listens on the port any more.
  drop(mock);
  let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let mut refused = subscription;
  refused.endpoint = format!("https://{}/secret-endpoint", closed.local_addr().unwrap());
  drop(closed);
  put(&store, &clock, FIRST, refused).await;
  let response = sender.send(target, job([0xab; 32], NOW + 30));
  assert_eq!(response.await.unwrap(), PushOutcome::Failed);

  let device = &Hex32::from_bytes(&FIRST).as_str()[..8].to_owned();
  let failures: Vec<_> = logs
    .lines()
    .into_iter()
    .filter(|line| line["event"] == "push_delivery_failed")
    .collect();
  assert_eq!(failures.len(), 3);
  for line in &failures {
    assert_eq!(line["message"], "push delivery failed");
    assert_eq!(line["error_type"], "push_delivery");
  }
  assert_eq!(
    failures[0]["fields"],
    serde_json::json!({ "kind": "timeout", "device": device, "job_id": id })
  );
  assert_eq!(
    failures[1]["fields"],
    serde_json::json!({ "kind": "http_status", "status": 503, "device": device, "job_id": id })
  );
  assert_eq!(
    failures[2]["fields"],
    serde_json::json!({ "kind": "connection", "device": device, "job_id": id })
  );
  let output = serde_json::to_string(&logs.lines()).unwrap();
  assert!(
    !output.contains("secret-endpoint") && !output.contains(Hex32::from_bytes(&FIRST).as_str())
  );
}

#[tokio::test]
async fn gone_keeps_subscription_replaced_while_post_is_in_flight() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/old")).await;
  let sender = files.sender(&store, clock.clone());
  let target = PushTarget::Device(Hex32::from_bytes(&FIRST));
  let response = sender.send(target.clone(), job(FIRST, NOW + 30));
  let (request, status) = mock.next().await;
  assert_eq!(request.uri(), "/old");
  let fresh = mock.subscription("/new");
  put(&store, &clock, FIRST, fresh.clone()).await;
  status.send(StatusCode::GONE).unwrap();
  assert_eq!(
    response.await.unwrap(),
    PushOutcome::Gone {
      subscription_version: 1
    }
  );
  assert_eq!(
    store.push_subscription(FIRST, NOW, true).await.unwrap(),
    Some((2, fresh))
  );
  let response = sender.send(target, job(FIRST, NOW + 30));
  let (request, status) = mock.next().await;
  assert_eq!(request.uri(), "/new");
  status.send(StatusCode::NOT_FOUND).unwrap();
  assert_eq!(
    response.await.unwrap(),
    PushOutcome::Gone {
      subscription_version: 2
    }
  );
  assert_eq!(
    store.push_subscription(FIRST, NOW, true).await.unwrap(),
    None
  );
}

#[tokio::test]
async fn three_outboxes_resume_only_unfinished_device_deliveries_after_restart() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST, SECOND, REVOKED]);
  for (device, path) in [
    (FIRST, "/first"),
    (SECOND, "/second"),
    (REVOKED, "/revoked"),
  ] {
    put(&store, &clock, device, mock.subscription(path)).await;
  }
  store
    .enroll(FIRST, EnrollmentRoute::Revoke(REVOKED), clock.clone())
    .await
    .unwrap();
  assert!(
    store
      .push_subscription(REVOKED, NOW, false)
      .await
      .unwrap()
      .is_none()
  );
  let sync = PushMessage::Sync {
    account_id: Hex32::from_bytes(&ACCOUNT),
    head: 1,
  };
  files
    .sql()
    .execute("INSERT INTO sync_entries VALUES (?1, 1, X'00')", [ACCOUNT])
    .unwrap();
  files
    .sql()
    .execute(
      "INSERT INTO sync_push_outbox (account_id, seq, message, created_at) VALUES (?1, 1, ?2, ?3)",
      params![ACCOUNT, serde_json::to_vec(&sync).unwrap(), NOW],
    )
    .unwrap();

  let sender = files.sender(&store, clock.clone());
  let drain = tokio::spawn(async move { sender.drain_once(false).await.unwrap() });
  let mut accepted = 0;
  for _ in 0..5 {
    let (request, status) = mock.next().await;
    let message = decrypt(request.body());
    assert!(
      matches!(
        (request.uri().path(), &message),
        ("/revoked", PushMessage::Revoked { device_key, .. }) if device_key.to_bytes() == REVOKED
      ) || matches!(
        (request.uri().path(), &message),
        (
          "/first" | "/second",
          PushMessage::DevicesChanged { .. } | PushMessage::Sync { .. }
        )
      )
    );
    let code = if request.uri() == "/second" && message == sync {
      StatusCode::TOO_MANY_REQUESTS
    } else {
      accepted += 1;
      StatusCode::CREATED
    };
    status.send(code).unwrap();
  }
  drain.await.unwrap();
  assert_eq!(accepted, 4);
  assert_eq!(files.count("revocation_push"), 0);
  assert_eq!(files.count("devices_changed"), 0);
  assert_eq!(files.count("sync_push_outbox"), 1);
  assert_eq!(files.count("push_deliveries"), 1);
  assert_eq!(
    files
      .sql()
      .query_row(
        "SELECT count(*) FROM sealed_records WHERE purpose = 'device-revoke-push'",
        [],
        |row| row.get::<_, u64>(0),
      )
      .unwrap(),
    0
  );
  drop(store);

  let store = files.store();
  let sender = files.sender(&store, clock.clone());
  sender.drain_once(false).await.unwrap();
  assert!(mock.requests.try_recv().is_err());
  clock.0.store(NOW + 30, Ordering::Relaxed);
  let drain = tokio::spawn(async move { sender.drain_once(false).await.unwrap() });
  let (request, status) = mock.next().await;
  assert_eq!(request.uri(), "/second");
  assert_eq!(decrypt(request.body()), sync);
  status.send(StatusCode::CREATED).unwrap();
  drain.await.unwrap();
  assert_eq!(files.count("sync_push_outbox"), 0);
  assert_eq!(files.count("push_deliveries"), 0);
}

#[tokio::test]
async fn expired_outbox_entries_are_discarded_without_sending() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/stale")).await;
  files
    .sql()
    .execute(
      "INSERT INTO devices_changed (account_id, created_at) VALUES (?1, ?2)",
      params![ACCOUNT, NOW - 24 * 3600],
    )
    .unwrap();
  files.sender(&store, clock).drain_once(false).await.unwrap();
  assert!(mock.requests.try_recv().is_err());
  assert_eq!(files.count("devices_changed"), 0);
}

#[tokio::test]
async fn restored_safe_mode_does_not_seed_consume_or_reschedule_pushes() {
  let files = Files::new();
  let mut mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/restore")).await;
  let enqueue = || {
    files
      .sql()
      .execute(
        "INSERT INTO devices_changed (account_id, created_at) VALUES (?1, ?2)",
        params![ACCOUNT, NOW],
      )
      .unwrap();
  };
  enqueue();
  assert_eq!(store.due_push(NOW, false).await.unwrap().len(), 1);
  enqueue();
  let backup = files.root.join("backup.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  drop(store);
  fs::copy(backup, files.root.join("data/main.db")).unwrap();

  let store = files.store();
  assert!(store.run(|db| Ok(db.in_safe_mode())).await.unwrap());
  clock.0.store(NOW + 30, Ordering::Relaxed);
  files.sender(&store, clock).drain_once(false).await.unwrap();

  assert!(mock.requests.try_recv().is_err());
  assert_eq!(files.count("devices_changed"), 2);
  assert_eq!(files.count("push_deliveries"), 1);
  let next: u64 = files
    .sql()
    .query_row("SELECT next_attempt_at FROM push_deliveries", [], |row| {
      row.get(0)
    })
    .unwrap();
  assert_eq!(next, NOW + 30);
}

#[tokio::test]
async fn signed_put_enforces_production_and_development_destination_policies() {
  use rime_api::{Hex, Registration, auth::RequestToSign};
  use rime_core::{OsRng, device::DeviceKey};
  use tower::ServiceExt as _;

  const ORIGIN: &str = "https://rime.example";
  const PATH: &str = "/v1/devices/self/push";
  let files = Files::new();
  let mock = MockPush::start(&files).await;
  let store = files.store();
  let key = DeviceKey::generate(&mut OsRng);
  let device = key.public_key().to_bytes();
  files.seed_devices(&[device]);
  let api = crate::api::Api::new(
    store.clone(),
    Arc::new(MockClock(AtomicU64::new(NOW))),
    ORIGIN.into(),
    Registration::Open,
    files.public.clone(),
    "wss://rime.example/relay".into(),
  )
  .unwrap();
  let policy = PushDestinations::default()
    .with_dev_loopback_ca(&files.root.join("ca.der"))
    .unwrap();
  let production = api.clone().attach(crate::router());
  let development = api.with_push(policy, None).attach(crate::router());
  let mock_sub = mock.subscription("/capability");
  for (app, endpoint, expected) in [
    (
      production.clone(),
      mock_sub.endpoint.clone(),
      StatusCode::BAD_REQUEST,
    ),
    (
      production,
      "https://fcm.googleapis.com:8443/capability".into(),
      StatusCode::BAD_REQUEST,
    ),
    (
      development.clone(),
      mock_sub.endpoint.replacen("https", "http", 1),
      StatusCode::BAD_REQUEST,
    ),
    (
      development,
      mock_sub.endpoint.clone(),
      StatusCode::NO_CONTENT,
    ),
  ] {
    let body = serde_json::to_vec(&PutPushSubscription {
      subscription: WebPushSubscription {
        endpoint,
        ..mock_sub.clone()
      },
    })
    .unwrap();
    let auth = key
      .sign_request(
        &RequestToSign {
          origin: ORIGIN,
          method: "PUT",
          target: PATH,
          body: &body,
          ts: NOW,
          key: &Hex32::from_bytes(&device),
          nonce: &Hex::<16>::from_bytes(&random().unwrap()),
        },
        &mut OsRng,
      )
      .unwrap();
    let request = Request::put(PATH)
      .header(header::AUTHORIZATION, auth.to_header())
      .body(Body::from(body))
      .unwrap();
    assert_eq!(app.oneshot(request).await.unwrap().status(), expected);
    assert_eq!(
      store
        .push_subscription(device, NOW, true)
        .await
        .unwrap()
        .map(|(version, _)| version),
      (expected == StatusCode::NO_CONTENT).then_some(1)
    );
  }
}
