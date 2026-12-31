#![allow(clippy::unwrap_used)]

use std::{
  fs,
  net::SocketAddr,
  os::unix::fs::PermissionsExt as _,
  path::PathBuf,
  sync::{Mutex, atomic::AtomicBool},
};

use futures_util::{SinkExt as _, StreamExt as _};
use nostr::prelude::{EventBuilder, EventId, FinalizeEvent as _, Keys, Kind, Tag, Timestamp};
use rime_api::{ClientSession, ClientState, Hex32, PushMessage};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tokio::{
  net::{TcpListener, TcpStream},
  sync::oneshot,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

use crate::{
  ports::{KnownClients as _, PublishOutcome, PushOutcome, WatchOutcome},
  store::{Id, SystemClock},
};

use super::*;

mod external;
mod relays;
pub(crate) use external::exercise_external_first_completion;
pub(crate) use relays::{exercise_outbound, exercise_saturation, exercise_switch};

const NOW: u64 = 1_790_000_000;
const ACCOUNT: Id = [1; 32];
const BUILT_IN: &str = "wss://local.example/relay";
const EXTERNAL: &str = "wss://external.example/relay";

struct TestClock(AtomicU64);

impl Clock for TestClock {
  fn now(&self) -> u64 {
    self.0.load(Ordering::Relaxed)
  }
}

impl TestClock {
  fn set(&self, value: u64) {
    self.0.store(value, Ordering::Relaxed);
  }
}

struct Files(PathBuf);

impl Files {
  fn new() -> Self {
    let random: Id = crate::kms::random().unwrap();
    let root = std::env::temp_dir().join(format!(
      "rime-nip46-{}",
      Hex32::from_bytes(&random).as_str()
    ));
    fs::create_dir(&root).unwrap();
    let key = root.join("master.key");
    fs::write(&key, [3; 32]).unwrap();
    fs::set_permissions(key, fs::Permissions::from_mode(0o600)).unwrap();
    Self(root)
  }

  fn store(&self) -> Store {
    Store::open(&self.0.join("data"), &self.0.join("master.key")).unwrap()
  }

  fn db(&self) -> Connection {
    let db = Connection::open(self.0.join("data/main.db")).unwrap();
    db.busy_timeout(Duration::from_secs(3)).unwrap();
    db
  }

  fn account(&self, account: Id, signer: PublicKey) {
    let db = self.db();
    db.execute("INSERT INTO accounts VALUES (?1)", [account])
      .unwrap();
    db.execute(
      "INSERT INTO account_keys (account_id, purpose, public_key) VALUES (?1, 'signer', ?2)",
      params![account, signer.as_bytes()],
    )
    .unwrap();
  }

  fn subscribe(&self, device: Id) {
    let db = self.db();
    db.execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
       VALUES (?1, ?2, 'browser', ?3, 0, 'active')",
      params![device, ACCOUNT, NOW],
    )
    .unwrap();
    db.execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [device])
      .unwrap();
    db.execute(
      "INSERT INTO sealed_records VALUES (?1, 'device-push', X'')",
      [device],
    )
    .unwrap();
  }

  fn response(&self, event: &Event, end: u64, relays: &[&str]) {
    let db = self.db();
    db.execute(
      "INSERT INTO job_responses VALUES (?1, ?2, ?3, ?4)",
      params![
        event.id.as_bytes(),
        ACCOUNT,
        serde_json::to_vec(event).unwrap(),
        end + 3600
      ],
    )
    .unwrap();
    for &relay in relays {
      db.execute(
        "INSERT INTO job_outbox (event_id, relay, expires_at, delivery_id)
        VALUES (?1, ?2, ?3, ?4)",
        params![event.id.as_bytes(), relay, end, [2_u8; 32]],
      )
      .unwrap();
    }
  }

  fn jobs(&self) -> u64 {
    self
      .db()
      .query_row("SELECT count(*) FROM jobs", [], |row| row.get(0))
      .unwrap()
  }

  fn client_session(&self, signer: PublicKey, client: PublicKey, state: &str) {
    self
      .db()
      .execute(
        "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, ?3, NULL, ?4, ?5)",
        params![signer.as_bytes(), client.as_bytes(), state, [4_u8; 32], NOW],
      )
      .unwrap();
  }
}

impl Drop for Files {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}

#[derive(Default)]
struct Hub {
  watches: Mutex<Vec<(WatchId, Watch)>>,
  publications: Mutex<Vec<(EventId, RelayRef)>>,
  accept_external: AtomicBool,
  next_watch: AtomicU64,
}

impl RelayHub for Hub {
  fn watch(&self, watch: Watch) -> (WatchId, oneshot::Receiver<Vec<WatchOutcome>>) {
    let id = WatchId(self.next_watch.fetch_add(1, Ordering::Relaxed));
    self.watches.lock().unwrap().push((id, watch));
    let (send, receive) = oneshot::channel();
    send.send(Vec::new()).unwrap();
    (id, receive)
  }

  fn unwatch(&self, id: WatchId) {
    self
      .watches
      .lock()
      .unwrap()
      .retain(|(current, _)| *current != id);
  }

  fn unwatch_key(&self, key: &PublicKey) {
    self
      .watches
      .lock()
      .unwrap()
      .retain(|(_, watch)| watch.signer_key != *key);
  }

  fn publish(
    &self,
    event: Arc<Event>,
    targets: Vec<RelayRef>,
  ) -> oneshot::Receiver<Vec<PublishOutcome>> {
    event.verify().unwrap();
    let (send, receive) = oneshot::channel();
    let results = targets
      .into_iter()
      .map(|relay| {
        self
          .publications
          .lock()
          .unwrap()
          .push((event.id, relay.clone()));
        PublishOutcome {
          accepted: relay == RelayRef::BuiltIn || self.accept_external.load(Ordering::Relaxed),
          relay,
          message: String::new(),
        }
      })
      .collect();
    send.send(results).unwrap();
    receive
  }
}

#[derive(Default)]
struct Push {
  seen: Mutex<Vec<(PushTarget, PushMessage)>>,
  hold: AtomicBool,
  pending: Mutex<Vec<oneshot::Sender<PushOutcome>>>,
}

impl PushSender for Push {
  fn send(&self, target: PushTarget, message: PushMessage) -> oneshot::Receiver<PushOutcome> {
    self.seen.lock().unwrap().push((target, message));
    let (send, receive) = oneshot::channel();
    if self.hold.load(Ordering::Relaxed) {
      self.pending.lock().unwrap().push(send);
    } else {
      send.send(PushOutcome::Accepted).unwrap();
    }
    receive
  }
}

impl Push {
  fn accept_pending(&self) {
    for send in self.pending.lock().unwrap().drain(..) {
      send.send(PushOutcome::Accepted).unwrap();
    }
  }
}

fn service(store: Store, clock: Arc<TestClock>, hub: Arc<Hub>, sender: Arc<Push>) -> Service {
  Service {
    store,
    clock,
    hub,
    sender,
    built_in_url: BUILT_IN.into(),
    nip04: AtomicU64::new(0),
    intake_failures: AtomicU64::new(0),
  }
}

fn event(keys: &Keys, recipient: PublicKey, now: u64, content: &str) -> Event {
  EventBuilder::new(Kind::NostrConnect, content)
    .tag(Tag::public_key(recipient))
    .custom_created_at(Timestamp::from_secs(now))
    .finalize(keys)
    .unwrap()
}

#[tokio::test]
async fn intake_deduplicates_filters_nip04_and_block_and_persists_push_cooldown() {
  let files = Files::new();
  let store = files.store();
  let b = Keys::generate().public_key();
  let c = Keys::generate();
  files.account(ACCOUNT, b);
  files.subscribe([4; 32]);
  files.subscribe([5; 32]);
  let clock = Arc::new(TestClock(AtomicU64::new(NOW)));
  let push = Arc::new(Push::default());
  let hub = Arc::new(Hub::default());
  let runtime = service(store.clone(), clock.clone(), hub.clone(), push.clone());

  let old = event(&c, b, NOW, "eA==?iv=eA==");
  runtime
    .save_request(b, &old, &RelayRef::BuiltIn)
    .await
    .unwrap();
  assert_eq!(runtime.nip04.load(Ordering::Relaxed), 1);
  runtime.deliver_once().await;
  assert_eq!(files.jobs(), 0);
  assert!(push.seen.lock().unwrap().is_empty());

  let incoming = event(&c, b, NOW, "opaque request");
  runtime
    .save_request(b, &incoming, &RelayRef::BuiltIn)
    .await
    .unwrap();
  runtime
    .save_request(b, &incoming, &RelayRef::External(EXTERNAL.into()))
    .await
    .unwrap();
  assert_eq!(files.jobs(), 1);
  runtime.deliver_once().await;
  let mut job_key = [0; 64];
  job_key[..32].copy_from_slice(&ACCOUNT);
  job_key[32..].copy_from_slice(incoming.id.as_bytes());
  {
    let pushes = push.seen.lock().unwrap();
    assert_eq!(pushes.len(), 2);
    for (target, message) in pushes.iter() {
      assert!(matches!(target, PushTarget::Device(_)));
      assert_eq!(
        *message,
        PushMessage::Job {
          account_id: Hex32::from_bytes(&ACCOUNT),
          job_id: Hex32::from_bytes(&crate::store::hash(&job_key)),
          deadline: NOW + 120,
          lane: Some(Hex32::from_bytes(&[0; 32])),
        }
      );
    }
  }
  drop(runtime);
  drop(store);
  let store = files.store();
  let runtime = service(store.clone(), clock.clone(), hub, push.clone());
  clock.set(NOW + 14);
  runtime.deliver_once().await;
  assert_eq!(push.seen.lock().unwrap().len(), 2);
  clock.set(NOW + 15);
  runtime.deliver_once().await;
  assert_eq!(push.seen.lock().unwrap().len(), 4);
  clock.set(NOW + 120);
  runtime.deliver_once().await;
  assert_eq!(push.seen.lock().unwrap().len(), 4);

  files.client_session(b, c.public_key(), "blocked");
  let blocked = event(&c, b, NOW + 120, "blocked request");
  assert!(matches!(
    runtime.save_request(b, &blocked, &RelayRef::BuiltIn).await,
    Err(JobError::Forbidden)
  ));
  assert_eq!(files.jobs(), 1);
}

#[tokio::test]
async fn publisher_resumes_after_restart_acks_only_success_and_stops_at_grace() {
  let files = Files::new();
  let store = files.store();
  let signer = Keys::generate();
  files.account(ACCOUNT, signer.public_key());
  let event = event(
    &signer,
    Keys::generate().public_key(),
    NOW,
    "signed response",
  );
  files.response(&event, NOW + 120 + 600, &[BUILT_IN, EXTERNAL]);
  drop(store);

  let store = files.store();
  let clock = Arc::new(TestClock(AtomicU64::new(NOW)));
  let hub = Arc::new(Hub::default());
  let runtime = service(store.clone(), clock.clone(), hub.clone(), Arc::default());
  runtime.publish_once().await;
  let pending = store.job_outbox(10, clock.clone()).await.unwrap();
  assert_eq!(pending.len(), 1);
  assert_eq!(pending[0].relay, EXTERNAL);
  clock.set(NOW + 15);
  runtime.publish_once().await;
  assert_eq!(
    hub.publications.lock().unwrap().as_slice(),
    [
      (event.id, RelayRef::External(EXTERNAL.into())),
      (event.id, RelayRef::BuiltIn),
      (event.id, RelayRef::External(EXTERNAL.into())),
    ]
  );
  clock.set(NOW + 120 + 600);
  hub.accept_external.store(true, Ordering::Relaxed);
  runtime.publish_once().await;
  store.maintain_jobs(clock.clone()).await.unwrap();
  assert_eq!(hub.publications.lock().unwrap().len(), 3);
  assert_eq!(store.job_outbox(10, clock).await.unwrap(), []);
  let actual: u64 = files
    .db()
    .query_row("SELECT count(*) FROM job_outbox", [], |r| r.get(0))
    .unwrap();
  assert_eq!(actual, 0);
}

#[tokio::test]
async fn push_sender_backpressure_is_bounded_across_devices() {
  let files = Files::new();
  let store = files.store();
  let b = Keys::generate().public_key();
  files.account(ACCOUNT, b);
  for n in 1..=(DELIVERY_BATCH + 1) {
    files.subscribe([u8::try_from(n).unwrap(); 32]);
  }
  let clock = Arc::new(TestClock(AtomicU64::new(NOW)));
  let push = Arc::new(Push::default());
  push.hold.store(true, Ordering::Relaxed);
  let runtime = service(store, clock, Arc::default(), push.clone());
  let event = event(&Keys::generate(), b, NOW, "many devices");
  runtime
    .save_request(b, &event, &RelayRef::BuiltIn)
    .await
    .unwrap();
  let task = tokio::spawn(async move {
    runtime.deliver_once().await;
    runtime.deliver_once().await;
  });
  time::timeout(Duration::from_secs(2), async {
    while push.pending.lock().unwrap().is_empty() {
      tokio::task::yield_now().await;
    }
  })
  .await
  .unwrap();
  assert_eq!(push.pending.lock().unwrap().len(), DELIVERY_BATCH as usize);
  push.hold.store(false, Ordering::Relaxed);
  push.accept_pending();
  task.await.unwrap();
  assert_eq!(push.seen.lock().unwrap().len(), DELIVERY_BATCH as usize + 1);
}

#[tokio::test]
async fn watches_follow_new_signers_and_rebuild_after_restore() {
  let files = Files::new();
  let store = files.store();
  let b = Keys::generate().public_key();
  let other = Keys::generate().public_key();
  files.account(ACCOUNT, b);
  let backup = files.0.join("backup.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  let hub = Arc::new(Hub::default());
  let clock = Arc::new(TestClock(AtomicU64::new(NOW)));
  let runtime = service(store.clone(), clock.clone(), hub.clone(), Arc::default());
  let mut watches = Watches {
    hub: hub.clone(),
    active: BTreeMap::new(),
  };
  runtime.refresh_watches(&mut watches).await.unwrap();
  assert_eq!(watches.active.len(), 1);
  files.account([9; 32], other);
  runtime.refresh_watches(&mut watches).await.unwrap();
  assert_eq!(watches.active.len(), 2);
  drop(watches);
  drop(runtime);
  drop(store);
  fs::copy(backup, files.0.join("data/main.db")).unwrap();
  let store = files.store();
  let runtime = service(store.clone(), clock.clone(), hub.clone(), Arc::default());
  let mut watches = Watches {
    hub: hub.clone(),
    active: BTreeMap::new(),
  };
  runtime.refresh_watches(&mut watches).await.unwrap();
  assert!(watches.active.is_empty());
  assert!(store.confirm_restore().await.unwrap());
  clock.set(NOW + 10);
  runtime.refresh_watches(&mut watches).await.unwrap();
  let active = hub.watches.lock().unwrap();
  assert_eq!(active.len(), 1);
  assert_eq!(active[0].1.signer_key, b);
  assert_eq!(active[0].1.since, NOW + 10);
}

#[test]
fn snapshot_rejects_stale_generation_and_drops_known_on_logout_or_block() {
  let snapshot = SessionSnapshot::default();
  let signer = Keys::generate().public_key();
  let client = Keys::generate().public_key();
  let record = |state, generation| ClientSession {
    signer_key: Hex32::from_bytes(signer.as_bytes()),
    client_key: Hex32::from_bytes(client.as_bytes()),
    state,
    generation,
    updated_at: NOW,
    updated_by: Hex32::from_bytes(&[4; 32]),
  };
  snapshot.apply(&record(ClientState::Known, 1));
  assert!(snapshot.is_known(&signer, &client));
  assert!(!snapshot.is_known(&Keys::generate().public_key(), &client));
  snapshot.apply(&record(ClientState::LoggedOut, 2));
  snapshot.apply(&record(ClientState::Known, 1));
  assert!(!snapshot.is_known(&signer, &client));
  snapshot.apply(&record(ClientState::Known, 3));
  snapshot.apply(&record(ClientState::Blocked, 4));
  snapshot.apply(&record(ClientState::Known, 3));
  assert!(!snapshot.is_known(&signer, &client));
}

/// The relay lets in an app that logged out, but not one that never had a session.
#[test]
fn snapshot_tells_a_logged_out_app_from_one_without_a_row() {
  let snapshot = SessionSnapshot::default();
  let signer = Keys::generate().public_key();
  let client = Keys::generate().public_key();
  let logged_out = |generation| ClientSession {
    signer_key: Hex32::from_bytes(signer.as_bytes()),
    client_key: Hex32::from_bytes(client.as_bytes()),
    state: ClientState::LoggedOut,
    generation,
    updated_at: NOW,
    updated_by: Hex32::from_bytes(&[4; 32]),
  };
  // What `change_session` answers when a device ends a session that does not exist.
  snapshot.apply(&logged_out(0));
  assert_eq!(snapshot.state(&signer, &client), None);
  snapshot.apply(&logged_out(2));
  assert_eq!(
    snapshot.state(&signer, &client),
    Some(ClientState::LoggedOut)
  );
  snapshot.remove(&[(signer.to_bytes(), client.to_bytes())]);
  assert_eq!(snapshot.state(&signer, &client), None);
}

#[tokio::test]
async fn known_snapshot_reloads_only_approved_clients_after_restart() {
  let files = Files::new();
  let store = files.store();
  let signer = Keys::generate().public_key();
  let other = Keys::generate().public_key();
  let approved = Keys::generate().public_key();
  let logged_out = Keys::generate().public_key();
  let blocked = Keys::generate().public_key();
  files.account(ACCOUNT, signer);
  files.account([9; 32], other);
  files.subscribe([4; 32]);
  files.client_session(signer, approved, "known");
  files.client_session(signer, logged_out, "logged_out");
  files.client_session(signer, blocked, "blocked");
  drop(store);
  let store = files.store();
  let snapshot = store.known_clients();
  assert!(snapshot.is_known(&signer, &approved));
  assert!(!snapshot.is_known(&signer, &logged_out));
  assert!(!snapshot.is_known(&signer, &blocked));
  assert!(!snapshot.is_known(&other, &approved));
}

#[tokio::test]
async fn apps_of_an_account_that_was_closed_at_the_start_are_connected_once_it_opens() {
  let files = Files::new();
  let store = files.store();
  let signer = Keys::generate().public_key();
  let app = Keys::generate().public_key();
  files.account(ACCOUNT, signer);
  files.subscribe([4; 32]);
  files.client_session(signer, app, "known");
  drop(store);
  // A log repair that is not settled keeps the account closed.
  let local = Connection::open(files.0.join("data/local.db")).unwrap();
  local
    .execute(
      "INSERT INTO log_repair_publish_intents (account_id, operation, payload)
       VALUES (?1, ?1, X'00')",
      [ACCOUNT],
    )
    .unwrap();
  let store = files.store();
  let closed: [Id; 0] = [];
  assert_eq!(store.relay_signers().await.unwrap(), closed);
  local
    .execute("DELETE FROM log_repair_publish_intents", [])
    .unwrap();
  assert_eq!(store.relay_signers().await.unwrap(), [signer.to_bytes()]);
  assert!(store.known_clients().is_known(&signer, &app));
}

#[tokio::test]
async fn relay_origin_limit_rejects_accumulation_without_replacing_recorded_origins() {
  let files = Files::new();
  let store = files.store();
  let b = Keys::generate().public_key();
  files.account(ACCOUNT, b);
  let clock = Arc::new(TestClock(AtomicU64::new(NOW)));
  let runtime = service(store, clock, Arc::default(), Arc::default());
  let request = event(&Keys::generate(), b, NOW, "many relay observations");
  runtime
    .save_request(b, &request, &RelayRef::BuiltIn)
    .await
    .unwrap();
  for id in 0..16 {
    let origin = RelayRef::External(format!("wss://relay{id}.example/relay"));
    runtime.save_request(b, &request, &origin).await.unwrap();
    runtime.save_request(b, &request, &origin).await.unwrap();
  }
  assert!(matches!(
    runtime
      .save_request(b, &request, &RelayRef::External(EXTERNAL.into()))
      .await,
    Err(JobError::Invalid)
  ));
  let raw: Vec<u8> = files
    .db()
    .query_row("SELECT request FROM jobs", [], |r| r.get(0))
    .unwrap();
  let written: Nip46Request = serde_json::from_slice(&raw).unwrap();
  assert_eq!(written.relays.len(), 17);
  assert!(written.relays.iter().any(|url| url == BUILT_IN));
  assert!(!written.relays.iter().any(|url| url == EXTERNAL));
}

type RelaySocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn connect_relay(router: Router) -> (RelaySocket, JoinHandle<()>) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let server = tokio::spawn(async move {
    axum::serve(
      listener,
      router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .unwrap();
  });
  let (socket, _) = connect_async(format!("ws://{addr}/relay")).await.unwrap();
  (socket, server)
}

#[tokio::test]
async fn production_router_returns_ok_false_after_64_queued_requests() {
  let files = Files::new();
  let store = files.store();
  let first_signer = Keys::generate().public_key();
  files.account(ACCOUNT, first_signer);
  files.subscribe([4; 32]);
  let clients: Vec<_> = (0_u8..8)
    .map(|n| {
      let signer = if n == 0 {
        first_signer
      } else {
        let signer = Keys::generate().public_key();
        files.account([n + 1; 32], signer);
        signer
      };
      let client = Keys::generate();
      files.client_session(signer, client.public_key(), "known");
      (signer, client)
    })
    .collect();
  drop(store);
  let store = files.store();
  let (ready, router) = oneshot::channel();
  let (release, parked) = std::sync::mpsc::channel::<()>();
  // Park the current-thread runtime immediately after start returns, before
  // the consumer polls the receiver. The router runs on the test runtime.
  let worker = std::thread::spawn(move || {
    let runtime = tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .unwrap();
    let config = RelayConfig {
      messages_per_second: 128,
      signer_requests_per_second: 128,
      ..RelayConfig::default()
    };
    let (router, _relays, _intake) = runtime
      .block_on(start(
        store,
        Arc::new(SystemClock),
        Arc::new(Push::default()),
        config,
        BUILT_IN.into(),
      ))
      .unwrap();
    ready.send(router).unwrap();
    let _ = parked.recv();
  });
  let (mut socket, server) = connect_relay(router.await.unwrap()).await;
  let now = SystemClock.now();
  for (signer, client) in &clients {
    for n in 0..8 {
      let event = event(client, *signer, now, &format!("queued {n}"));
      assert_eq!(
        publish_to_relay(&mut socket, &event).await,
        json!(["OK", event.id, true, ""])
      );
    }
  }
  let overflow = event(&clients[0].1, first_signer, now, "overflow");
  assert_eq!(
    publish_to_relay(&mut socket, &overflow).await,
    json!([
      "OK",
      overflow.id,
      false,
      "rate-limited: signer request queue is full"
    ])
  );
  assert_eq!(files.jobs(), 0);
  server.abort();
  drop(release);
  worker.join().unwrap();
}

async fn publish_to_relay(socket: &mut RelaySocket, event: &Event) -> Value {
  socket
    .send(Message::text(json!(["EVENT", event]).to_string()))
    .await
    .unwrap();
  let wire = time::timeout(Duration::from_secs(3), socket.next())
    .await
    .unwrap()
    .unwrap()
    .unwrap();
  serde_json::from_str(&wire.into_text().unwrap()).unwrap()
}

#[tokio::test]
async fn production_router_delivers_built_in_requests_and_publishes_to_subscriber() {
  let files = Files::new();
  let store = files.store();
  let signer = Keys::generate();
  let b = signer.public_key();
  let c = Keys::generate();
  files.account(ACCOUNT, b);
  files.subscribe([4; 32]);
  files.client_session(b, c.public_key(), "known");
  drop(store);
  let store = files.store();
  let sender = Arc::new(Push::default());
  let (router, _relays, runtime) = start(
    store,
    Arc::new(SystemClock),
    sender.clone(),
    RelayConfig::default(),
    BUILT_IN.into(),
  )
  .await
  .unwrap();
  let (mut socket, server) = connect_relay(router).await;
  socket
    .send(Message::text(
      json!(["REQ", "responses", {"#p": [c.public_key()]}]).to_string(),
    ))
    .await
    .unwrap();
  let eose: Value =
    serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
  assert_eq!(eose, json!(["EOSE", "responses"]));
  let now = SystemClock.now();
  let requests: Vec<_> = (1..=4)
    .map(|n| event(&c, b, now, &format!("built-in request {n}")))
    .collect();
  for request in &requests {
    socket
      .send(Message::text(json!(["EVENT", request]).to_string()))
      .await
      .unwrap();
  }
  for request in &requests {
    let ok = time::timeout(Duration::from_secs(3), socket.next())
      .await
      .unwrap()
      .unwrap()
      .unwrap();
    let ok: Value = serde_json::from_str(&ok.into_text().unwrap()).unwrap();
    assert_eq!(ok, json!(["OK", request.id, true, ""]));
  }
  time::timeout(Duration::from_secs(3), async {
    while sender.seen.lock().unwrap().len() < requests.len() {
      time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await
  .unwrap();
  assert_eq!(files.jobs(), 4);
  let response = event(&signer, c.public_key(), now, "built-in response");
  files.response(&response, now + 720, &[BUILT_IN]);
  let wire = time::timeout(Duration::from_secs(3), socket.next())
    .await
    .unwrap()
    .unwrap()
    .unwrap();
  let wire: Value = serde_json::from_str(&wire.into_text().unwrap()).unwrap();
  assert_eq!(wire, json!(["EVENT", "responses", response]));
  runtime.abort();
  server.abort();
}
