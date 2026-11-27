#![allow(clippy::unwrap_used)]

use std::{collections::BTreeSet, future::pending, io, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
  Extension, Router,
  extract::connect_info::MockConnectInfo,
  http::{HeaderValue, StatusCode},
  serve::Listener,
};
use futures_util::{SinkExt as _, StreamExt as _};
use nostr_sdk::prelude::{Event, EventBuilder, FinalizeEvent as _, Keys, Kind, PublicKey, Tag};
use rime_server::{
  relay::{ForwardedHeader, RelayConfig, RelayPolicy},
  router_with_relay,
};
use serde_json::{Value, json};
use tokio::{
  io::{AsyncReadExt as _, DuplexStream, duplex},
  sync::mpsc,
  task::JoinHandle,
  time::{Instant, timeout},
};
use tokio_tungstenite::{
  WebSocketStream, client_async,
  tungstenite::{Error, Message, client::IntoClientRequest as _, handshake::client::Request},
};

const DEADLINE: Duration = Duration::from_secs(5);
const URL: &str = "ws://127.0.0.1/relay";
type Socket = WebSocketStream<DuplexStream>;

// Keep the HTTP upgrade and WebSocket framing while letting Tokio's paused
// clock advance only when the client and server are both waiting for a timer.
struct RelayListener(mpsc::UnboundedReceiver<DuplexStream>);

impl Listener for RelayListener {
  type Io = DuplexStream;
  type Addr = ();

  async fn accept(&mut self) -> (Self::Io, Self::Addr) {
    match self.0.recv().await {
      Some(stream) => (stream, ()),
      None => pending().await,
    }
  }

  fn local_addr(&self) -> io::Result<Self::Addr> {
    Ok(())
  }
}

struct TestRelay {
  incoming: mpsc::UnboundedSender<DuplexStream>,
  task: JoinHandle<()>,
}

impl TestRelay {
  fn new(config: RelayConfig, signers: BTreeSet<PublicKey>) -> Self {
    Self::serve(router_with_relay(config, Arc::new(signers), None).unwrap())
  }

  fn serve(router: Router) -> Self {
    let (incoming, listener) = mpsc::unbounded_channel();
    let source: SocketAddr = "127.0.0.1:12345".parse().unwrap();
    let router = router.layer(Extension(MockConnectInfo(source)));
    let task = tokio::spawn(async move {
      axum::serve(RelayListener(listener), router).await.unwrap();
    });
    Self { incoming, task }
  }

  async fn handshake(&self, request: Request) -> Result<Socket, Error> {
    let (client, server) = duplex(16 * 1024);
    self.incoming.send(server).unwrap();
    timeout(DEADLINE, client_async(request, client))
      .await
      .unwrap_or_else(|_| panic!("WebSocket upgrade timed out"))
      .map(|(socket, _)| socket)
  }

  async fn connect_with_header(
    &self,
    name: &'static str,
    value: impl AsRef<[u8]>,
  ) -> Result<Socket, Error> {
    let mut request = URL.into_client_request().unwrap();
    request
      .headers_mut()
      .insert(name, HeaderValue::from_bytes(value.as_ref()).unwrap());
    self.handshake(request).await
  }

  async fn connect(&self) -> Socket {
    self
      .handshake(URL.into_client_request().unwrap())
      .await
      .unwrap()
  }
}

impl Drop for TestRelay {
  fn drop(&mut self) {
    self.task.abort();
  }
}

async fn send(socket: &mut Socket, message: &Value) {
  timeout(DEADLINE, socket.send(Message::text(message.to_string())))
    .await
    .unwrap()
    .unwrap();
}

async fn read(socket: &mut Socket) -> Message {
  timeout(DEADLINE, socket.next())
    .await
    .unwrap()
    .unwrap()
    .unwrap()
}

async fn reply(socket: &mut Socket) -> Value {
  loop {
    let message = read(socket).await;
    match message {
      Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
      Message::Ping(_) => socket.flush().await.unwrap(),
      _ => panic!("expected text, got {message:?}"),
    }
  }
}

async fn close(socket: &mut Socket) {
  loop {
    match read(socket).await {
      Message::Close(_) => return,
      Message::Ping(_) => socket.flush().await.unwrap(),
      message => panic!("expected a close frame, got {message:?}"),
    }
  }
}

fn event(author: &Keys, tags: Vec<Tag>, content: impl Into<String>) -> Event {
  EventBuilder::new(Kind::NostrConnect, content)
    .tags(tags)
    .finalize(author)
    .unwrap()
}

async fn publish(socket: &mut Socket, signed: &Event) -> Value {
  send(socket, &json!(["EVENT", signed])).await;
  reply(socket).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unmatched_subscriber_survives_eight_concurrent_legal_bursts() {
  // This test's independent publishers all use the same loopback address.
  let config = RelayConfig {
    new_connections_per_source_per_second: 16,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let author = Keys::generate();
  let excluded = Keys::generate().public_key();
  let watched = Keys::generate().public_key();
  let mut subscriber = relay.connect().await;
  let mut final_publisher = relay.connect().await;
  send(&mut subscriber, &json!(["REQ", "s", {"#p": [watched]}])).await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "s"]));

  let mut publishers = Vec::new();
  for batch in 0..8 {
    let socket = relay.connect().await;
    let events: Vec<_> = (0..20)
      .map(|index| {
        event(
          &author,
          vec![Tag::public_key(excluded)],
          format!("{batch}/{index}"),
        )
      })
      .collect();
    publishers.push((socket, events));
  }
  let writers: Vec<_> = publishers
    .into_iter()
    .map(|(mut socket, events)| {
      tokio::spawn(async move {
        for event in &events {
          send(&mut socket, &json!(["EVENT", event])).await;
        }
        for event in &events {
          assert_eq!(reply(&mut socket).await, json!(["OK", event.id, true, ""]));
        }
      })
    })
    .collect();
  for writer in writers {
    writer.await.unwrap();
  }
  let marker = event(
    &author,
    vec![Tag::public_key(watched)],
    "only matching event",
  );
  assert_eq!(
    publish(&mut final_publisher, &marker).await,
    json!(["OK", marker.id, true, ""])
  );
  assert_eq!(reply(&mut subscriber).await, json!(["EVENT", "s", marker]));
}

#[tokio::test(start_paused = true)]
async fn receive_only_subscriber_survives_idle_period_via_server_ping() {
  const IDLE_SECONDS: u32 = 1;
  let config = RelayConfig {
    idle_timeout_seconds: IDLE_SECONDS,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut subscriber = relay.connect().await;
  send(&mut subscriber, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "s"]));

  let idle_deadline = Instant::now() + Duration::from_secs(u64::from(IDLE_SECONDS));
  for _ in 0..4 {
    assert!(matches!(read(&mut subscriber).await, Message::Ping(_)));
    subscriber.flush().await.unwrap();
  }

  assert!(Instant::now() > idle_deadline);

  // Use a fresh publisher so the subscriber is the only connection expected
  // to survive the idle window with no application commands.
  let mut publisher = relay.connect().await;
  let signed = event(&Keys::generate(), vec![], "after the idle window");
  assert_eq!(
    publish(&mut publisher, &signed).await,
    json!(["OK", signed.id, true, ""])
  );
  assert_eq!(reply(&mut subscriber).await, json!(["EVENT", "s", signed]));
}

#[tokio::test(start_paused = true)]
async fn idle_peer_and_peer_without_initial_command_are_closed() {
  let config = RelayConfig {
    idle_timeout_seconds: 1,
    initial_command_timeout_seconds: 1,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut live = relay.connect().await;
  send(&mut live, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut live).await, json!(["EOSE", "s"]));
  let mut unused = relay.connect().await;
  // Read the live peer's control frames directly so tungstenite cannot send
  // an automatic Pong. The unused peer answers Ping while awaiting Close.
  let mut frames = [0; 12];
  let (read_frames, ()) = tokio::join!(
    timeout(DEADLINE, live.get_mut().read_exact(&mut frames)),
    close(&mut unused)
  );
  read_frames.unwrap().unwrap();
  assert_eq!(&frames[..2], &[0x89, 8]); // Ping with an eight-byte nonce
  assert_eq!(&frames[10..], &[0x88, 0]); // Close without a status code
}

#[tokio::test(start_paused = true)]
async fn source_connection_limit_ignores_forwarded_headers() {
  let config = RelayConfig {
    max_connections_per_ip: 1,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut existing = relay.connect().await;
  let err = relay
    .connect_with_header("x-forwarded-for", "203.0.113.1")
    .await
    .unwrap_err();
  let Error::Http(response) = err else {
    panic!("expected an HTTP refusal: {err}")
  };
  assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
  send(&mut existing, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut existing).await, json!(["EOSE", "s"]));
}

#[tokio::test(start_paused = true)]
async fn trusted_x_forwarded_for_uses_separate_client_prefixes_for_connection_limits() {
  let config = RelayConfig {
    max_connections_per_ip: 1,
    trusted_proxies: vec![
      "::ffff:127.0.0.0/104".parse().unwrap(),
      "::ffff:192.0.2.0/124".parse().unwrap(),
    ],
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut first = relay
    .connect_with_header("x-forwarded-for", "2001:db8:1::1, 192.0.2.3")
    .await
    .unwrap();
  let error = relay
    .connect_with_header("x-forwarded-for", "198.51.100.19, 2001:db8:1::2, 192.0.2.3")
    .await
    .unwrap_err();
  let Error::Http(response) = error else {
    panic!("expected an HTTP refusal: {error}")
  };
  assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
  let mut other = relay
    .connect_with_header("x-forwarded-for", "2001:db8:2::1, 192.0.2.3")
    .await
    .unwrap();
  for socket in [&mut first, &mut other] {
    send(socket, &json!(["REQ", "s", {}])).await;
    assert_eq!(reply(socket).await, json!(["EOSE", "s"]));
  }
}

#[tokio::test(start_paused = true)]
async fn opaque_prefix_bytes_do_not_put_distinct_clients_in_the_proxy_bucket() {
  let cases: [(ForwardedHeader, &str, &[u8], &[u8]); 2] = [
    (
      ForwardedHeader::XForwardedFor,
      "x-forwarded-for",
      b"\xff, 203.0.113.7",
      b"\xfe, 203.0.113.8",
    ),
    (
      ForwardedHeader::Forwarded,
      "forwarded",
      b"for=\"\xff, for=203.0.113.7;ext=\"\xfe\"",
      b"for=\xff, for=203.0.113.8",
    ),
  ];
  for (forwarded_header, name, first, second) in cases {
    let config = RelayConfig {
      max_connections_per_ip: 1,
      trusted_proxies: vec!["127.0.0.1/32".parse().unwrap()],
      forwarded_header,
      ..RelayConfig::default()
    };
    let relay = TestRelay::new(config, BTreeSet::new());
    let mut first_socket = relay.connect_with_header(name, first).await.unwrap();
    let mut second_socket = relay.connect_with_header(name, second).await.unwrap();
    let error = relay.connect_with_header(name, first).await.unwrap_err();
    let Error::Http(response) = error else {
      panic!("expected an HTTP refusal: {error}")
    };
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    for socket in [&mut first_socket, &mut second_socket] {
      send(socket, &json!(["REQ", "s", {}])).await;
      assert_eq!(reply(socket).await, json!(["EOSE", "s"]));
    }
  }
}

#[tokio::test(start_paused = true)]
async fn trusted_forwarded_uses_client_prefixes_for_the_signer_inbox() {
  let config = RelayConfig {
    trusted_proxies: vec![
      "127.0.0.0/8".parse().unwrap(),
      "192.0.2.0/28".parse().unwrap(),
    ],
    forwarded_header: ForwardedHeader::Forwarded,
    ..RelayConfig::default()
  };
  let signer = Keys::generate().public_key();
  let (tx, mut rx) = mpsc::channel(2);
  let router = router_with_relay(config, Arc::new(BTreeSet::from([signer])), Some(tx)).unwrap();
  let relay = TestRelay::serve(router);
  let mut first = relay
    .connect_with_header("forwarded", r#"for="[2001:db8:1::1]:1234", for=192.0.2.3"#)
    .await
    .unwrap();
  let mut same = relay
    .connect_with_header(
      "forwarded",
      r#"for=203.0.113.7, for="[2001:db8:1::2]", for=192.0.2.3"#,
    )
    .await
    .unwrap();
  let mut other = relay
    .connect_with_header("forwarded", r#"for="[2001:db8:2::1]", for=192.0.2.3"#)
    .await
    .unwrap();
  let first_request = event(&Keys::generate(), vec![Tag::public_key(signer)], "first");
  let same_request = event(
    &Keys::generate(),
    vec![Tag::public_key(signer)],
    "same group",
  );
  let other_request = event(
    &Keys::generate(),
    vec![Tag::public_key(signer)],
    "other group",
  );
  assert_eq!(
    publish(&mut first, &first_request).await,
    json!(["OK", first_request.id, true, ""])
  );
  assert_eq!(
    publish(&mut same, &same_request).await,
    json!([
      "OK",
      same_request.id,
      false,
      "rate-limited: too many outstanding requests from sender"
    ])
  );
  assert_eq!(
    publish(&mut other, &other_request).await,
    json!(["OK", other_request.id, true, ""])
  );
  assert_eq!(rx.try_recv().unwrap().event.id, first_request.id);
  assert_eq!(rx.try_recv().unwrap().event.id, other_request.id);
}

#[tokio::test(start_paused = true)]
async fn message_size_and_rate_limits_are_enforced() {
  let config = RelayConfig {
    max_message_bytes: 128,
    messages_per_second: 2,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut socket = relay.connect().await;
  for id in ["active", "second", "first-strike", "second-strike"] {
    send(&mut socket, &json!(["REQ", id, {}])).await;
  }
  assert_eq!(reply(&mut socket).await, json!(["EOSE", "active"]));
  assert_eq!(reply(&mut socket).await, json!(["EOSE", "second"]));
  for id in ["first-strike", "second-strike"] {
    assert_eq!(
      reply(&mut socket).await,
      json!(["CLOSED", id, "rate-limited: too many messages"])
    );
  }
  assert!(matches!(read(&mut socket).await, Message::Close(_)));

  let mut oversized = relay.connect().await;
  oversized
    .send(Message::text("x".repeat(129)))
    .await
    .unwrap();
  assert!(matches!(
    timeout(DEADLINE, oversized.next()).await.unwrap(),
    Some(Ok(Message::Close(_)) | Err(_)) | None
  ));
}

#[tokio::test(start_paused = true)]
async fn req_replacement_and_or_filters_work_with_filter_limits() {
  let config = RelayConfig {
    max_filters_per_request: 2,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::new());
  let mut publisher = relay.connect().await;
  let mut subscriber = relay.connect().await;
  let author = Keys::generate();
  let previous = Keys::generate().public_key();
  let watched = Keys::generate().public_key();
  let other = Keys::generate().public_key();

  for id in [String::new(), "x".repeat(65)] {
    send(&mut subscriber, &json!(["REQ", id, {}])).await;
    assert_eq!(
      reply(&mut subscriber).await,
      json!([
        "CLOSED",
        id,
        "invalid: subscription id must contain 1 to 64 characters"
      ])
    );
  }
  send(&mut subscriber, &json!(["REQ", "too-many", {}, {}, {}])).await;
  assert_eq!(
    reply(&mut subscriber).await,
    json!([
      "CLOSED",
      "too-many",
      "invalid: unexpected number of filters"
    ])
  );
  send(
    &mut subscriber,
    &json!(["REQ", "replace", {"#p": [previous]}]),
  )
  .await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "replace"]));
  send(
    &mut subscriber,
    &json!(["REQ", "replace", {"#p": [watched]}, {"#p": [other]}]),
  )
  .await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "replace"]));

  let old = event(&author, vec![Tag::public_key(previous)], "formerly matched");
  assert_eq!(
    publish(&mut publisher, &old).await,
    json!(["OK", old.id, true, ""])
  );
  for recipient in [watched, other] {
    let signed = event(
      &author,
      vec![Tag::public_key(recipient)],
      "matches a filter",
    );
    assert_eq!(
      publish(&mut publisher, &signed).await,
      json!(["OK", signed.id, true, ""])
    );
    assert_eq!(
      reply(&mut subscriber).await,
      json!(["EVENT", "replace", signed])
    );
  }
}

#[tokio::test(start_paused = true)]
async fn signers_only_requires_a_single_lowercase_p_tag_and_valid_recipient() {
  let signer = Keys::generate();
  let signer_key = signer.public_key();
  let client = Keys::generate();
  let client_key = client.public_key();
  let config = RelayConfig {
    policy: RelayPolicy::SignersOnly,
    ..RelayConfig::default()
  };
  let relay = TestRelay::new(config, BTreeSet::from([signer_key]));
  let mut socket = relay.connect().await;

  let invalid = [
    event(&client, vec![], "missing p"),
    event(
      &client,
      vec![Tag::public_key(signer_key), Tag::public_key(client_key)],
      "two p tags",
    ),
    event(
      &client,
      vec![Tag::parse(["p", &signer_key.to_hex().to_uppercase()]).unwrap()],
      "uppercase hex",
    ),
    event(
      &client,
      vec![Tag::parse(["P", &signer_key.to_hex()]).unwrap()],
      "uppercase tag name",
    ),
    event(&signer, vec![], "response missing p"),
  ];
  for signed in &invalid {
    assert_eq!(
      publish(&mut socket, signed).await,
      json!([
        "OK",
        signed.id,
        false,
        "restricted: only local signer traffic is accepted"
      ])
    );
  }
  let request = event(&client, vec![Tag::public_key(signer_key)], "valid request");
  assert_eq!(
    publish(&mut socket, &request).await,
    json!(["OK", request.id, true, ""])
  );
  let response = event(&signer, vec![Tag::public_key(client_key)], "valid response");
  assert_eq!(
    publish(&mut socket, &response).await,
    json!(["OK", response.id, true, ""])
  );
}
