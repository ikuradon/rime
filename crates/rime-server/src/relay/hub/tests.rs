use std::{
  collections::{BTreeMap, BTreeSet},
  future::Future,
  net::SocketAddr,
  sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
  },
  time::Duration,
};

use futures_util::{FutureExt as _, SinkExt as _, StreamExt as _};
use nostr::prelude::{EventBuilder, FinalizeEvent as _, Keys, Tag, Timestamp};
use rcgen::{CertifiedKey, generate_simple_self_signed};
use rime_api::ClientState;
use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
use serde_json::{Value, json};
use tokio::{
  io::{AsyncRead, AsyncWrite},
  net::{TcpListener, TcpStream},
  task::JoinHandle,
  time::timeout,
};
use tokio_rustls::{TlsAcceptor, server::TlsStream};
use tokio_tungstenite::{WebSocketStream, accept_async, client_async, tungstenite::Message};

use crate::ports::{RelayHub as _, inbox};

use super::*;
use crate::relay::{RelayPolicy, ticket::TICKET_SECONDS};

#[derive(Default)]
struct Connected {
  everyone: AtomicBool,
  clients: Mutex<BTreeSet<PublicKey>>,
  /// The records of all others. Without it they count as logged out, so that they are let in.
  others: Mutex<Option<BTreeMap<PublicKey, ClientState>>>,
}

impl KnownClients for Connected {
  fn state(&self, _: &PublicKey, client: &PublicKey) -> Option<ClientState> {
    if self.everyone.load(Ordering::Relaxed) || self.clients.lock().unwrap().contains(client) {
      return Some(ClientState::Known);
    }
    match &*self.others.lock().unwrap() {
      Some(records) => records.get(client).copied(),
      None => Some(ClientState::LoggedOut),
    }
  }
}

struct Fixture {
  hub: RelayHub,
  connected: Arc<Connected>,
  requests: crate::ports::Inbox,
  tls: TlsAcceptor,
  listeners: Vec<TcpListener>,
}

impl Fixture {
  fn new(capacity: usize) -> Self {
    Self::with_config(capacity, RelayConfig::default())
  }

  fn with_config(capacity: usize, config: RelayConfig) -> Self {
    Self::with_destinations(capacity, config, Vec::new())
  }

  fn with_destinations(capacity: usize, mut config: RelayConfig, extra: Vec<String>) -> Self {
    let (sender, requests) = inbox(capacity);
    config.policy = RelayPolicy::SignersOnly;
    let listeners: Vec<_> = (0..3)
      .map(|_| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        TcpListener::from_std(listener).unwrap()
      })
      .collect();
    let policy = RelayDestinationPolicy::new(
      listeners
        .iter()
        .map(|listener| listener.local_addr().unwrap().to_string())
        .chain(extra),
      false,
    );
    let connected = Arc::new(Connected::default());
    let mut hub = RelayHub::new(config, policy, sender, connected.clone(), Arc::default()).unwrap();
    let CertifiedKey { cert, signing_key } =
      generate_simple_self_signed(vec!["127.0.0.1".to_owned()]).unwrap();
    let cert = cert.der().clone();
    hub.pool.use_test_root(cert.clone());
    let tls_config =
      ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
          vec![cert],
          PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )
        .unwrap();
    Self {
      hub,
      connected,
      requests,
      tls: TlsAcceptor::from(Arc::new(tls_config)),
      listeners,
    }
  }

  async fn built_in(&self) -> (WebSocketStream<TcpStream>, JoinHandle<()>) {
    self.built_in_at("").await
  }

  async fn built_in_at(&self, query: &str) -> (WebSocketStream<TcpStream>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let service = self
      .hub
      .router()
      .into_make_service_with_connect_info::<SocketAddr>();
    let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (client, _) = client_async(format!("ws://{addr}/relay{query}"), tcp)
      .await
      .unwrap();
    (client, server)
  }

  fn external(&mut self) -> (String, JoinHandle<WebSocketStream<TlsStream<TcpStream>>>) {
    let listener = self.listeners.pop().unwrap();
    let url = format!("wss://{}", listener.local_addr().unwrap());
    let tls = self.tls.clone();
    let socket = tokio::spawn(async move {
      let (tcp, _) = listener.accept().await.unwrap();
      let tls = tls.accept(tcp).await.unwrap();
      accept_async(tls).await.unwrap()
    });
    (url, socket)
  }
}

async fn deadline<T>(future: impl Future<Output = T>) -> T {
  timeout(Duration::from_secs(3), future).await.unwrap()
}

async fn send<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, value: Value) {
  deadline(socket.send(Message::text(value.to_string())))
    .await
    .unwrap();
}

async fn recv<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>) -> Value {
  let message = deadline(socket.next()).await.unwrap().unwrap();
  serde_json::from_str(&message.into_text().unwrap()).unwrap()
}

fn watch(signer_key: PublicKey, external_relays: Vec<String>, since: u64) -> Watch {
  Watch {
    signer_key,
    external_relays,
    since,
  }
}

fn event(author: &Keys, recipient: PublicKey, content: &str) -> Arc<Event> {
  event_of(author, recipient, content, Timestamp::now().as_secs())
}

fn event_of(author: &Keys, recipient: PublicKey, content: &str, created_at: u64) -> Arc<Event> {
  Arc::new(
    EventBuilder::new(Kind::NostrConnect, content)
      .tag(Tag::public_key(recipient))
      .custom_created_at(Timestamp::from_secs(created_at))
      .finalize(author)
      .unwrap(),
  )
}

fn ready(url: &str, ready: bool) -> WatchOutcome {
  WatchOutcome {
    relay: RelayRef::External(url.to_owned()),
    ready,
  }
}

#[tokio::test]
async fn external_first_completion_reaches_built_in_subscriber() {
  let mut fixture = Fixture::new(64);
  let (local, server) = fixture.built_in().await;
  let (url, remote) = fixture.external();
  crate::nip46::tests::exercise_external_first_completion(
    Arc::new(fixture.hub),
    fixture.requests,
    local,
    &url,
    remote,
  )
  .await;
  server.abort();
}

#[tokio::test]
async fn switch_keeps_old_and_sibling_routes_until_the_answer_and_promotes_only_ready_relays() {
  let down = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let address = down.local_addr().unwrap();
  let mut fixture =
    Fixture::with_destinations(64, RelayConfig::default(), vec![address.to_string()]);
  let old = fixture.external();
  let other = fixture.external();
  let candidate = fixture.external();
  drop(down);
  fixture.connected.everyone.store(true, Ordering::Relaxed);
  crate::nip46::tests::exercise_switch(
    Arc::new(fixture.hub),
    fixture.requests,
    old,
    other,
    candidate,
    &format!("wss://{address}"),
  )
  .await;
}

#[tokio::test]
async fn outbound_first_response_reaches_client_on_the_prepared_local_tls_relay() {
  let down = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let address = down.local_addr().unwrap();
  let mut fixture =
    Fixture::with_destinations(64, RelayConfig::default(), vec![address.to_string()]);
  let target = fixture.external();
  drop(down);
  crate::nip46::tests::exercise_outbound(
    Arc::new(fixture.hub),
    target,
    &format!("wss://{address}"),
  )
  .await;
}

#[tokio::test]
async fn a_publish_can_open_its_own_connection_and_outlives_its_result_receiver() {
  let mut fixture = Fixture::new(8);
  let (url, socket) = fixture.external();
  let response = event(
    &Keys::generate(),
    Keys::generate().public_key(),
    "outbox retry",
  );
  let outcome = fixture
    .hub
    .publish(response.clone(), vec![RelayRef::External(url)]);
  drop(outcome);
  let mut remote = deadline(socket).await.unwrap();
  assert_eq!(recv(&mut remote).await, json!(["EVENT", &*response]));
  send(&mut remote, json!(["OK", response.id, true, ""])).await;
}

async fn accept_subscribed_relay(
  listener: &TcpListener,
  tls: &TlsAcceptor,
) -> WebSocketStream<TlsStream<TcpStream>> {
  let (tcp, _) = deadline(listener.accept()).await.unwrap();
  let tls = deadline(tls.accept(tcp)).await.unwrap();
  let mut socket = deadline(accept_async(tls)).await.unwrap();
  let req = recv(&mut socket).await;
  assert_eq!(req[0], "REQ");
  send(&mut socket, json!(["EOSE", req[1]])).await;
  socket
}

#[tokio::test]
async fn last_watch_removed_after_stability_resets_reconnect_delay() {
  let mut fixture = Fixture::new(8);
  let listener = fixture.listeners.pop().unwrap();
  let url = format!("wss://{}", listener.local_addr().unwrap());
  let watch = watch(Keys::generate().public_key(), vec![url.clone()], 0);
  tokio::time::pause();
  // Keep the virtual clock fixed during TCP and TLS I/O.
  let (done, barrier) = std::sync::mpsc::channel();
  let hold_clock =
    tokio::task::spawn_blocking(move || barrier.recv_timeout(Duration::from_secs(10)));

  let (original, _) = fixture.hub.watch(watch.clone());
  for seconds in [7, 13, 26] {
    // Fail three TLS handshakes so the eventual socket owns a reservation
    // beyond the 30 seconds needed to become stable.
    drop(deadline(listener.accept()).await.unwrap());
    tokio::time::advance(Duration::from_secs(seconds)).await;
  }
  let mut remote = Box::pin(accept_subscribed_relay(&listener, &fixture.tls)).await;
  // Prepare again on the same peer after the initial preparation window has
  // elapsed and the recovered socket has received its EOSE.
  let (stable, prepared) = fixture.hub.watch(watch.clone());
  fixture.hub.unwatch(original);
  assert_eq!(deadline(prepared).await.unwrap()[1], ready(&url, true));

  tokio::time::advance(Duration::from_secs(30)).await;
  let renewed_at = Instant::now();
  fixture.hub.unwatch(stable);
  let (_, prepared) = fixture.hub.watch(watch);
  let mut renewed = Box::pin(accept_subscribed_relay(&listener, &fixture.tls)).await;
  assert_eq!(Instant::now(), renewed_at);
  assert_eq!(deadline(prepared).await.unwrap()[1], ready(&url, true));

  // The only previous watch was released and its socket closed.
  deadline(async {
    while let Some(Ok(frame)) = remote.next().await {
      if frame.is_close() {
        break;
      }
    }
  })
  .await;
  renewed.close(None).await.unwrap();
  drop(renewed);
  tokio::time::advance(Duration::from_millis(4_999)).await;
  assert!(listener.accept().now_or_never().is_none());
  tokio::time::advance(Duration::from_millis(1_252)).await;
  let _ = deadline(listener.accept()).await.unwrap();
  assert_eq!(Instant::now(), renewed_at + Duration::from_millis(6_251));

  done.send(()).unwrap();
  hold_clock.await.unwrap().unwrap();
}

#[tokio::test]
async fn large_forwarded_events_do_not_interrupt_other_signers_on_the_same_socket() {
  let mut fixture = Fixture::new(8);
  let (url, socket) = fixture.external();
  let a = Keys::generate().public_key();
  let b = Keys::generate().public_key();
  let since = Timestamp::now().as_secs();
  let (_, watch_a) = fixture.hub.watch(watch(a, vec![url.clone()], since));
  let (_, watch_b) = fixture.hub.watch(watch(b, vec![url.clone()], since));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  let mut signers = [a, b];
  signers.sort();
  assert_eq!(req[2]["#p"], json!(signers));
  let sub = req[1].clone();
  send(&mut remote, json!(["EOSE", sub])).await;
  for ready_rx in [watch_a, watch_b] {
    assert_eq!(deadline(ready_rx).await.unwrap()[1], ready(&url, true));
  }

  let author = Keys::generate();
  let base = serde_json::to_string(&*event(&author, a, ""))
    .unwrap()
    .len();
  let limit = fixture.hub.relay.config.max_message_bytes;
  let fits = event(&author, a, &"x".repeat(limit - base - 1));
  let forwarded = json!(["EVENT", sub, &*fits]);
  assert!(forwarded.to_string().len() > limit);
  send(&mut remote, forwarded).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    fits.id
  );

  let exceeds = event(&author, a, &"y".repeat(limit - base + 1));
  send(&mut remote, json!(["EVENT", sub, &*exceeds])).await;
  let over_mib = event(&author, a, &"z".repeat(1024 * 1024));
  let forwarded = json!(["EVENT", sub, &*over_mib]);
  assert!(forwarded.to_string().len() > 1024 * 1024);
  send(&mut remote, forwarded).await;
  let follows = event(&Keys::generate(), b, "same external socket");
  send(&mut remote, json!(["EVENT", sub, &*follows])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    follows.id
  );
  assert_eq!(
    fixture
      .hub
      .relay
      .oversized_external_events
      .load(Ordering::Relaxed),
    2
  );
}

#[tokio::test]
async fn twenty_first_signer_shares_one_subscription_and_receives_events() {
  let mut fixture = Fixture::new(64);
  let (url, socket) = fixture.external();
  let signers: Vec<_> = (0..21).map(|_| Keys::generate().public_key()).collect();
  let mut waits = Vec::new();
  for signer in &signers {
    waits.push(fixture.hub.watch(watch(*signer, vec![url.clone()], 0)).1);
  }
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  assert_eq!(req[0], "REQ");
  assert_eq!(req[2]["#p"].as_array().unwrap().len(), 21);
  assert!(
    req[2]["#p"]
      .as_array()
      .unwrap()
      .contains(&json!(signers[20]))
  );
  send(&mut remote, json!(["EOSE", req[1]])).await;
  for wait in waits {
    assert_eq!(deadline(wait).await.unwrap()[1], ready(&url, true));
  }
  let last = event(&Keys::generate(), signers[20], "signer 21");
  send(&mut remote, json!(["EVENT", req[1], &*last])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    last.id
  );
}

#[tokio::test]
async fn subscription_batches_split_at_sixty_four_and_keep_one_replacement_slot() {
  let mut fixture = Fixture::new(64);
  let (url, socket) = fixture.external();
  let since = Timestamp::now().as_secs();
  let keys: Vec<_> = (0..1217).map(|_| Keys::generate().public_key()).collect();
  let mut watches = Vec::new();
  for &key in &keys[..1216] {
    watches.push(fixture.hub.watch(watch(key, vec![url.clone()], since)));
  }
  let (_, overflow) = fixture
    .hub
    .watch(watch(keys[1216], vec![url.clone()], since));
  assert_eq!(deadline(overflow).await.unwrap()[1], ready(&url, false));
  let mut remote = deadline(socket).await.unwrap();
  let mut subscriptions = HashMap::new();
  for (batch, keys) in keys[..1216].as_chunks::<64>().0.iter().enumerate() {
    let req = recv(&mut remote).await;
    assert_eq!(req[0], "REQ");
    let mut keys = keys.to_vec();
    keys.sort();
    assert_eq!(req[2]["#p"], json!(keys), "batch {batch}");
    subscriptions.insert(batch, req[1].clone());
    send(&mut remote, json!(["EOSE", req[1]])).await;
  }
  assert_eq!(subscriptions.len(), 19);
  let removed = watches.remove(0);
  fixture.hub.unwatch(removed.0);
  let (_, replacement) = fixture
    .hub
    .watch(watch(keys[1216], vec![url.clone()], since));
  let req = recv(&mut remote).await;
  assert_eq!(req[0], "REQ");
  let signers = req[2]["#p"].as_array().unwrap();
  assert_eq!(signers.len(), 64);
  assert!(!signers.contains(&json!(keys[0])));
  assert!(signers.contains(&json!(keys[1216])));
  assert_eq!(recv(&mut remote).await, json!(["CLOSE", subscriptions[&0]]));
  send(&mut remote, json!(["EOSE", req[1]])).await;
  assert_eq!(deadline(replacement).await.unwrap()[1], ready(&url, true));

  for (id, _) in watches.into_iter().take(63) {
    fixture.hub.unwatch(id);
  }
  let key = Keys::generate();
  let response = event(
    &key,
    keys[1216],
    "membership removal leaves the remaining REQ alone",
  );
  let published = fixture
    .hub
    .publish(response.clone(), vec![RelayRef::External(url.clone())]);
  assert_eq!(recv(&mut remote).await, json!(["EVENT", &*response]));
  send(&mut remote, json!(["OK", response.id, true, ""])).await;
  assert!(deadline(published).await.unwrap()[0].accepted);
  assert!(
    timeout(Duration::from_millis(350), remote.next())
      .await
      .is_err()
  );

  send(&mut remote, json!(["CLOSED", req[1], "blocked"])).await;
  // A publish reply on the same socket confirms the CLOSED was processed.
  let barrier = event(&key, keys[1216], "after CLOSED");
  let outcome = fixture
    .hub
    .publish(barrier.clone(), vec![RelayRef::External(url.clone())]);
  assert_eq!(recv(&mut remote).await, json!(["EVENT", &*barrier]));
  send(&mut remote, json!(["OK", barrier.id, true, ""])).await;
  assert!(deadline(outcome).await.unwrap()[0].accepted);
  let last = Keys::generate().public_key();
  let (_, expedited) = fixture.hub.watch(watch(last, vec![url.clone()], since));
  let req = recv(&mut remote).await;
  assert_eq!(req[0], "REQ");
  let signers = req[2]["#p"].as_array().unwrap();
  assert_eq!(signers.len(), 2);
  assert!(signers.contains(&json!(last)));
  send(&mut remote, json!(["EOSE", req[1]])).await;
  assert_eq!(deadline(expedited).await.unwrap()[1], ready(&url, true));
}

#[tokio::test]
async fn a_new_signer_subscribes_while_another_batch_waits_to_retry() {
  let mut fixture = Fixture::new(64);
  let (url, socket) = fixture.external();
  let a = Keys::generate().public_key();
  let b = Keys::generate().public_key();
  let (_, first) = fixture.hub.watch(watch(a, vec![url.clone()], 0));
  let mut remote = deadline(socket).await.unwrap();
  let blocked = recv(&mut remote).await;
  send(&mut remote, json!(["CLOSED", blocked[1], "blocked"])).await;
  assert_eq!(deadline(first).await.unwrap()[1], ready(&url, false));
  let (_, second) = fixture.hub.watch(watch(b, vec![url.clone()], 0));
  let new = recv(&mut remote).await;
  assert_eq!(new[0], "REQ");
  assert_eq!(new[2]["#p"], json!([b]));
  send(&mut remote, json!(["EOSE", new[1]])).await;
  assert_eq!(deadline(second).await.unwrap()[1], ready(&url, true));
}

#[tokio::test]
async fn replacement_req_precedes_close_and_accepts_in_flight_events_from_the_old_id() {
  let mut fixture = Fixture::new(64);
  let (url, socket) = fixture.external();
  let b = Keys::generate().public_key();
  let since = Timestamp::now().as_secs();
  let (_, original) = fixture.hub.watch(watch(b, vec![url.clone()], since));
  let mut remote = deadline(socket).await.unwrap();
  let old = recv(&mut remote).await;
  send(&mut remote, json!(["EOSE", old[1]])).await;
  assert_eq!(deadline(original).await.unwrap()[1], ready(&url, true));

  let (_, replaced) = fixture.hub.watch(watch(b, vec![url.clone()], since - 60));
  let new = recv(&mut remote).await;
  assert_eq!(new[0], "REQ");
  assert_ne!(new[1], old[1]);
  assert_eq!(new[2]["since"], since - 60);
  assert_eq!(recv(&mut remote).await, json!(["CLOSE", old[1]]));
  let client = Keys::generate();
  let in_flight = event(&client, b, "queued by the relay before replacement");
  send(&mut remote, json!(["EVENT", old[1], &*in_flight])).await;
  send(&mut remote, json!(["EOSE", new[1]])).await;
  assert_eq!(deadline(replaced).await.unwrap()[1], ready(&url, true));
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    in_flight.id
  );
  let after = event(&client, b, "new subscription");
  send(&mut remote, json!(["EVENT", new[1], &*after])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    after.id
  );
}

#[tokio::test]
async fn an_external_event_flood_leaves_other_signers_and_publish_replies_eligible() {
  let mut fixture = Fixture::with_config(
    64,
    RelayConfig {
      messages_per_second: 1,
      ..RelayConfig::default()
    },
  );
  let (url, socket) = fixture.external();
  let signer = Keys::generate();
  let other = Keys::generate().public_key();
  let author = Keys::generate();
  fixture
    .hub
    .watch(watch(signer.public_key(), vec![url.clone()], 0));
  fixture.hub.watch(watch(other, vec![url.clone()], 0));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  assert_eq!(req[2]["#p"].as_array().unwrap().len(), 2);
  send(&mut remote, json!(["EOSE", req[1]])).await;
  let response = event(&signer, author.public_key(), "response");
  let outcome = fixture
    .hub
    .publish(response.clone(), vec![RelayRef::External(url)]);
  assert_eq!(recv(&mut remote).await, json!(["EVENT", &*response]));
  let first = event(&author, signer.public_key(), "first");
  send(&mut remote, json!(["EVENT", req[1], &*first])).await;
  for index in 0..20 {
    let excess = event(&author, signer.public_key(), &format!("over rate {index}"));
    send(&mut remote, json!(["EVENT", req[1], &*excess])).await;
  }
  let pairing = event(&Keys::generate(), other, "independent pairing");
  send(&mut remote, json!(["EVENT", req[1], &*pairing])).await;
  send(&mut remote, json!(["OK", response.id, true, ""])).await;
  assert!(deadline(outcome).await.unwrap()[0].accepted);
  assert_eq!(fixture.requests.try_recv().unwrap().event.id, first.id);
  assert_eq!(fixture.requests.try_recv().unwrap().event.id, pairing.id);
  assert!(fixture.requests.try_recv().is_err());
}

/// The apps of one signer, and the addresses they can have.
struct Door {
  fixture: Fixture,
  signer: PublicKey,
  connected: Keys,
  logged_out: Keys,
  blocked: Keys,
  valid: String,
  /// The plain address, and those with a ticket that is old, for another signer, changed or broken.
  others: Vec<String>,
}

impl Door {
  fn new(at_once: u32) -> Self {
    let config = RelayConfig {
      new_connections_per_source_per_second: 32,
      signer_requests_per_second: 64,
      signer_requests_unconnected_at_once: at_once,
      ..RelayConfig::default()
    };
    let fixture = Fixture::with_config(64, config);
    let tickets = &fixture.hub.relay.tickets;
    tickets.set_key(&[7; 32]).unwrap();
    let signer = Keys::generate().public_key();
    let now = Timestamp::now().as_secs();
    let ticket = |signer: PublicKey, now| {
      let ticket = tickets.issue(signer.as_bytes(), now).unwrap();
      format!("?t={}", ticket.as_str())
    };
    let valid = ticket(signer, now);
    let others = vec![
      String::new(),
      ticket(signer, now - TICKET_SECONDS),
      ticket(Keys::generate().public_key(), now),
      // Its end is much later than the server ever wrote.
      valid.replacen("?t=00", "?t=0f", 1),
      format!("{valid}0"),
      "?t=".to_owned(),
    ];
    let [connected, logged_out, blocked] = std::array::from_fn(|_| Keys::generate());
    let state = &fixture.connected;
    state.clients.lock().unwrap().insert(connected.public_key());
    *state.others.lock().unwrap() = Some(BTreeMap::from([
      (logged_out.public_key(), ClientState::LoggedOut),
      (blocked.public_key(), ClientState::Blocked),
    ]));
    Self {
      fixture,
      signer,
      connected,
      logged_out,
      blocked,
      valid,
      others,
    }
  }

  /// The answer of the relay. Checks that only an accepted request goes on to the devices.
  async fn ask<S: AsyncRead + AsyncWrite + Unpin>(
    &mut self,
    socket: &mut WebSocketStream<S>,
    app: &Keys,
    content: &str,
  ) -> Result<(), String> {
    let request = event(app, self.signer, content);
    self.show(socket, request).await
  }

  /// Like `ask`, for a request that is already signed.
  async fn show<S: AsyncRead + AsyncWrite + Unpin>(
    &mut self,
    socket: &mut WebSocketStream<S>,
    request: Arc<Event>,
  ) -> Result<(), String> {
    send(socket, json!(["EVENT", &*request])).await;
    let reply = recv(socket).await;
    let passed = self
      .fixture
      .requests
      .try_recv()
      .map(|passed| passed.event.id);
    if reply[2] == true {
      assert_eq!(passed.unwrap(), request.id);
      return Ok(());
    }
    assert!(passed.is_err());
    Err(reply[3].as_str().unwrap().to_owned())
  }
}

const REFUSED: &str =
  "restricted: this app is not connected to the signer; connect it again with a new link from Rime";
const TOO_MANY: &str =
  "rate-limited: too many requests from apps that are not connected to this signer";

/// An app can keep the address of its bunker URI for years. Then the ticket in it is old, and the app
/// must fare as with the plain address.
#[tokio::test]
async fn only_a_valid_ticket_lets_a_stranger_ring_and_it_changes_nothing_for_anybody_else() {
  let mut door = Door::new(1_000);
  door.fixture.hub.watch(watch(
    door.signer,
    Vec::new(),
    Timestamp::now().as_secs() - 60,
  ));
  let apps = [&door.connected, &door.logged_out, &door.blocked].map(Clone::clone);
  let refused = Err(REFUSED.to_owned());
  let addresses = [vec![door.valid.clone()], door.others.clone()].concat();
  for (index, address) in addresses.iter().enumerate() {
    let (mut socket, server) = door.fixture.built_in_at(address).await;
    let [connected, logged_out, blocked] = &apps;
    for app in [connected, logged_out] {
      let reply = door.ask(&mut socket, app, &index.to_string()).await;
      assert_eq!(reply, Ok(()), "address {index}");
    }
    let reply = door.ask(&mut socket, blocked, &index.to_string()).await;
    assert_eq!(reply, refused, "address {index}");
    let stranger = door.ask(&mut socket, &Keys::generate(), "new").await;
    let expected = if index == 0 { Ok(()) } else { refused.clone() };
    assert_eq!(stranger, expected, "address {index}");
    server.abort();
  }
}

/// Whoever has seen a signed request can send it again later. The answer must not tell how the app stands.
#[tokio::test]
async fn an_old_request_gets_the_same_answer_whatever_the_server_has_on_record_about_the_app() {
  let mut door = Door::new(4);
  door.fixture.hub.watch(watch(door.signer, Vec::new(), 0));
  let old = Timestamp::now().as_secs() - 3_600;
  let (mut socket, server) = door.fixture.built_in().await;
  let apps = [&door.connected, &door.logged_out, &door.blocked].map(Clone::clone);
  let mut answers = BTreeSet::new();
  for app in apps.iter().chain([&Keys::generate()]) {
    let request = event_of(app, door.signer, "seen before", old);
    answers.insert(door.show(&mut socket, request).await.unwrap_err());
  }
  let expected = "invalid: signer request timestamp outside the allowed window";
  assert_eq!(answers, BTreeSet::from([expected.to_owned()]));
  server.abort();
}

#[tokio::test]
async fn ticket_holders_and_logged_out_apps_share_one_allowance_that_strangers_cannot_use_up() {
  let mut door = Door::new(4);
  door.fixture.hub.watch(watch(
    door.signer,
    Vec::new(),
    Timestamp::now().as_secs() - 60,
  ));
  let (mut plain, first) = door.fixture.built_in().await;
  let valid = door.valid.clone();
  let (mut invited, second) = door.fixture.built_in_at(&valid).await;
  for number in 0..8 {
    let reply = door
      .ask(&mut plain, &Keys::generate(), &number.to_string())
      .await;
    assert_eq!(reply, Err(REFUSED.to_owned()));
  }
  let app = Keys::generate();
  let logged_out = door.logged_out.clone();
  for number in ["one", "two", "three"] {
    assert_eq!(door.ask(&mut invited, &app, number).await, Ok(()));
  }
  assert_eq!(door.ask(&mut plain, &logged_out, "one").await, Ok(()));
  let used_up = Err(TOO_MANY.to_owned());
  assert_eq!(door.ask(&mut plain, &logged_out, "two").await, used_up);
  assert_eq!(
    door.ask(&mut invited, &Keys::generate(), "one").await,
    used_up
  );
  let connected = door.connected.clone();
  assert_eq!(door.ask(&mut plain, &connected, "one").await, Ok(()));
  first.abort();
  second.abort();
}

/// Nobody can show a ticket on an outside relay.
#[tokio::test]
async fn from_an_outside_relay_only_apps_with_a_record_are_heard() {
  let mut door = Door::new(1_000);
  let (url, socket) = door.fixture.external();
  door.fixture.hub.watch(watch(door.signer, vec![url], 0));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  send(&mut remote, json!(["EOSE", req[1]])).await;
  let request = |app: &Keys| event(app, door.signer, "outside");
  let heard = [request(&door.logged_out), request(&door.connected)];
  let refused = [request(&Keys::generate()), request(&door.blocked)];
  for request in refused.iter().chain(&heard) {
    send(&mut remote, json!(["EVENT", req[1], &**request])).await;
  }
  for expected in &heard {
    let passed = deadline(door.fixture.requests.recv()).await.unwrap();
    assert_eq!(passed.event.id, expected.id);
  }
}

#[tokio::test]
async fn neither_strangers_nor_replays_on_an_external_relay_take_a_connected_apps_rate() {
  let mut fixture = Fixture::with_config(
    64,
    RelayConfig {
      messages_per_second: 2,
      ..RelayConfig::default()
    },
  );
  let (url, socket) = fixture.external();
  let signer = Keys::generate().public_key();
  let app = Keys::generate();
  fixture
    .connected
    .clients
    .lock()
    .unwrap()
    .insert(app.public_key());
  fixture.hub.watch(watch(signer, vec![url], 0));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  send(&mut remote, json!(["EOSE", req[1]])).await;
  let strangers: Vec<_> = (0..6).map(|_| Keys::generate()).collect();
  let mut requests = Vec::new();
  let old = event(&app, signer, "seen before");
  requests.push(old.clone());
  for index in 0..60 {
    requests.push(event(&strangers[index % 6], signer, &index.to_string()));
    requests.push(old.clone());
  }
  let new = event(&app, signer, "new");
  requests.push(new.clone());
  for request in &requests {
    send(&mut remote, json!(["EVENT", req[1], &**request])).await;
  }
  let mut from_strangers = 0;
  let mut from_app = Vec::new();
  while from_app.len() < 2 {
    let request = deadline(fixture.requests.recv()).await.unwrap();
    if request.event.pubkey == app.public_key() {
      from_app.push(request.event.id);
    } else {
      from_strangers += 1;
    }
  }
  assert_eq!(from_app, [old.id, new.id]);
  assert!((1..=4).contains(&from_strangers), "{from_strangers}");
}

#[tokio::test]
async fn sustained_signature_failures_disconnect_the_external_relay() {
  let mut fixture = Fixture::new(64);
  let (url, socket) = fixture.external();
  let b = Keys::generate().public_key();
  fixture.hub.watch(watch(b, vec![url], 0));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  let author = Keys::generate();
  let valid = event(&author, b, "valid request resets the strike count");
  let forged = {
    let mut forged = json!(&*event(&author, b, "different event ID"));
    forged["sig"] = json!(valid.sig);
    forged
  };
  for _ in 0..2 {
    send(&mut remote, json!(["EVENT", req[1], forged])).await;
  }
  send(&mut remote, json!(["EVENT", req[1], &*valid])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    valid.id
  );
  for _ in 0..3 {
    send(&mut remote, json!(["EVENT", req[1], forged])).await;
  }
  assert!(matches!(
    deadline(remote.next()).await,
    None | Some(Err(_) | Ok(Message::Close(_)))
  ));
  assert!(fixture.requests.try_recv().is_err());
}

#[tokio::test]
async fn hub_connection_budget_spans_external_and_reconnected_builtin_sockets() {
  let mut fixture = Fixture::with_config(
    8,
    RelayConfig {
      messages_per_second: 1_000,
      signer_requests_per_second: 256,
      signer_requests_total_per_second: 2_048,
      signer_replay_capacity: 1_355_776,
      ..RelayConfig::default()
    },
  );
  let signer = Keys::generate().public_key();
  let client = Keys::generate();
  fixture
    .connected
    .clients
    .lock()
    .unwrap()
    .insert(client.public_key());
  let (url, socket) = fixture.external();
  let (_, prepared) =
    fixture
      .hub
      .watch(watch(signer, vec![url.clone()], Timestamp::now().as_secs()));
  let mut remote = deadline(socket).await.unwrap();
  let sub_id = recv(&mut remote).await[1].clone();
  send(&mut remote, json!(["EOSE", sub_id])).await;
  assert_eq!(deadline(prepared).await.unwrap()[1], ready(&url, true));

  let (mut local, server) = fixture.built_in().await;
  // Keep rate-limit time fixed during real socket I/O. The blocking task
  // inhibits auto-advance and times out in real time if an I/O assertion stalls.
  tokio::time::pause();
  let (done, barrier) = std::sync::mpsc::channel();
  let hold_clock =
    tokio::task::spawn_blocking(move || barrier.recv_timeout(Duration::from_secs(10)));
  for index in 0..60 {
    let request = event(&client, signer, &format!("external {index}"));
    send(&mut remote, json!(["EVENT", sub_id, &*request])).await;
    let admitted = deadline(fixture.requests.recv()).await.unwrap();
    assert_eq!(admitted.relay, RelayRef::External(url.clone()));
    assert_eq!(admitted.event.id, request.id);
  }
  for index in 0..60 {
    let request = event(&client, signer, &format!("built-in {index}"));
    send(&mut local, json!(["EVENT", &*request])).await;
    assert_eq!(recv(&mut local).await, json!(["OK", request.id, true, ""]));
    assert_eq!(
      deadline(fixture.requests.recv()).await.unwrap().event.id,
      request.id
    );
  }
  local.close(None).await.unwrap();
  drop(local);
  let (mut reconnected, second_server) = fixture.built_in().await;
  let excess = event(&client, signer, "reject after reconnect");
  send(&mut reconnected, json!(["EVENT", &*excess])).await;
  assert_eq!(
    recv(&mut reconnected).await,
    json!([
      "OK",
      excess.id,
      false,
      "rate-limited: signer-client request rate exceeded"
    ]),
  );

  let rejected = event(&client, signer, "drop external excess");
  send(&mut remote, json!(["EVENT", sub_id, &*rejected])).await;
  let marker = event(
    &Keys::generate(),
    signer,
    "independent client on the same socket",
  );
  send(&mut remote, json!(["EVENT", sub_id, &*marker])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    marker.id
  );
  assert!(matches!(
    fixture.requests.try_recv(),
    Err(mpsc::error::TryRecvError::Empty)
  ));
  tokio::time::advance(Duration::from_millis(500)).await;
  send(&mut reconnected, json!(["EVENT", &*excess])).await;
  assert_eq!(
    recv(&mut reconnected).await,
    json!(["OK", excess.id, true, ""])
  );
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    excess.id
  );
  done.send(()).unwrap();
  hold_clock.await.unwrap().unwrap();
  server.abort();
  second_server.abort();
}

#[tokio::test]
async fn both_relay_routes_share_one_inbox_and_publish_on_their_wire_connections() {
  let mut fixture = Fixture::new(1);
  let signer = Keys::generate();
  let client = Keys::generate();
  let b = signer.public_key();
  let c = client.public_key();
  let (url, socket) = fixture.external();
  let (_, prepared) = fixture
    .hub
    .watch(watch(b, vec![url.clone()], Timestamp::now().as_secs()));
  let mut remote = deadline(socket).await.unwrap();
  let req = recv(&mut remote).await;
  assert_eq!(req[0], "REQ");
  let sub_id = req[1].clone();
  assert_eq!(req[2]["#p"], json!([b]));
  assert_eq!(req[2]["kinds"], json!([24133]));
  send(&mut remote, json!(["EOSE", sub_id])).await;
  assert_eq!(deadline(prepared).await.unwrap()[1], ready(&url, true));

  let (mut local, server) = fixture.built_in().await;
  let first = event(&client, b, "first arrives externally");
  send(&mut remote, json!(["EVENT", sub_id, &*first])).await;
  let request = deadline(fixture.requests.recv()).await.unwrap();
  assert_eq!(request.relay, RelayRef::External(url.clone()));
  assert_eq!(request.event.id, first.id);
  drop(request);
  send(&mut local, json!(["EVENT", &*first])).await;
  assert_eq!(
    recv(&mut local).await,
    json!([
      "OK",
      first.id,
      true,
      "duplicate: signer request already accepted"
    ])
  );

  let second = event(&client, b, "second arrives locally");
  send(&mut local, json!(["EVENT", &*second])).await;
  assert_eq!(recv(&mut local).await, json!(["OK", second.id, true, ""]));
  let third = event(&client, b, "third encounters a full queue");
  send(&mut local, json!(["EVENT", &*third])).await;
  assert_eq!(
    recv(&mut local).await,
    json!([
      "OK",
      third.id,
      false,
      "rate-limited: signer request queue is full"
    ])
  );

  send(&mut remote, json!(["EVENT", sub_id, &*second])).await;
  send(&mut remote, json!(["EVENT", sub_id, &*third])).await;
  send(&mut local, json!(["REQ", "response", {"#p": [c]}])).await;
  assert_eq!(recv(&mut local).await, json!(["EOSE", "response"]));
  let response = event(&signer, c, "response");
  let outcome = fixture.hub.publish(
    response.clone(),
    vec![RelayRef::BuiltIn, RelayRef::External(url.clone())],
  );
  assert_eq!(
    recv(&mut local).await,
    json!(["EVENT", "response", &*response])
  );
  assert_eq!(recv(&mut remote).await, json!(["EVENT", &*response]));
  send(
    &mut remote,
    json!(["OK", response.id, false, "blocked: relay policy"]),
  )
  .await;
  let results = deadline(outcome).await.unwrap();
  assert!(results[0].accepted);
  assert_eq!(
    results[1],
    PublishOutcome {
      relay: RelayRef::External(url),
      accepted: false,
      message: "blocked: relay policy".into(),
    }
  );

  let request = fixture.requests.try_recv().unwrap();
  assert_eq!(request.relay, RelayRef::BuiltIn);
  assert_eq!(request.event.id, second.id);
  drop(request);
  assert!(fixture.requests.try_recv().is_err());
  send(&mut local, json!(["EVENT", &*third])).await;
  assert_eq!(recv(&mut local).await, json!(["OK", third.id, true, ""]));
  assert_eq!(fixture.requests.try_recv().unwrap().event.id, third.id);
  server.abort();
}

#[tokio::test]
async fn overlapping_watches_keep_old_routes_and_report_only_each_watchs_candidates() {
  let mut fixture = Fixture::new(8);
  let b = Keys::generate().public_key();
  let client = Keys::generate();
  let (old_url, old_socket) = fixture.external();
  let since = Timestamp::now().as_secs();
  let (old, active) = fixture.hub.watch(watch(b, vec![old_url.clone()], since));
  let mut old_socket = deadline(old_socket).await.unwrap();
  let old_req = recv(&mut old_socket).await;
  send(&mut old_socket, json!(["EOSE", old_req[1]])).await;
  assert_eq!(deadline(active).await.unwrap()[1], ready(&old_url, true));
  let (overlap, already_ready) = fixture
    .hub
    .watch(watch(b, vec![format!("{old_url}/")], since));
  assert_eq!(
    deadline(already_ready).await.unwrap()[1],
    ready(&old_url, true)
  );

  let (bad_url, bad_socket) = fixture.external();
  let (trial, failed) = fixture.hub.watch(watch(b, vec![bad_url.clone()], since));
  let mut bad_socket = deadline(bad_socket).await.unwrap();
  let bad_req = recv(&mut bad_socket).await;
  send(
    &mut bad_socket,
    json!(["CLOSED", bad_req[1], "blocked: test relay"]),
  )
  .await;
  assert_eq!(
    deadline(failed).await.unwrap()[1..],
    [ready(&bad_url, false)]
  );
  let (retry, mut retried) = fixture.hub.watch(watch(b, vec![bad_url], since));
  assert!(
    timeout(Duration::from_millis(25), &mut retried)
      .await
      .is_err()
  );
  fixture.hub.unwatch(retry);
  fixture.hub.unwatch(trial);
  fixture.hub.unwatch(old);
  let request = event(&client, b, "old route still works");
  send(&mut old_socket, json!(["EVENT", old_req[1], &*request])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    request.id
  );

  let (new_url, new_socket) = fixture.external();
  let (_, partial) = fixture.hub.watch(watch(
    b,
    vec![new_url.clone(), "ws://wrong-scheme.test".into()],
    since,
  ));
  let mut new_socket = deadline(new_socket).await.unwrap();
  let new_req = recv(&mut new_socket).await;
  send(&mut new_socket, json!(["EOSE", new_req[1]])).await;
  assert_eq!(
    deadline(partial).await.unwrap()[1..],
    [
      ready(&new_url, true),
      ready("ws://wrong-scheme.test", false)
    ]
  );
  fixture.hub.unwatch(overlap);
  let request = event(&client, b, "new route works after independent removal");
  send(&mut new_socket, json!(["EVENT", new_req[1], &*request])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    request.id
  );

  let (mut local, server) = fixture.built_in().await;
  fixture.hub.unwatch_key(&b);
  assert!(!fixture.hub.signers.contains(&b));
  let request = event(&client, b, "unwatched");
  send(&mut local, json!(["EVENT", &*request])).await;
  assert_eq!(
    recv(&mut local).await,
    json!([
      "OK",
      request.id,
      false,
      "restricted: only local signer traffic is accepted"
    ])
  );
  server.abort();
}

#[tokio::test]
async fn caps_apply_after_normalization_and_shared_peers_count_once_globally() {
  let (sender, _receiver) = inbox(8);
  let config = RelayConfig {
    max_connections: 64,
    ..RelayConfig::default()
  };
  let policy = RelayDestinationPolicy::new((1..=130).map(|ip| format!("127.0.0.{ip}")), false);
  let hub = RelayHub::new(
    config,
    policy,
    sender,
    Arc::new(Connected::default()),
    Arc::default(),
  )
  .unwrap();
  let b = Keys::generate().public_key();
  let c = Keys::generate().public_key();
  let urls: Vec<_> = (1..20)
    .map(|index| format!("wss://127.0.0.{index}"))
    .collect();
  let (_, too_many) = hub.watch(watch(b, urls[..9].to_vec(), 0));
  assert_eq!(hub.lock().peers.len(), 0);
  assert!(
    deadline(too_many).await.unwrap()[1..]
      .iter()
      .all(|outcome| !outcome.ready)
  );

  let first = hub.watch(watch(b, urls[..8].to_vec(), 0)).0;
  hub.watch(watch(b, urls[8..16].to_vec(), 0));
  let overflow = hub.watch(watch(b, urls[16..17].to_vec(), 0)).0;
  assert_eq!(hub.lock().peers.len(), 16);
  // Inspect allocation without letting the queued connection tasks run.
  assert!(hub.lock().watches[&overflow].relays.is_empty());

  let other = hub
    .watch(watch(
      c,
      vec![format!("{}/", urls[0]), urls[16].clone(), urls[17].clone()],
      0,
    ))
    .0;
  assert_eq!(hub.lock().peers.len(), 18);
  assert_eq!(hub.lock().watches[&other].relays.len(), 3);
  hub.unwatch(first);
  let reuse = hub.watch(watch(b, urls[17..19].to_vec(), 0)).0;
  assert_eq!(hub.lock().watches[&reuse].relays.len(), 2);
}

#[tokio::test]
async fn external_socket_cap_applies_across_paths_and_queries_on_one_host() {
  let (sender, _receiver) = inbox(64);
  let policy = RelayDestinationPolicy::new(["127.0.0.1", "127.0.0.2"], false);
  let hub = RelayHub::new(
    RelayConfig::default(),
    policy,
    sender,
    Arc::new(Connected::default()),
    Arc::default(),
  )
  .unwrap();
  let mut state = hub.lock();
  let accounts: Vec<_> = (0..8).map(|_| Keys::generate().public_key()).collect();
  let mut leases = Vec::new();
  // Inspect allocation without letting queued peer tasks dial.
  for (index, &account) in accounts.iter().enumerate() {
    leases.extend((0..16).filter_map(|path| {
      hub.acquire(
        &mut state,
        account,
        &format!("wss://127.0.0.1/{index}?n={path}"),
      )
    }));
  }
  assert_eq!(leases.len(), 16);
  let other = Keys::generate().public_key();
  assert!(hub.acquire(&mut state, other, "wss://127.0.0.2").is_some());
}

#[tokio::test]
async fn first_routes_stay_available_after_nine_or_more_accounts_request_their_full_quota() {
  let (sender, _receiver) = inbox(64);
  let policy = RelayDestinationPolicy::new((1..=196).map(|ip| format!("127.0.0.{ip}")), false);
  let hub = RelayHub::new(
    RelayConfig::default(),
    policy,
    sender,
    Arc::new(Connected::default()),
    Arc::default(),
  )
  .unwrap();
  let mut state = hub.lock();
  let accounts: Vec<_> = (0..12).map(|_| Keys::generate().public_key()).collect();
  let mut leases = Vec::new();
  // Every destination has a distinct host so only global allocation can refuse it.
  for (index, &account) in accounts.iter().enumerate() {
    let mut routes = (0..16).map(|host| format!("wss://127.0.0.{}", 1 + index * 16 + host));
    assert!(leases.len() < 128);
    leases.push(
      hub
        .acquire(&mut state, account, &routes.next().unwrap())
        .unwrap(),
    );
    leases.extend(routes.filter_map(|url| hub.acquire(&mut state, account, &url)));
    if index == 8 {
      assert_eq!(leases.len(), 99);
    }
  }
  assert_eq!(leases.len(), 102);
  assert!(
    hub
      .acquire(&mut state, accounts[0], "wss://127.0.0.193")
      .is_none()
  );
  let newcomer = Keys::generate().public_key();
  assert!(
    hub
      .acquire(&mut state, newcomer, "wss://127.0.0.194")
      .is_some()
  );
}

#[tokio::test]
async fn switch_at_pool_capacity_fails_the_second_relay_and_keeps_the_old_one() {
  let mut fixture = Fixture::with_destinations(
    64,
    RelayConfig::default(),
    (2..=254).map(|host| format!("127.0.0.{host}")).collect(),
  );
  let old = fixture.external();
  let hub = Arc::new(fixture.hub);
  let mut leases = Vec::new();
  crate::nip46::tests::exercise_saturation(
    hub.clone(),
    fixture.requests,
    old,
    "wss://127.0.0.254",
    |signer| {
      let mut state = hub.lock();
      assert_eq!(state.accounts[&signer].relays.len(), 1);
      for account in 0..12 {
        let key = Keys::generate().public_key();
        leases.extend((0..16).filter_map(|route| {
          hub.acquire(
            &mut state,
            key,
            &format!("wss://127.0.0.{}", 2 + 16 * account + route),
          )
        }));
      }
      assert!(state.peers.len() > 96);
    },
  )
  .await;
}
