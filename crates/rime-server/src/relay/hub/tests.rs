use std::{future::Future, net::SocketAddr, time::Duration};

use futures_util::{SinkExt as _, StreamExt as _};
use nostr::prelude::{EventBuilder, FinalizeEvent as _, Keys, Tag, Timestamp};
use rcgen::{CertifiedKey, generate_simple_self_signed};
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
use crate::relay::RelayPolicy;

struct NoKnown;

impl KnownClients for NoKnown {
  fn is_known(&self, _: &PublicKey, _: &PublicKey) -> bool {
    false
  }
}

struct Fixture {
  hub: RelayHub,
  requests: crate::ports::Inbox,
  tls: TlsAcceptor,
}

impl Fixture {
  fn new(capacity: usize) -> Self {
    let (sender, requests) = inbox(capacity);
    let config = RelayConfig {
      policy: RelayPolicy::SignersOnly,
      ..RelayConfig::default()
    };
    let policy = RelayDestinationPolicy::new(["127.0.0.1"], false);
    let mut hub = RelayHub::new(config, policy, sender, Arc::new(NoKnown)).unwrap();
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
      requests,
      tls: TlsAcceptor::from(Arc::new(tls_config)),
    }
  }

  async fn built_in(&self) -> (WebSocketStream<TcpStream>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let service = self
      .hub
      .router()
      .into_make_service_with_connect_info::<SocketAddr>();
    let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (client, _) = client_async(format!("ws://{addr}/relay"), tcp)
      .await
      .unwrap();
    (client, server)
  }

  async fn external(&self) -> (String, JoinHandle<WebSocketStream<TlsStream<TcpStream>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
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
  Arc::new(
    EventBuilder::new(Kind::NostrConnect, content)
      .tag(Tag::public_key(recipient))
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
async fn a_publish_can_open_its_own_connection_and_outlives_its_result_receiver() {
  let fixture = Fixture::new(8);
  let (url, socket) = fixture.external().await;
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

#[tokio::test]
async fn large_forwarded_events_do_not_interrupt_other_signers_on_the_same_socket() {
  let mut fixture = Fixture::new(8);
  let (url, socket) = fixture.external().await;
  let a = Keys::generate().public_key();
  let b = Keys::generate().public_key();
  let since = Timestamp::now().as_secs();
  let (_, watch_a) = fixture.hub.watch(watch(a, vec![url.clone()], since));
  let (_, watch_b) = fixture.hub.watch(watch(b, vec![url.clone()], since));
  let mut remote = deadline(socket).await.unwrap();
  let first = recv(&mut remote).await;
  let second = recv(&mut remote).await;
  let (sub_a, sub_b) = if first[2]["#p"] == json!([a]) {
    (first[1].clone(), second[1].clone())
  } else {
    (second[1].clone(), first[1].clone())
  };
  send(&mut remote, json!(["EOSE", sub_a])).await;
  send(&mut remote, json!(["EOSE", sub_b])).await;
  for ready_rx in [watch_a, watch_b] {
    assert_eq!(deadline(ready_rx).await.unwrap()[1], ready(&url, true));
  }

  let author = Keys::generate();
  let base = serde_json::to_string(&*event(&author, a, ""))
    .unwrap()
    .len();
  let limit = fixture.hub.relay.config.max_message_bytes;
  let fits = event(&author, a, &"x".repeat(limit - base - 1));
  let forwarded = json!(["EVENT", sub_a, &*fits]);
  assert!(forwarded.to_string().len() > limit);
  send(&mut remote, forwarded).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    fits.id
  );

  let exceeds = event(&author, a, &"y".repeat(limit - base + 1));
  send(&mut remote, json!(["EVENT", sub_a, &*exceeds])).await;
  let follows = event(&Keys::generate(), b, "same external socket");
  send(&mut remote, json!(["EVENT", sub_b, &*follows])).await;
  assert_eq!(
    deadline(fixture.requests.recv()).await.unwrap().event.id,
    follows.id
  );
  assert_eq!(
    fixture
      .hub
      .relay
      .oversized_external_events
      .load(std::sync::atomic::Ordering::Relaxed),
    1
  );
}

#[tokio::test]
async fn both_relay_routes_share_one_inbox_and_publish_on_their_wire_connections() {
  let mut fixture = Fixture::new(1);
  let signer = Keys::generate();
  let client = Keys::generate();
  let b = signer.public_key();
  let c = client.public_key();
  let (url, socket) = fixture.external().await;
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
  let (old_url, old_socket) = fixture.external().await;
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

  let (bad_url, bad_socket) = fixture.external().await;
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

  let (new_url, new_socket) = fixture.external().await;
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
    max_connections: 17,
    ..RelayConfig::default()
  };
  let policy = RelayDestinationPolicy::new(["127.0.0.1"], false);
  let hub = RelayHub::new(config, policy, sender, Arc::new(NoKnown)).unwrap();
  let b = Keys::generate().public_key();
  let c = Keys::generate().public_key();
  let urls: Vec<_> = (1001..1020)
    .map(|port| format!("wss://127.0.0.1:{port}"))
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
  assert_eq!(hub.lock().peers.len(), 17);
  assert_eq!(hub.lock().watches[&other].relays.len(), 2);
  hub.unwatch(first);
  let reuse = hub.watch(watch(b, urls[17..19].to_vec(), 0)).0;
  assert_eq!(hub.lock().watches[&reuse].relays.len(), 2);
}
