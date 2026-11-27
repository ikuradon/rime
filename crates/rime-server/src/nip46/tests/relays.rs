use axum::{
  body::Body,
  http::{Request, StatusCode},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use http_body_util::BodyExt as _;
use p256::elliptic_curve::sec1::ToEncodedPoint as _;
use rime_api::{
  ApiError, B64, ErrorCode, Hex, JobClaim, JobCompleted, JobCompletion, JobRelease, JobStep,
  JobStepReply, Lease, LeaseRef, OutboundJob, Registration, SessionBegin, SessionUpdate,
  StartOutboundRequest, UnsignedNostrEvent, auth::RequestToSign,
};
use rime_core::{
  KIND_NIP46, OsRng, PairShare, UnsignedEvent,
  device::{DeviceKey, EcdhPartial, Wire, commit, ecdh_complete, sign_event},
  nip44::{ConversationKey, decrypt_nip46, encrypt_nip46},
};
use serde::{Serialize, de::DeserializeOwned};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::server::TlsStream;
use tower::ServiceExt as _;

use super::*;

#[path = "relay_review.rs"]
mod review;

const ORIGIN: &str = "https://local.example";
type Remote = WebSocketStream<TlsStream<TcpStream>>;

struct Fixture {
  files: Files,
  clock: Arc<TestClock>,
  store: Store,
  device: DeviceKey,
  signer: PairShare,
  app: Router,
  service: Arc<Service>,
  relays: Arc<JobRelays>,
  push: Arc<Push>,
}

impl Fixture {
  async fn new(hub: Arc<dyn RelayHub>, router: Router, policy: RelayDestinationPolicy) -> Self {
    let files = Files::new();
    let store = files.store();
    let now = SystemClock.now();
    let clock = Arc::new(TestClock(AtomicU64::new(now)));
    let device = DeviceKey::generate(&mut OsRng);
    let (_, signer) = store
      .seed_job_dkg(ACCOUNT, device.public_key().to_bytes(), now)
      .await
      .unwrap();
    Self::attach(files, store, clock, device, signer, hub, router, policy).await
  }

  #[allow(clippy::too_many_arguments)]
  async fn attach(
    files: Files,
    store: Store,
    clock: Arc<TestClock>,
    device: DeviceKey,
    signer: PairShare,
    hub: Arc<dyn RelayHub>,
    router: Router,
    policy: RelayDestinationPolicy,
  ) -> Self {
    let push = Arc::new(Push::default());
    let service = Arc::new(
      Service::new(
        store.clone(),
        clock.clone(),
        hub.clone(),
        push.clone(),
        BUILT_IN.into(),
      )
      .await
      .unwrap(),
    );
    let relays = Arc::new(JobRelays::new(hub, policy));
    let vapid = p256::SecretKey::from_slice(&[1; 32]).unwrap().public_key();
    let app = crate::api::Api::new(
      store.clone(),
      clock.clone(),
      ORIGIN.into(),
      Registration::Open,
      URL_SAFE_NO_PAD.encode(vapid.to_encoded_point(false).as_bytes()),
      BUILT_IN.into(),
    )
    .unwrap()
    .with_job_relays(relays.clone())
    .attach(router);
    Self {
      files,
      clock,
      store,
      device,
      signer,
      app,
      service,
      relays,
      push,
    }
  }

  fn signer(&self) -> PublicKey {
    PublicKey::from_slice(&self.signer.public_key().to_bytes()).unwrap()
  }

  fn session(&self, client: &Keys, relays: &[&str]) {
    self
      .files
      .db()
      .execute(
        "INSERT INTO job_client_sessions
          (signer_key, client_key, generation, state, relays, changed_at, changed_by)
         VALUES (?1, ?2, 1, 'known', ?3, ?4, ?5)",
        params![
          self.signer().as_bytes(),
          client.public_key().as_bytes(),
          serde_json::to_vec(relays).unwrap(),
          self.clock.now(),
          self.device.public_key().to_bytes(),
        ],
      )
      .unwrap();
  }

  async fn post_as(
    &self,
    device: &DeviceKey,
    target: &str,
    body: &impl Serialize,
  ) -> (StatusCode, Vec<u8>) {
    self
      .post_bytes_as(device, target, serde_json::to_vec(body).unwrap())
      .await
  }

  async fn post_bytes_as(
    &self,
    device: &DeviceKey,
    target: &str,
    body: Vec<u8>,
  ) -> (StatusCode, Vec<u8>) {
    let nonce: [u8; 16] = crate::kms::random().unwrap();
    let header = device
      .sign_request(
        &RequestToSign {
          origin: ORIGIN,
          method: "POST",
          target,
          body: &body,
          ts: self.clock.now(),
          key: &Hex32::from_bytes(&device.public_key().to_bytes()),
          nonce: &Hex::from_bytes(&nonce),
        },
        &mut OsRng,
      )
      .unwrap()
      .to_header();
    let response = self
      .app
      .clone()
      .oneshot(
        Request::post(target)
          .header("authorization", header)
          .body(Body::from(body))
          .unwrap(),
      )
      .await
      .unwrap();
    let status = response.status();
    let bytes = response
      .into_body()
      .collect()
      .await
      .unwrap()
      .to_bytes()
      .to_vec();
    (status, bytes)
  }

  async fn post(&self, target: &str, body: &impl Serialize) -> (StatusCode, Vec<u8>) {
    self.post_as(&self.device, target, body).await
  }

  async fn job(&self, job: &Hex32, action: &str, body: &impl Serialize) -> (StatusCode, Vec<u8>) {
    self
      .post(&format!("/v1/jobs/{}/{action}", job.as_str()), body)
      .await
  }

  async fn claim(&self, job: &Hex32) -> JobClaim {
    ok(self.job(job, "claim", &json!({})).await)
  }

  async fn intake(&self, client: &Keys, relay: RelayRef, name: &str) -> JobClaim {
    let request = event(client, self.signer(), self.clock.now(), name);
    self
      .service
      .save_request(self.signer(), &request, &relay)
      .await
      .unwrap();
    let id = self
      .store
      .due_jobs(1, self.clock.clone())
      .await
      .unwrap()
      .remove(0)
      .id;
    self.claim(&Hex32::from_bytes(&id)).await
  }

  async fn received(
    &self,
    remote: &mut Remote,
    subscription: &Value,
    client: &Keys,
    name: &str,
  ) -> JobClaim {
    let request = event(client, self.signer(), self.clock.now(), name);
    send(remote, json!(["EVENT", subscription, request])).await;
    let job = time::timeout(Duration::from_secs(5), async {
      loop {
        if let Some(job) = self
          .store
          .due_jobs(1, self.clock.clone())
          .await
          .unwrap()
          .first()
        {
          break job.id;
        }
        time::sleep(Duration::from_millis(10)).await;
      }
    })
    .await
    .unwrap();
    let claim = self.claim(&Hex32::from_bytes(&job)).await;
    assert_eq!(claim.request.event.id.to_bytes(), *request.id.as_bytes());
    claim
  }

  async fn prepare(&self, job: &Hex32, lease: &Lease, relays: &[&str]) -> (StatusCode, Vec<u8>) {
    self
      .job(
        job,
        "steps",
        &JobStep::PrepareRelays {
          lease: reference(lease),
          relays: relays.iter().map(|url| (*url).into()).collect(),
        },
      )
      .await
  }

  fn completion(
    &self,
    client: &Keys,
    lease: &Lease,
    commitment: &B64,
    content: String,
    session: Option<SessionUpdate>,
  ) -> JobCompletion {
    let event = UnsignedEvent {
      pubkey: self.signer.public_key(),
      created_at: self.clock.now(),
      kind: KIND_NIP46,
      tags: vec![vec!["p".into(), client.public_key().to_hex()]],
      content,
    };
    let (nonce, device) = commit(&self.signer, &mut OsRng);
    let share = sign_event(&self.signer, nonce, &event, &device, &decode(commitment)).unwrap();
    JobCompletion {
      lease: reference(lease),
      response: UnsignedNostrEvent {
        pubkey: Hex32::from_bytes(self.signer().as_bytes()),
        created_at: event.created_at,
        kind: event.kind,
        tags: event.tags,
        content: event.content,
      },
      device_commitment: encode(&device),
      signature_share: encode(&share),
      session,
    }
  }

  fn conversation(&self, client: &Keys, partial: &B64) -> ConversationKey {
    let peer = rime_core::PublicKey::from_bytes(client.public_key().to_bytes()).unwrap();
    let partial =
      EcdhPartial::from_bytes(peer, &URL_SAFE_NO_PAD.decode(partial.as_str()).unwrap()).unwrap();
    let shared = ecdh_complete(&self.signer, peer, &partial).unwrap();
    ConversationKey::derive(&shared)
  }

  async fn reconcile(&self) {
    self
      .relays
      .reconcile(&self.store, self.clock.clone())
      .await
      .unwrap();
  }

  async fn outbound(&self, client: &Keys) -> OutboundJob {
    ok(self.post("/v1/outbound", &outbound_request(client)).await)
  }
}

fn outbound_request(client: &Keys) -> StartOutboundRequest {
  StartOutboundRequest {
    op_id: Hex32::from_bytes(&crate::kms::random().unwrap()),
    account_id: Hex32::from_bytes(&ACCOUNT),
    client_key: Hex32::from_bytes(client.public_key().as_bytes()),
  }
}

fn reference(lease: &Lease) -> LeaseRef {
  LeaseRef {
    lease_id: lease.lease_id.clone(),
    fence: lease.fence,
  }
}

fn relay_list(relays: &[&str]) -> SessionUpdate {
  SessionUpdate {
    relays: Some(relays.iter().map(|url| (*url).into()).collect()),
    begin: None,
    end: None,
  }
}

fn encode(value: &impl Wire) -> B64 {
  B64::try_from(URL_SAFE_NO_PAD.encode(value.to_bytes().unwrap().as_slice())).unwrap()
}

fn decode<T: Wire>(value: &B64) -> T {
  T::from_bytes(&URL_SAFE_NO_PAD.decode(value.as_str()).unwrap()).unwrap()
}

fn ok<T: DeserializeOwned>((status, body): (StatusCode, Vec<u8>)) -> T {
  assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
  serde_json::from_slice(&body).unwrap()
}

fn failure((status, body): (StatusCode, Vec<u8>), expected: StatusCode, code: ErrorCode) {
  assert_eq!(status, expected, "{}", String::from_utf8_lossy(&body));
  assert_eq!(
    serde_json::from_slice::<ApiError>(&body)
      .unwrap()
      .error
      .code,
    code
  );
}

fn loopback(urls: &[&str]) -> RelayDestinationPolicy {
  RelayDestinationPolicy::new(
    urls.iter().map(|url| url.strip_prefix("wss://").unwrap()),
    false,
  )
}

async fn send(socket: &mut WebSocketStream<impl AsyncRead + AsyncWrite + Unpin>, value: Value) {
  time::timeout(
    Duration::from_secs(5),
    socket.send(Message::text(value.to_string())),
  )
  .await
  .unwrap()
  .unwrap();
}

async fn recv(socket: &mut WebSocketStream<impl AsyncRead + AsyncWrite + Unpin>) -> Value {
  let frame = time::timeout(Duration::from_secs(5), socket.next())
    .await
    .unwrap()
    .unwrap()
    .unwrap();
  serde_json::from_str(&frame.into_text().unwrap()).unwrap()
}

async fn ready(socket: &mut Remote) -> Value {
  let request = recv(socket).await;
  assert_eq!(request[0], "REQ");
  send(socket, json!(["EOSE", request[1]])).await;
  request[1].clone()
}

async fn expect_external_answer(
  fixture: &Fixture,
  socket: &mut Remote,
  expected: &Hex32,
  key: &ConversationKey,
  clear: &Value,
) {
  tokio::join!(fixture.service.publish_once(), async {
    let published = recv(socket).await;
    assert_eq!(published[0], "EVENT");
    let event: Event = serde_json::from_value(published[1].clone()).unwrap();
    assert_eq!(event.id.to_hex(), expected.as_str());
    event.verify().unwrap();
    assert_eq!(event.pubkey, fixture.signer());
    let answer: Value = serde_json::from_str(&decrypt_nip46(key, &event.content).unwrap()).unwrap();
    assert_eq!(&answer, clear);
    send(socket, json!(["OK", event.id, true, ""])).await;
  });
}

async fn failed_switch(
  fixture: &Fixture,
  client: &Keys,
  claim: &JobClaim,
  candidate: &str,
  remote: &mut Remote,
) {
  assert_eq!(
    ok::<JobStepReply>(
      fixture
        .prepare(&claim.job_id, &claim.lease, &[candidate])
        .await
    ),
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![candidate.into()],
      rejected: vec![],
    },
  );
  let key = fixture.conversation(client, &claim.signer_ecdh);
  let clear = json!({"id":"failed-switch","result":"null","error":null});
  let completion = fixture.completion(
    client,
    &claim.lease,
    &claim.signer_commitment,
    encrypt_nip46(&key, &clear.to_string(), &mut OsRng).unwrap(),
    None,
  );
  let done: JobCompleted = ok(fixture.job(&claim.job_id, "complete", &completion).await);
  expect_external_answer(fixture, remote, &done.event_id, &key, &clear).await;
}

pub(crate) async fn exercise_saturation(
  hub: Arc<dyn RelayHub>,
  inbox: Inbox,
  old: (String, JoinHandle<Remote>),
  candidate: &str,
  saturate: impl FnOnce(PublicKey),
) {
  let (url, socket) = old;
  let fixture = Fixture::new(hub, Router::new(), loopback(&[&url, candidate])).await;
  let client = Keys::generate();
  fixture.session(&client, &[&url]);
  fixture.reconcile().await;
  let consumer = tokio::spawn({
    let service = fixture.service.clone();
    async move { service.intake(inbox).await }
  });
  let mut remote = socket.await.unwrap();
  let subscription = ready(&mut remote).await;
  saturate(fixture.signer());
  let claim = fixture
    .received(&mut remote, &subscription, &client, "switch at capacity")
    .await;
  failed_switch(&fixture, &client, &claim, candidate, &mut remote).await;
  let next = fixture
    .received(&mut remote, &subscription, &client, "old route still works")
    .await;
  assert_eq!(next.request.relays, [url]);
  consumer.abort();
}

pub(crate) async fn exercise_switch(
  hub: Arc<dyn RelayHub>,
  inbox: Inbox,
  old: (String, JoinHandle<Remote>),
  other: (String, JoinHandle<Remote>),
  candidate: (String, JoinHandle<Remote>),
  down: &str,
) {
  let (old_url, old_socket) = old;
  let (other_url, other_socket) = other;
  let (new_url, new_socket) = candidate;
  let policy = loopback(&[&old_url, &other_url, &new_url, down]);
  let fixture = Fixture::new(hub, Router::new(), policy).await;
  let client = Keys::generate();
  let sibling = Keys::generate();
  fixture.session(&client, &[&old_url]);
  fixture.session(&sibling, &[&other_url]);
  fixture.reconcile().await;
  let consumer = tokio::spawn({
    let service = fixture.service.clone();
    async move { service.intake(inbox).await }
  });
  let mut old = old_socket.await.unwrap();
  let mut other = other_socket.await.unwrap();
  let old_subscription = ready(&mut old).await;
  let other_subscription = ready(&mut other).await;
  let claim = fixture
    .received(&mut old, &old_subscription, &client, "switch fails")
    .await;
  failed_switch(&fixture, &client, &claim, down, &mut old).await;

  let claim = fixture
    .received(&mut old, &old_subscription, &client, "switch partial")
    .await;
  let (reply, mut new, subscription) = {
    let (reply, (new, subscription)) = tokio::join!(
      async {
        fixture
          .prepare(&claim.job_id, &claim.lease, &[down, &new_url])
          .await
      },
      async {
        let mut new = new_socket.await.unwrap();
        fixture
          .received(
            &mut other,
            &other_subscription,
            &sibling,
            "unrelated session before the new relay sends EOSE",
          )
          .await;
        let sub = ready(&mut new).await;
        (new, sub)
      },
    );
    (reply, new, subscription)
  };
  assert_eq!(
    ok::<JobStepReply>(reply),
    JobStepReply::PrepareRelays {
      ready: vec![new_url.clone()],
      failed: vec![down.into()],
      rejected: vec![],
    }
  );
  let key = fixture.conversation(&client, &claim.signer_ecdh);
  let clear = json!({"id":"switch","result":json!([new_url]).to_string(),"error":null});
  let encrypted = encrypt_nip46(&key, &clear.to_string(), &mut OsRng).unwrap();
  let mut completion = fixture.completion(
    &client,
    &claim.lease,
    &claim.signer_commitment,
    encrypted,
    Some(relay_list(&[down])),
  );
  failure(
    fixture.job(&claim.job_id, "complete", &completion).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  completion.session = Some(relay_list(&[&new_url]));
  let done: JobCompleted = ok(fixture.job(&claim.job_id, "complete", &completion).await);
  fixture.reconcile().await;
  expect_external_answer(&fixture, &mut old, &done.event_id, &key, &clear).await;
  fixture.reconcile().await;
  let closed = time::timeout(Duration::from_secs(5), old.next())
    .await
    .unwrap();
  assert!(
    closed.is_none_or(|frame| frame.is_err() || frame.is_ok_and(|message| message.is_close()))
  );
  let next = fixture
    .received(&mut new, &subscription, &client, "new route after switch")
    .await;
  assert_eq!(next.request.relays, [new_url]);
  let sibling = fixture
    .received(
      &mut other,
      &other_subscription,
      &sibling,
      "unrelated session after switch",
    )
    .await;
  assert_eq!(sibling.request.relays, [other_url]);
  consumer.abort();
}

pub(crate) async fn exercise_outbound(
  hub: Arc<dyn RelayHub>,
  target: (String, JoinHandle<Remote>),
  down: &str,
) {
  let (url, socket) = target;
  let fixture = Fixture::new(hub, Router::new(), loopback(&[&url, down])).await;
  let client = Keys::generate();
  let job = fixture.outbound(&client).await;
  let (prepared, mut remote) = tokio::join!(
    async { fixture.prepare(&job.job_id, &job.lease, &[&url]).await },
    async {
      let mut remote = socket.await.unwrap();
      ready(&mut remote).await;
      remote
    }
  );
  assert_eq!(
    ok::<JobStepReply>(prepared),
    JobStepReply::PrepareRelays {
      ready: vec![url.clone()],
      failed: vec![],
      rejected: vec![],
    }
  );
  let key = fixture.conversation(&client, &job.signer_ecdh);
  let clear = json!({"id":"outbound","result":"uri-secret","error":null});
  let completion = fixture.completion(
    &client,
    &job.lease,
    &job.signer_commitment,
    encrypt_nip46(&key, &clear.to_string(), &mut OsRng).unwrap(),
    Some(SessionUpdate {
      begin: Some(SessionBegin {
        client_generation: job.client_generation,
      }),
      ..relay_list(&[&url])
    }),
  );
  let done: JobCompleted = ok(fixture.job(&job.job_id, "complete", &completion).await);
  let deliveries = fixture
    .store
    .job_outbox(10, fixture.clock.clone())
    .await
    .unwrap();
  assert_eq!(deliveries.len(), 1);
  assert_eq!(deliveries[0].relay, url);
  expect_outbound_answer(&fixture, &mut remote, &client, &done.event_id, &key, &clear).await;
  assert!(
    fixture
      .store
      .known_clients()
      .is_known(&fixture.signer(), &client.public_key())
  );

  check_unsent_outbound(&fixture, down).await;
}

async fn expect_outbound_answer(
  fixture: &Fixture,
  remote: &mut Remote,
  client: &Keys,
  expected: &Hex32,
  key: &ConversationKey,
  clear: &Value,
) {
  use tokio_tungstenite::tungstenite::protocol::Role;

  let (client_socket, relay_socket) = tokio::io::duplex(4096);
  let mut client_socket = WebSocketStream::from_raw_socket(client_socket, Role::Client, None).await;
  let mut relay_socket = WebSocketStream::from_raw_socket(relay_socket, Role::Server, None).await;
  let filter = json!(["REQ", "first-answer", {"#p": [client.public_key()]}]);
  tokio::join!(
    fixture.service.publish_once(),
    async {
      let subscription = recv(&mut relay_socket).await;
      assert_eq!(subscription, filter);
      send(&mut relay_socket, json!(["EOSE", subscription[1]])).await;
      let published = recv(remote).await;
      assert_eq!(published[0], "EVENT");
      let event = &published[1];
      assert_eq!(event["tags"], json!([["p", subscription[2]["#p"][0]]]));
      send(&mut relay_socket, json!(["EVENT", subscription[1], event])).await;
      send(remote, json!(["OK", event["id"], true, ""])).await;
    },
    async {
      send(&mut client_socket, filter.clone()).await;
      assert_eq!(
        recv(&mut client_socket).await,
        json!(["EOSE", "first-answer"])
      );
      let response = recv(&mut client_socket).await;
      assert_eq!(response[0], "EVENT");
      assert_eq!(response[1], "first-answer");
      let event: Event = serde_json::from_value(response[2].clone()).unwrap();
      assert_eq!(event.id.to_hex(), expected.as_str());
      event.verify().unwrap();
      assert_eq!(event.pubkey, fixture.signer());
      let answer: Value =
        serde_json::from_str(&decrypt_nip46(key, &event.content).unwrap()).unwrap();
      assert_eq!(&answer, clear);
    },
  );
}

async fn check_unsent_outbound(fixture: &Fixture, down: &str) {
  let failed_client = Keys::generate();
  let failed = fixture.outbound(&failed_client).await;
  assert_eq!(
    ok::<JobStepReply>(
      fixture
        .prepare(&failed.job_id, &failed.lease, &[down])
        .await
    ),
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![down.into()],
      rejected: vec![]
    }
  );
  let release = JobRelease {
    lease: reference(&failed.lease),
  };
  assert_eq!(
    fixture.job(&failed.job_id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  assert!(
    !fixture
      .store
      .known_clients()
      .is_known(&fixture.signer(), &failed_client.public_key())
  );

  let expired = fixture.outbound(&failed_client).await;
  fixture.clock.set(expired.deadline);
  let completion = fixture.completion(
    &failed_client,
    &expired.lease,
    &expired.signer_commitment,
    "expired".into(),
    None,
  );
  failure(
    fixture.job(&expired.job_id, "complete", &completion).await,
    StatusCode::GONE,
    ErrorCode::JobClosed,
  );
  assert_eq!(
    fixture
      .store
      .job_outbox(10, fixture.clock.clone())
      .await
      .unwrap(),
    []
  );
  assert!(fixture.push.seen.lock().unwrap().is_empty());
}

type PendingWatch = (Vec<String>, oneshot::Sender<Vec<WatchOutcome>>);

struct TestHub {
  inner: Hub,
  waiting: Option<tokio::sync::mpsc::UnboundedSender<PendingWatch>>,
}

impl TestHub {
  fn active(&self, relay: &str) -> usize {
    self
      .inner
      .watches
      .lock()
      .unwrap()
      .iter()
      .filter(|(_, watch)| watch.external_relays.iter().any(|url| url == relay))
      .count()
  }
}

impl RelayHub for TestHub {
  fn watch(&self, watch: Watch) -> (WatchId, oneshot::Receiver<Vec<WatchOutcome>>) {
    let relays = watch.external_relays.clone();
    let (id, _) = self.inner.watch(watch);
    let (send, receive) = oneshot::channel();
    if let Some(waiting) = &self.waiting {
      waiting.send((relays, send)).unwrap();
    } else {
      report_ready(relays, send);
    }
    (id, receive)
  }

  fn unwatch(&self, id: WatchId) {
    self.inner.unwatch(id);
  }

  fn unwatch_key(&self, signer_key: &PublicKey) {
    self.inner.unwatch_key(signer_key);
  }

  fn publish(
    &self,
    event: Arc<Event>,
    targets: Vec<RelayRef>,
  ) -> oneshot::Receiver<Vec<PublishOutcome>> {
    self.inner.publish(event, targets)
  }
}

fn report_ready(relays: Vec<String>, send: oneshot::Sender<Vec<WatchOutcome>>) {
  send
    .send(
      relays
        .into_iter()
        .map(|url| WatchOutcome {
          relay: RelayRef::External(url),
          ready: true,
        })
        .collect(),
    )
    .unwrap();
}

const LOCAL: &str = "wss://127.0.0.1:9000";
const SECOND: &str = "wss://127.0.0.1:9001";

#[tokio::test]
async fn preparation_rejects_disallowed_destinations_and_oversize_before_opening_any_watch() {
  let hub = Arc::new(TestHub {
    inner: Hub::default(),
    waiting: None,
  });
  let policy = RelayDestinationPolicy::new(["127.0.0.1:9000"], true);
  let fixture = Fixture::new(hub.clone(), Router::new(), policy).await;
  let client = Keys::generate();
  let claim = fixture
    .intake(&client, RelayRef::BuiltIn, "prepare policy")
    .await;
  assert_eq!(
    ok::<JobStepReply>(
      fixture
        .prepare(
          &claim.job_id,
          &claim.lease,
          &["ws://127.0.0.1:9000", "wss://localhost", "wss://8.8.8.8"]
        )
        .await
    ),
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![],
      rejected: ["ws://127.0.0.1:9000", "wss://localhost", "wss://8.8.8.8"]
        .map(str::to_owned)
        .to_vec(),
    },
  );
  let candidates: Vec<_> = (0..9).map(|i| format!("{LOCAL}/{i}")).collect();
  failure(
    fixture
      .prepare(
        &claim.job_id,
        &claim.lease,
        &candidates.iter().map(String::as_str).collect::<Vec<_>>(),
      )
      .await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert!(hub.inner.watches.lock().unwrap().is_empty());
  assert_eq!(
    ok::<JobStepReply>(
      fixture
        .prepare(
          &claim.job_id,
          &claim.lease,
          &[LOCAL, "WSS://127.0.0.1:9000/"]
        )
        .await
    ),
    JobStepReply::PrepareRelays {
      ready: vec![LOCAL.into()],
      failed: vec![],
      rejected: vec![]
    },
  );
}

#[tokio::test]
async fn preparation_limits_running_jobs_and_candidate_attempts() {
  let (send, mut pending) = tokio::sync::mpsc::unbounded_channel();
  let hub = Arc::new(TestHub {
    inner: Hub::default(),
    waiting: Some(send),
  });
  let fixture = Fixture::new(hub, Router::new(), loopback(&[LOCAL, SECOND])).await;
  let client = Keys::generate();
  let first = fixture.intake(&client, RelayRef::BuiltIn, "first").await;
  let second = fixture.intake(&client, RelayRef::BuiltIn, "second").await;
  let third = fixture.intake(&client, RelayRef::BuiltIn, "third").await;
  let (first_result, ()) = tokio::join!(
    async { fixture.prepare(&first.job_id, &first.lease, &[LOCAL]).await },
    async {
      let first_ready = pending.recv().await.unwrap();
      failure(
        fixture.prepare(&first.job_id, &first.lease, &[LOCAL]).await,
        StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::RateLimited,
      );
      let (second_result, ()) = tokio::join!(
        async {
          fixture
            .prepare(&second.job_id, &second.lease, &[LOCAL])
            .await
        },
        async {
          let second_ready = pending.recv().await.unwrap();
          failure(
            fixture
              .prepare(&third.job_id, &third.lease, &[SECOND])
              .await,
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
          );
          report_ready(second_ready.0, second_ready.1);
        },
      );
      let _: JobStepReply = ok(second_result);
      report_ready(first_ready.0, first_ready.1);
    }
  );
  let _: JobStepReply = ok(first_result);
  failure(
    fixture.prepare(&third.job_id, &third.lease, &[LOCAL]).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  fixture.clock.set(fixture.clock.now() + 10);
  let (third, ()) = tokio::join!(
    async { fixture.prepare(&third.job_id, &third.lease, &[LOCAL]).await },
    async {
      let (relays, reply) = pending.recv().await.unwrap();
      report_ready(relays, reply);
    }
  );
  let _: JobStepReply = ok(third);
}

#[tokio::test]
async fn tentative_watches_end_on_release_lease_expiry_deadline_and_null() {
  let hub = Arc::new(TestHub {
    inner: Hub::default(),
    waiting: None,
  });
  let fixture = Fixture::new(hub.clone(), Router::new(), loopback(&[LOCAL, SECOND])).await;
  let client = Keys::generate();
  fixture.session(&client, &[SECOND]);
  fixture.reconcile().await;
  let claim = fixture
    .intake(&client, RelayRef::BuiltIn, "null drops the temporary watch")
    .await;
  let _: JobStepReply = ok(fixture.prepare(&claim.job_id, &claim.lease, &[LOCAL]).await);
  assert_eq!(hub.active(LOCAL), 1);
  let completion = fixture.completion(
    &client,
    &claim.lease,
    &claim.signer_commitment,
    "null".into(),
    None,
  );
  let _: JobCompleted = ok(fixture.job(&claim.job_id, "complete", &completion).await);
  assert_eq!(hub.active(LOCAL), 0);
  assert_eq!(hub.active(SECOND), 1);

  let claim = fixture
    .intake(
      &client,
      RelayRef::BuiltIn,
      "release drops the temporary watch",
    )
    .await;
  let _: JobStepReply = ok(fixture.prepare(&claim.job_id, &claim.lease, &[LOCAL]).await);
  assert_eq!(hub.active(LOCAL), 1);
  let release = JobRelease {
    lease: reference(&claim.lease),
  };
  assert_eq!(
    fixture.job(&claim.job_id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(hub.active(LOCAL), 0);
  assert_eq!(hub.active(SECOND), 1);

  fixture.clock.set(fixture.clock.now() + 10);
  let claim = fixture.claim(&claim.job_id).await;
  let _: JobStepReply = ok(fixture.prepare(&claim.job_id, &claim.lease, &[LOCAL]).await);
  fixture.clock.set(claim.lease.expires_at);
  fixture.reconcile().await;
  assert_eq!(hub.active(LOCAL), 0);
  assert_eq!(hub.active(SECOND), 1);

  fixture.clock.set(claim.deadline - 1);
  let claim = fixture.claim(&claim.job_id).await;
  assert_eq!(claim.deadline, claim.lease.expires_at);
  let _: JobStepReply = ok(fixture.prepare(&claim.job_id, &claim.lease, &[LOCAL]).await);
  fixture.clock.set(claim.deadline);
  fixture.reconcile().await;
  assert_eq!(hub.active(LOCAL), 0);
  assert_eq!(hub.active(SECOND), 1);
}

#[tokio::test]
async fn confirmed_watches_count_toward_the_account_connection_cap_and_shared_routes_survive() {
  let hub = Arc::new(TestHub {
    inner: Hub::default(),
    waiting: None,
  });
  let fixture = Fixture::new(hub.clone(), Router::new(), loopback(&[LOCAL, SECOND])).await;
  let client = Keys::generate();
  let sibling = Keys::generate();
  let more: Vec<_> = (0..8).map(|i| format!("{LOCAL}/{i}")).collect();
  let other: Vec<_> = (0..8).map(|i| format!("{SECOND}/{i}")).collect();
  fixture.session(
    &client,
    &more.iter().map(String::as_str).collect::<Vec<_>>(),
  );
  fixture.session(
    &sibling,
    &other.iter().map(String::as_str).collect::<Vec<_>>(),
  );
  fixture.reconcile().await;
  let claim = fixture
    .intake(&client, RelayRef::BuiltIn, "full connection budget")
    .await;
  failure(
    fixture.prepare(&claim.job_id, &claim.lease, &[LOCAL]).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  let shared = &other[0];
  let _: JobStepReply = ok(
    fixture
      .prepare(&claim.job_id, &claim.lease, &[shared])
      .await,
  );
  let completion = fixture.completion(
    &client,
    &claim.lease,
    &claim.signer_commitment,
    "switch".into(),
    Some(relay_list(&[shared])),
  );
  let _: JobCompleted = ok(fixture.job(&claim.job_id, "complete", &completion).await);
  fixture.reconcile().await;
  assert_eq!(hub.active(&more[0]), 1);
  assert_eq!(hub.active(shared), 2);
  hub.inner.accept_external.store(true, Ordering::Relaxed);
  fixture.service.publish_once().await;
  fixture.reconcile().await;
  assert_eq!(hub.active(&more[0]), 0);
  assert_eq!(hub.active(shared), 2);
  assert_eq!(hub.active(&other[1]), 1);
}

#[tokio::test]
async fn outbound_has_one_authenticated_owner_and_never_sends_push() {
  let hub = Arc::new(TestHub {
    inner: Hub::default(),
    waiting: None,
  });
  let fixture = Fixture::new(hub, Router::new(), loopback(&[LOCAL])).await;
  let client = Keys::generate();
  let request = outbound_request(&client);
  let mut wrong = request.clone();
  wrong.account_id = Hex32::from_bytes(&[9; 32]);
  failure(
    fixture.post("/v1/outbound", &wrong).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let device = fixture.device.public_key().to_bytes();
  let second = DeviceKey::generate(&mut OsRng);
  let other = second.public_key().to_bytes();
  let db = fixture.files.db();
  db.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
    VALUES (?1, ?2, 'other', ?3, 0, 'enrolling')",
    params![other, ACCOUNT, fixture.clock.now()],
  )
  .unwrap();
  failure(
    fixture.post_as(&second, "/v1/outbound", &request).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  db.execute(
    "UPDATE devices SET state = 'active' WHERE device_key = ?1",
    [other],
  )
  .unwrap();
  for key in [device, other] {
    db.execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [key])
      .unwrap();
    db.execute(
      "INSERT INTO sealed_records VALUES (?1, 'device-push', X'')",
      [key],
    )
    .unwrap();
  }
  let (started, retried) = tokio::join!(
    fixture.post("/v1/outbound", &request),
    fixture.post("/v1/outbound", &request),
  );
  let job: OutboundJob = ok(started);
  assert_eq!(ok::<OutboundJob>(retried), job);
  let path = |action| format!("/v1/jobs/{}/{action}", job.job_id.as_str());
  failure(
    fixture.post_as(&second, &path("claim"), &json!({})).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  let release = JobRelease {
    lease: reference(&job.lease),
  };
  failure(
    fixture.post_as(&second, &path("release"), &release).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  fixture.service.deliver_once().await;
  assert!(fixture.push.seen.lock().unwrap().is_empty());
  assert_eq!(
    fixture.job(&job.job_id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  failure(
    fixture.post("/v1/outbound", &request).await,
    StatusCode::GONE,
    ErrorCode::JobClosed,
  );
}
