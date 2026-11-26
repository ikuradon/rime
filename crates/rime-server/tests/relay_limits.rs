#![allow(clippy::unwrap_used)]

use std::{collections::BTreeSet, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
  Router,
  http::{HeaderValue, StatusCode},
};
use futures_util::{SinkExt as _, StreamExt as _};
use nostr_sdk::prelude::{Event, EventBuilder, FinalizeEvent as _, Keys, Kind, PublicKey, Tag};
use rime_server::{
  relay::{ForwardedHeader, RelayConfig, RelayPolicy},
  router_with_relay,
};
use serde_json::{Value, json};
use tokio::{
  net::{TcpListener, TcpStream},
  sync::mpsc,
  task::JoinHandle,
  time::{sleep, timeout},
};
use tokio_tungstenite::{
  MaybeTlsStream, WebSocketStream, connect_async,
  tungstenite::{Error, Message, client::IntoClientRequest as _},
};

const DEADLINE: Duration = Duration::from_secs(5);
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn start(config: RelayConfig, signers: BTreeSet<PublicKey>) -> (String, JoinHandle<()>) {
  start_router(router_with_relay(config, Arc::new(signers), None).unwrap()).await
}

async fn start_router(router: Router) -> (String, JoinHandle<()>) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let address = listener.local_addr().unwrap();
  let task = tokio::spawn(async move {
    axum::serve(
      listener,
      router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .unwrap();
  });
  (format!("ws://{address}/relay"), task)
}

async fn connect_with_header(
  url: &str,
  name: &'static str,
  value: impl AsRef<[u8]>,
) -> Result<Socket, Error> {
  let mut request = url.into_client_request().unwrap();
  request
    .headers_mut()
    .insert(name, HeaderValue::from_bytes(value.as_ref()).unwrap());
  timeout(DEADLINE, connect_async(request))
    .await
    .unwrap()
    .map(|(socket, _)| socket)
}

async fn connect(url: &str) -> Socket {
  timeout(DEADLINE, connect_async(url))
    .await
    .unwrap()
    .unwrap()
    .0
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
  let (url, server) = start(config, BTreeSet::new()).await;
  let author = Keys::generate();
  let excluded = Keys::generate().public_key();
  let watched = Keys::generate().public_key();
  let mut subscriber = connect(&url).await;
  let mut final_publisher = connect(&url).await;
  send(&mut subscriber, &json!(["REQ", "s", {"#p": [watched]}])).await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "s"]));

  let mut publishers = Vec::new();
  for batch in 0..8 {
    let socket = connect(&url).await;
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
  server.abort();
}

#[tokio::test]
async fn receive_only_subscriber_survives_idle_period_via_server_ping() {
  let config = RelayConfig {
    idle_timeout_seconds: 1,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut subscriber = connect(&url).await;
  let mut publisher = connect(&url).await;
  let author = Keys::generate();
  send(&mut subscriber, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut subscriber).await, json!(["EOSE", "s"]));

  let receiver = tokio::spawn(async move {
    let mut saw_ping = false;
    let mut delivered = 0;
    while delivered < 6 {
      match read(&mut subscriber).await {
        Message::Ping(_) => {
          subscriber.flush().await.unwrap();
          saw_ping = true;
        }
        Message::Text(text) => {
          let message: Value = serde_json::from_str(text.as_str()).unwrap();
          assert_eq!(message[0], "EVENT");
          delivered += 1;
        }
        unexpected => panic!("subscriber disconnected: {unexpected:?}"),
      }
    }
    assert!(saw_ping);
  });

  for index in 0..6 {
    let signed = event(&author, vec![], format!("tick {index}"));
    assert_eq!(
      publish(&mut publisher, &signed).await,
      json!(["OK", signed.id, true, ""])
    );
    sleep(Duration::from_millis(300)).await;
  }
  receiver.await.unwrap();
  server.abort();
}

#[tokio::test]
async fn idle_peer_and_peer_without_initial_command_are_closed() {
  let config = RelayConfig {
    idle_timeout_seconds: 1,
    initial_command_timeout_seconds: 1,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut live = connect(&url).await;
  send(&mut live, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut live).await, json!(["EOSE", "s"]));
  let mut unused = connect(&url).await;
  // The unused socket answers Ping. The other stops reading and thus sends no Pong.
  close(&mut unused).await;
  assert!(matches!(read(&mut live).await, Message::Ping(_)));
  assert!(matches!(read(&mut live).await, Message::Close(_)));
  server.abort();
}

#[tokio::test]
async fn source_connection_limit_ignores_forwarded_headers() {
  let config = RelayConfig {
    max_connections_per_ip: 1,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut existing = connect(&url).await;
  let err = connect_with_header(&url, "x-forwarded-for", "203.0.113.1")
    .await
    .unwrap_err();
  let Error::Http(response) = err else {
    panic!("expected an HTTP refusal: {err}")
  };
  assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
  send(&mut existing, &json!(["REQ", "s", {}])).await;
  assert_eq!(reply(&mut existing).await, json!(["EOSE", "s"]));
  server.abort();
}

#[tokio::test]
async fn trusted_x_forwarded_for_uses_separate_client_prefixes_for_connection_limits() {
  let config = RelayConfig {
    max_connections_per_ip: 1,
    trusted_proxies: vec![
      "::ffff:127.0.0.0/104".parse().unwrap(),
      "::ffff:192.0.2.0/124".parse().unwrap(),
    ],
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut first = connect_with_header(&url, "x-forwarded-for", "2001:db8:1::1, 192.0.2.3")
    .await
    .unwrap();
  let error = connect_with_header(
    &url,
    "x-forwarded-for",
    "198.51.100.19, 2001:db8:1::2, 192.0.2.3",
  )
  .await
  .unwrap_err();
  let Error::Http(response) = error else {
    panic!("expected an HTTP refusal: {error}")
  };
  assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
  let mut other = connect_with_header(&url, "x-forwarded-for", "2001:db8:2::1, 192.0.2.3")
    .await
    .unwrap();
  for socket in [&mut first, &mut other] {
    send(socket, &json!(["REQ", "s", {}])).await;
    assert_eq!(reply(socket).await, json!(["EOSE", "s"]));
  }
  server.abort();
}

#[tokio::test]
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
    let (url, server) = start(config, BTreeSet::new()).await;
    let mut first_socket = connect_with_header(&url, name, first).await.unwrap();
    let mut second_socket = connect_with_header(&url, name, second).await.unwrap();
    let error = connect_with_header(&url, name, first).await.unwrap_err();
    let Error::Http(response) = error else {
      panic!("expected an HTTP refusal: {error}")
    };
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    for socket in [&mut first_socket, &mut second_socket] {
      send(socket, &json!(["REQ", "s", {}])).await;
      assert_eq!(reply(socket).await, json!(["EOSE", "s"]));
    }
    server.abort();
  }
}

#[tokio::test]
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
  let (url, server) = start_router(router).await;
  let mut first = connect_with_header(
    &url,
    "forwarded",
    r#"for="[2001:db8:1::1]:1234", for=192.0.2.3"#,
  )
  .await
  .unwrap();
  let mut same = connect_with_header(
    &url,
    "forwarded",
    r#"for=203.0.113.7, for="[2001:db8:1::2]", for=192.0.2.3"#,
  )
  .await
  .unwrap();
  let mut other = connect_with_header(&url, "forwarded", r#"for="[2001:db8:2::1]", for=192.0.2.3"#)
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
  server.abort();
}

#[tokio::test]
async fn message_size_and_rate_limits_are_enforced() {
  let config = RelayConfig {
    max_message_bytes: 128,
    messages_per_second: 2,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut socket = connect(&url).await;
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

  let mut oversized = connect(&url).await;
  oversized
    .send(Message::text("x".repeat(129)))
    .await
    .unwrap();
  assert!(matches!(
    timeout(DEADLINE, oversized.next()).await.unwrap(),
    Some(Ok(Message::Close(_)) | Err(_)) | None
  ));
  server.abort();
}

#[tokio::test]
async fn req_replacement_and_or_filters_work_with_filter_limits() {
  let config = RelayConfig {
    max_filters_per_request: 2,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::new()).await;
  let mut publisher = connect(&url).await;
  let mut subscriber = connect(&url).await;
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
  server.abort();
}

#[tokio::test]
async fn signers_only_requires_a_single_lowercase_p_tag_and_valid_recipient() {
  let signer = Keys::generate();
  let signer_key = signer.public_key();
  let client = Keys::generate();
  let client_key = client.public_key();
  let config = RelayConfig {
    policy: RelayPolicy::SignersOnly,
    ..RelayConfig::default()
  };
  let (url, server) = start(config, BTreeSet::from([signer_key])).await;
  let mut socket = connect(&url).await;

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
  server.abort();
}
