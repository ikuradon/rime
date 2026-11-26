//! In-process, ephemeral Nostr relay for kind 24133.

mod config;
mod protocol;

use std::{
  collections::{BTreeSet, HashMap},
  sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
  },
};

use axum::{
  Json, Router,
  extract::{
    State, WebSocketUpgrade,
    ws::{Message, WebSocket, rejection::WebSocketUpgradeRejection},
  },
  http::{HeaderMap, StatusCode, header},
  response::{IntoResponse, Response},
  routing::get,
};
use nostr::prelude::{Event, PublicKey};
use serde_json::{Value, json, value::RawValue};
use tokio::{
  sync::{Semaphore, broadcast, mpsc},
  time::{Instant, sleep_until, timeout},
};

pub use self::config::{RelayConfig, RelayPolicy};
use self::protocol::{Command, Filter};

const NIP11_CONTENT_TYPE: &str = "application/nostr+json";
const EVENT_BUFFER: usize = 32;

/// Supplies the public keys B controlled by this server.
/// Implementations are called on the WebSocket task and should return promptly.
pub trait SignerKeys: Send + Sync {
  fn contains(&self, key: &PublicKey) -> bool;
}

impl SignerKeys for BTreeSet<PublicKey> {
  fn contains(&self, key: &PublicKey) -> bool {
    self.contains(key)
  }
}

/// A verified kind 24133 request addressed to a local signer.
/// The NIP-46 handler owns decryption, parsing and client authorization.
#[derive(Clone, Debug)]
pub struct RelayRequest {
  pub signer: PublicKey,
  pub event: Arc<Event>,
}

struct Relay {
  config: RelayConfig,
  connections: Arc<Semaphore>,
  next_sequence: AtomicU64,
  events: broadcast::Sender<(u64, Arc<Event>)>,
  signers: Arc<dyn SignerKeys>,
  requests: Option<mpsc::Sender<RelayRequest>>,
}

pub(crate) fn routes(
  config: RelayConfig,
  signers: Arc<dyn SignerKeys>,
  requests: Option<mpsc::Sender<RelayRequest>>,
) -> Router {
  let relay = Arc::new(Relay {
    connections: Arc::new(Semaphore::new(config.max_connections)),
    config,
    next_sequence: AtomicU64::new(0),
    events: broadcast::channel(EVENT_BUFFER).0,
    signers,
    requests,
  });

  Router::new()
    .route("/relay", get(upgrade_or_info).options(cors_preflight))
    .with_state(relay)
}

async fn upgrade_or_info(
  State(relay): State<Arc<Relay>>,
  headers: HeaderMap,
  upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
  match upgrade {
    Ok(upgrade) => {
      let Ok(permit) = Arc::clone(&relay.connections).try_acquire_owned() else {
        return (
          StatusCode::SERVICE_UNAVAILABLE,
          "Relay connection limit reached",
        )
          .into_response();
      };
      upgrade
        .max_frame_size(relay.config.max_message_bytes)
        .max_message_size(relay.config.max_message_bytes)
        .on_upgrade(move |socket| async move {
          let _permit = permit;
          serve_socket(socket, &relay).await;
        })
    }
    Err(_) if accepts_info(&headers) => relay.info(),
    Err(rejection) => rejection.into_response(),
  }
}

fn accepts_info(headers: &HeaderMap) -> bool {
  headers.get_all(header::ACCEPT).iter().any(|header| {
    header.to_str().is_ok_and(|value| {
      value.split(',').any(|media| {
        media
          .split(';')
          .next()
          .is_some_and(|mime| mime.trim().eq_ignore_ascii_case(NIP11_CONTENT_TYPE))
      })
    })
  })
}

const CORS_HEADERS: [(header::HeaderName, &str); 3] = [
  (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
  (header::ACCESS_CONTROL_ALLOW_HEADERS, "*"),
  (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS"),
];

async fn cors_preflight() -> impl IntoResponse {
  (StatusCode::NO_CONTENT, CORS_HEADERS)
}

impl Relay {
  fn info(&self) -> Response {
    (
      CORS_HEADERS,
      [
        (header::CONTENT_TYPE, NIP11_CONTENT_TYPE),
        (header::VARY, "Accept"),
      ],
      Json(json!({
        "name": "Rime Relay",
        "description": "Ephemeral relay for NIP-46 kind 24133",
        "supported_nips": [1, 11, 46],
        "software": env!("CARGO_PKG_REPOSITORY"),
        "version": env!("CARGO_PKG_VERSION"),
        "limitation": {
          "max_message_length": self.config.max_message_bytes,
          "max_subscriptions": self.config.max_subscriptions,
          "max_filters": self.config.max_filters_per_request,
          "max_subid_length": 64,
          "restricted_writes": true
        }
      })),
    )
      .into_response()
  }

  fn publish(&self, raw: &RawValue) -> Value {
    let Some(id) = protocol::event_id(raw) else {
      return protocol::notice("invalid: expected an event with a valid ID");
    };
    match protocol::verified_event(raw).and_then(|event| self.forward(event)) {
      Ok(()) => json!(["OK", id, true, ""]),
      Err(reason) => json!(["OK", id, false, reason]),
    }
  }

  fn forward(&self, event: Event) -> Result<(), &'static str> {
    let response = self.signers.contains(&event.pubkey);
    let recipient = protocol::recipient(&event);
    let local_recipient = recipient.filter(|key| self.signers.contains(key));
    if matches!(self.config.policy, RelayPolicy::SignersOnly)
      && !(local_recipient.is_some() || response && recipient.is_some())
    {
      return Err("restricted: only local signer traffic is accepted");
    }

    let event = Arc::new(event);
    if !response && let (Some(signer), Some(requests)) = (local_recipient, &self.requests) {
      requests
        .try_send(RelayRequest {
          signer,
          event: Arc::clone(&event),
        })
        .map_err(|error| match error {
          mpsc::error::TrySendError::Full(_) => "rate-limited: signer request queue is full",
          mpsc::error::TrySendError::Closed(_) => "error: signer request handler is unavailable",
        })?;
    }
    let sequence = self.next_sequence.fetch_add(1, Ordering::Relaxed);
    // Live delivery is best effort. No receivers means there is nothing to fan out.
    let _ = self.events.send((sequence, event));
    Ok(())
  }
}

struct Subscription {
  first_sequence: u64,
  filters: Vec<Filter>,
}

#[derive(Default)]
struct Session {
  subscriptions: HashMap<String, Subscription>,
}

impl Session {
  fn handle(&mut self, relay: &Relay, text: &str, allowed: bool) -> Option<Value> {
    const RATE_LIMITED: &str = "rate-limited: too many messages";
    let parts: Vec<&RawValue> = serde_json::from_str(text).unwrap_or_default();
    match (protocol::command(&parts), allowed) {
      (Some(Command::Event(raw)), true) => Some(relay.publish(raw)),
      (Some(Command::Req(id, filters)), true) => Some(self.subscribe(relay, id, filters)),
      (Some(Command::Close(id)), true) => {
        self.subscriptions.remove(&id);
        None
      }
      (Some(Command::Event(raw)), false) => Some(protocol::rejected_event(raw, RATE_LIMITED)),
      (Some(Command::Req(id, _)), false) => Some(json!(["CLOSED", id, RATE_LIMITED])),
      (_, false) => Some(protocol::notice(RATE_LIMITED)),
      (None, true) => Some(protocol::notice("invalid: expected EVENT, REQ or CLOSE")),
    }
  }

  fn subscribe(&mut self, relay: &Relay, id: String, raw: &[&RawValue]) -> Value {
    // REQ with the same ID replaces the previous subscription, even on refusal.
    let previous = self.subscriptions.remove(&id);
    if previous.is_none() && self.subscriptions.len() >= relay.config.max_subscriptions {
      return json!(["CLOSED", id, "restricted: subscription limit reached"]);
    }
    if raw.is_empty() || raw.len() > relay.config.max_filters_per_request {
      return json!(["CLOSED", id, "invalid: unexpected number of filters"]);
    }
    let filters = match raw
      .iter()
      .map(|raw| Filter::parse(raw))
      .collect::<Result<_, _>>()
    {
      Ok(filters) => filters,
      Err(reason) => return json!(["CLOSED", id, reason]),
    };
    let reply = json!(["EOSE", id]);
    self.subscriptions.insert(
      id,
      Subscription {
        first_sequence: relay.next_sequence.load(Ordering::Relaxed),
        filters,
      },
    );
    reply
  }
}

async fn serve_socket(mut socket: WebSocket, relay: &Relay) {
  let mut session = Session::default();
  let mut events = relay.events.subscribe();
  let mut last_message = Instant::now();
  let capacity = f64::from(relay.config.messages_per_second);
  let mut tokens = capacity;

  loop {
    let idle = sleep_until(last_message + relay.config.idle_timeout());
    tokio::select! {
      () = idle => break,
      incoming = socket.recv() => {
        let Some(Ok(message)) = incoming else { break };
        if session.subscriptions.is_empty() {
          events = relay.events.subscribe();
        }
        let now = Instant::now();
        tokens = (tokens + (now - last_message).as_secs_f64() * capacity).min(capacity);
        last_message = now;
        let allowed = tokens >= 1.0;
        tokens -= 1.0;

        let reply = match message {
          Message::Text(text) => session.handle(relay, text.as_str(), allowed),
          Message::Close(_) => break,
          _ if !allowed => Some(protocol::notice("rate-limited: too many messages")),
          Message::Binary(_) => Some(protocol::notice("invalid: use WebSocket text messages")),
          Message::Ping(_) | Message::Pong(_) => None,
        };
        if let Some(reply) = reply && !send(&mut socket, relay, reply).await {
          break;
        }
        if !allowed {
          break;
        }
      }
      received = events.recv() => {
        match received {
          Ok((sequence, event)) => {
            for (id, sub) in &session.subscriptions {
              if sequence >= sub.first_sequence && sub.filters.iter().any(|filter| filter.matches(&event))
                && !send(&mut socket, relay, json!(["EVENT", id, &*event])).await {
                return;
              }
            }
          }
          Err(broadcast::error::RecvError::Lagged(_)) if session.subscriptions.is_empty() => {}
          Err(broadcast::error::RecvError::Lagged(_)) => {
            for (id, _) in session.subscriptions.drain() {
              if !send(&mut socket, relay, json!(["CLOSED", id, "error: subscriber fell behind"])).await {
                return;
              }
            }
            break;
          }
          Err(broadcast::error::RecvError::Closed) => break,
        }
      }
    }
  }
  let _ = timeout(
    relay.config.write_timeout(),
    socket.send(Message::Close(None)),
  )
  .await;
}

async fn send(socket: &mut WebSocket, relay: &Relay, value: Value) -> bool {
  timeout(
    relay.config.write_timeout(),
    socket.send(Message::Text(value.to_string().into())),
  )
  .await
  .is_ok_and(|result| result.is_ok())
}
