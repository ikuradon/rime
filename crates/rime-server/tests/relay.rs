#![allow(clippy::unwrap_used)]

use std::{collections::BTreeSet, net::SocketAddr, sync::Arc, time::Duration};

use axum::{Router, body::Body, http::Request};
use futures_util::SinkExt as _;
use nostr_sdk::prelude::{
  Event, EventBuilder, EventSendStatus, Filter, FinalizeEvent, Keys, Kind, Relay, RelayMessage,
  RelayNotification, RelayUrl, StreamExt, SubscriptionId, Tag, Timestamp,
};
use rime_server::{
  relay::{RelayConfig, RelayPolicy},
  router_with_relay,
};
use tokio::{
  net::{TcpListener, TcpStream},
  sync::mpsc,
  task::JoinHandle,
  time::timeout,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};
use tower::ServiceExt as _;

const DEADLINE: Duration = Duration::from_secs(5);

async fn start(router: Router) -> (RelayUrl, JoinHandle<()>) {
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
  (
    RelayUrl::parse(&format!("ws://{address}/relay")).unwrap(),
    task,
  )
}

async fn connect(url: RelayUrl) -> Relay {
  let relay = Relay::new(url);
  relay.try_connect().timeout(DEADLINE).await.unwrap();
  relay
}

async fn next_message(
  stream: &mut (impl StreamExt<Item = RelayNotification> + Unpin),
) -> RelayMessage<'static> {
  timeout(DEADLINE, async {
    while let Some(notification) = stream.next().await {
      if let RelayNotification::Message { message } = notification {
        return *message;
      }
    }
    panic!("relay disconnected before sending a message");
  })
  .await
  .unwrap()
}

fn request(peer: &Keys, signer: &Keys, timestamp: Timestamp, content: &str) -> Event {
  EventBuilder::new(Kind::NostrConnect, content)
    .tag(Tag::public_key(signer.public_key()))
    .custom_created_at(timestamp)
    .finalize(peer)
    .unwrap()
}

#[tokio::test]
async fn rust_nostr_delivers_only_live_matching_verified_events_without_auth() {
  let (url, server) = start(rime_server::router()).await;
  let peer = Keys::generate();
  let signer = Keys::generate();
  let now = Timestamp::now();
  // Both Relay clients have no connection signer. REQ and EVENT must succeed
  // without a NIP-42 AUTH exchange, independently of the event signature.
  let publisher = connect(url.clone()).await;
  let subscriber = connect(url).await;
  let mut messages = subscriber.notifications();

  let past = request(&peer, &signer, now, "before the REQ");
  publisher
    .send_event(&past)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();

  let filter = Filter::new()
    .kind(Kind::NostrConnect)
    .author(peer.public_key())
    .pubkey(signer.public_key())
    .since(now)
    .until(now)
    .limit(0);
  let id = subscriber.subscribe(filter).await.unwrap();
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::eose(id.clone())
  );

  let note = EventBuilder::new(Kind::TextNote, "not a request")
    .finalize(&peer)
    .unwrap();
  let error = publisher
    .send_event(&note)
    .ok_timeout(DEADLINE)
    .await
    .unwrap_err();
  assert!(error.to_string().contains("restricted:"), "{error}");

  let live = request(&peer, &signer, now, "after the REQ");
  let mut forged_signature = live.clone();
  forged_signature.sig = past.sig;
  let error = publisher
    .send_event(&forged_signature)
    .ok_timeout(DEADLINE)
    .await
    .unwrap_err();
  assert!(error.to_string().contains("invalid:"), "{error}");

  let mut forged_id = live.clone();
  forged_id.id = past.id;
  let error = publisher
    .send_event(&forged_id)
    .ok_timeout(DEADLINE)
    .await
    .unwrap_err();
  assert!(error.to_string().contains("invalid:"), "{error}");

  let wrong_recipient = request(&peer, &Keys::generate(), now, "not for this subscriber");
  publisher
    .send_event(&wrong_recipient)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  publisher
    .send_event(&live)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::event(id.clone(), live)
  );

  subscriber.unsubscribe(&id).await.unwrap();
  // The EOSE for the next REQ confirms the previous CLOSE has been processed.
  let next_id = subscriber
    .subscribe(Filter::new().kinds([Kind::TextNote]))
    .await
    .unwrap();
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::eose(next_id)
  );
  publisher
    .send_event(&past)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  assert!(
    timeout(Duration::from_millis(100), messages.next())
      .await
      .is_err()
  );

  publisher.disconnect();
  subscriber.disconnect();
  server.abort();
}

/// NDK rewrites the relay URL to end in a slash. No client here follows redirects.
#[tokio::test]
async fn both_spellings_of_the_relay_path_serve_websocket_info_and_preflight() {
  let (url, server) = start(rime_server::router()).await;
  for suffix in ["", "/"] {
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("{url}{suffix}"))
      .await
      .unwrap();
    socket
      .send(Message::text(r#"["REQ","s",{"kinds":[24133]}]"#))
      .await
      .unwrap();
    let reply = timeout(DEADLINE, socket.next())
      .await
      .unwrap()
      .unwrap()
      .unwrap();
    assert_eq!(reply, Message::text(r#"["EOSE","s"]"#));

    for (method, status) in [("GET", 200), ("OPTIONS", 204)] {
      let request = Request::builder()
        .method(method)
        .uri(format!("/relay{suffix}"))
        .header("accept", "application/nostr+json")
        .body(Body::empty())
        .unwrap();
      let response = rime_server::router().oneshot(request).await.unwrap();
      assert_eq!(response.status(), status, "{method} /relay{suffix}");
      assert_eq!(response.headers()["access-control-allow-origin"], "*");
    }
  }
  server.abort();
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn next_text(socket: &mut Socket) -> String {
  let message = timeout(DEADLINE, socket.next()).await.unwrap();
  message.unwrap().unwrap().into_text().unwrap().to_string()
}

/// Sends the text of a filter as it is, and returns the relay's answer.
async fn ask(socket: &mut Socket, id: &str, filter: &str) -> String {
  let text = format!(r#"["REQ","{id}",{filter}]"#);
  socket.send(Message::text(text)).await.unwrap();
  next_text(socket).await
}

/// NDK asks a relay for kind 99999 after two idle minutes. On any answer but EOSE, EVENT or NOTICE
/// it drops the connection, and does not subscribe again on the next one.
#[tokio::test]
async fn kinds_no_event_can_have_are_valid_and_match_nothing() {
  let (url, server) = start(rime_server::router()).await;
  let (mut socket, _) = tokio_tungstenite::connect_async(url.to_string())
    .await
    .unwrap();
  for (filter, reply) in [
    (r#"{"kinds":[99999],"limit":0}"#, r#"["EOSE","probe"]"#),
    (r#"{"kinds":[9007199254740991]}"#, r#"["EOSE","probe"]"#),
    (
      r#"{"kinds":[9007199254740992]}"#,
      r#"["CLOSED","probe","invalid: malformed NIP-01 filter"]"#,
    ),
    (
      r#"{"kinds":[-1]}"#,
      r#"["CLOSED","probe","invalid: malformed NIP-01 filter"]"#,
    ),
    (
      r#"{"kinds":[99999.5]}"#,
      r#"["CLOSED","probe","invalid: malformed NIP-01 filter"]"#,
    ),
    (
      r#"{"kinds":["99999"]}"#,
      r#"["CLOSED","probe","invalid: malformed NIP-01 filter"]"#,
    ),
    // The subscription that stays open while the event below is published.
    (r#"{"kinds":[99999],"limit":0}"#, r#"["EOSE","probe"]"#),
  ] {
    assert_eq!(ask(&mut socket, "probe", filter).await, reply, "{filter}");
  }
  assert_eq!(
    ask(&mut socket, "both", r#"{"kinds":[99999,24133]}"#).await,
    r#"["EOSE","both"]"#
  );

  let event = request(
    &Keys::generate(),
    &Keys::generate(),
    Timestamp::now(),
    "live",
  );
  let publisher = connect(url).await;
  publisher
    .send_event(&event)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  // One delivery lists every subscription it matched, so a copy for "probe" would come before the
  // EOSE of the next REQ.
  assert_eq!(
    RelayMessage::from_json(next_text(&mut socket).await).unwrap(),
    RelayMessage::event(SubscriptionId::new("both"), event)
  );
  assert_eq!(
    ask(&mut socket, "both", r#"{"kinds":[1]}"#).await,
    r#"["EOSE","both"]"#
  );

  publisher.disconnect();
  server.abort();
}

#[tokio::test]
async fn restricted_relay_hands_local_requests_to_the_signer_and_relays_both_directions() {
  let peer = Keys::generate();
  let signer = Keys::generate();
  let stranger = Keys::generate();
  let now = Timestamp::now();
  let (tx, mut inbox) = mpsc::channel(1);
  let config = RelayConfig {
    policy: RelayPolicy::SignersOnly,
    ..RelayConfig::default()
  };
  let router = router_with_relay(
    config,
    Arc::new(BTreeSet::from([signer.public_key()])),
    Some(tx),
  )
  .unwrap();
  let (url, server) = start(router).await;
  let publisher = connect(url.clone()).await;
  let subscriber = connect(url).await;
  let mut messages = subscriber.notifications();
  let id = subscriber
    .subscribe(Filter::new().kind(Kind::NostrConnect))
    .await
    .unwrap();
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::eose(id.clone())
  );

  let unrelated = request(&peer, &stranger, now, "valid but unrelated");
  let error = publisher
    .send_event(&unrelated)
    .ok_timeout(DEADLINE)
    .await
    .unwrap_err();
  assert!(error.to_string().contains("restricted:"), "{error}");
  assert!(matches!(
    inbox.try_recv(),
    Err(mpsc::error::TryRecvError::Empty)
  ));

  let to_signer = request(&peer, &signer, now, "request");
  publisher
    .send_event(&to_signer)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  let duplicate = publisher
    .send_event(&to_signer)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  assert!(matches!(
    duplicate.status(),
    EventSendStatus::Ack(ack) if ack.message() == Some("duplicate: signer request already accepted")
  ));
  let backpressured = request(&peer, &signer, now, "request while queue is full");
  let error = publisher
    .send_event(&backpressured)
    .ok_timeout(DEADLINE)
    .await
    .unwrap_err();
  assert!(error.to_string().contains("rate-limited:"), "{error}");
  let received = timeout(DEADLINE, inbox.recv()).await.unwrap().unwrap();
  assert_eq!(received.signer, signer.public_key());
  assert_eq!(*received.event, to_signer);
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::event(id.clone(), to_signer)
  );
  drop(received);
  publisher
    .send_event(&backpressured)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  let retried = timeout(DEADLINE, inbox.recv()).await.unwrap().unwrap();
  assert_eq!(*retried.event, backpressured);
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::event(id.clone(), backpressured)
  );

  let response = request(&signer, &peer, now, "response");
  publisher
    .send_event(&response)
    .ok_timeout(DEADLINE)
    .await
    .unwrap();
  assert_eq!(
    next_message(&mut messages).await,
    RelayMessage::event(id, response)
  );
  assert!(matches!(
    inbox.try_recv(),
    Err(mpsc::error::TryRecvError::Empty)
  ));

  publisher.disconnect();
  subscriber.disconnect();
  server.abort();
}
