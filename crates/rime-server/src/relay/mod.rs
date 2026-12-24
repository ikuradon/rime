//! In-process, ephemeral Nostr relay for kind 24133.

mod config;
mod connections;
mod destination;
mod external;
mod hub;
mod inbox;
mod protocol;
mod rate;
mod socket;
pub(crate) mod source;
mod ticket;

use std::{
  collections::BTreeSet,
  net::{IpAddr, SocketAddr},
  sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
  },
};

use axum::{
  Json, Router,
  extract::{
    ConnectInfo, State, WebSocketUpgrade, rejection::ExtensionRejection,
    ws::rejection::WebSocketUpgradeRejection,
  },
  http::{HeaderMap, StatusCode, Uri, header},
  response::{IntoResponse, Response},
  routing::get,
};
use nostr::prelude::{Event, PublicKey, Timestamp};
use serde_json::{Value, json, value::RawValue};
use tokio::sync::mpsc;

use crate::ports::{KnownClients, RelayRef};

pub use self::config::{RelayConfig, RelayPolicy};
pub(crate) use self::destination::normalize as normalize_relay_candidates;
pub use self::destination::{PreparedRelays, RelayDestinationPolicy, TooManyRelays};
pub use self::hub::RelayHub;
pub use self::inbox::RelayRequest;
pub use self::source::ForwardedHeader;
pub use self::ticket::ConnectTickets;
use self::{
  connections::Connections,
  inbox::{Inbox, Sender},
  ticket::Ticket,
};

const NIP11_CONTENT_TYPE: &str = "application/nostr+json";

/// Supplies the public keys B controlled by this server.
/// Lookups run synchronously on the WebSocket task. Serve them from an in-memory
/// snapshot and refresh that snapshot separately from database or network I/O.
pub trait SignerKeys: Send + Sync {
  fn contains(&self, key: &PublicKey) -> bool;
}

impl SignerKeys for BTreeSet<PublicKey> {
  fn contains(&self, key: &PublicKey) -> bool {
    self.contains(key)
  }
}

struct Relay {
  config: RelayConfig,
  connections: Arc<Connections>,
  signers: Arc<dyn SignerKeys>,
  watched: Option<Arc<hub::SignerSnapshot>>,
  inbox: Option<Inbox>,
  tickets: Arc<ConnectTickets>,
  rate_disconnects: AtomicU64,
  oversized_external_events: AtomicU64,
}

fn warn_overload(counter: &AtomicU64, reason: &str) {
  let total = counter.fetch_add(1, Ordering::Relaxed).saturating_add(1);
  // Log the first occurrence and exponentially spaced totals during sustained overload.
  if total.is_power_of_two() {
    tracing::warn!(reason, total, "relay overload");
  }
}

pub(crate) fn routes(
  config: RelayConfig,
  signers: Arc<dyn SignerKeys>,
  requests: Option<mpsc::Sender<RelayRequest>>,
) -> Router {
  Arc::new(Relay::new(config, signers, requests)).router()
}

async fn upgrade_or_info(
  State(relay): State<Arc<Relay>>,
  uri: Uri,
  headers: HeaderMap,
  peer: Result<ConnectInfo<SocketAddr>, ExtensionRejection>,
  upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
  match upgrade {
    Ok(upgrade) => {
      let Ok(ConnectInfo(addr)) = peer else {
        tracing::error!("relay requires TCP peer connection metadata");
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
      };
      let source = source::group(addr.ip(), &headers, &relay.config);
      let ticket = Ticket::from_query(uri.query());
      let (connection, queues) = match relay.connections.connect(source, &relay.config) {
        Ok(connection) => connection,
        Err(reason) => return (StatusCode::SERVICE_UNAVAILABLE, reason).into_response(),
      };
      upgrade
        .max_frame_size(relay.config.max_message_bytes)
        .max_message_size(relay.config.max_message_bytes)
        .on_upgrade(move |socket| async move {
          let _connected =
            crate::observability::relay_connected(crate::observability::RelayDirection::Inbound);
          socket::serve(socket, &relay, connection, ticket, queues).await;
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
  fn new(
    mut config: RelayConfig,
    signers: Arc<dyn SignerKeys>,
    requests: Option<mpsc::Sender<RelayRequest>>,
  ) -> Self {
    source::prepare_trusted_proxies(&mut config.trusted_proxies);
    let inbox = requests.map(|sender| Inbox::new(sender, &config, None));
    Self {
      connections: Arc::new(Connections::default()),
      config,
      signers,
      watched: None,
      inbox,
      tickets: Arc::default(),
      rate_disconnects: AtomicU64::new(0),
      oversized_external_events: AtomicU64::new(0),
    }
  }

  fn with_hub(
    config: RelayConfig,
    watched: Arc<hub::SignerSnapshot>,
    requests: mpsc::Sender<RelayRequest>,
    known: Arc<dyn KnownClients>,
    tickets: Arc<ConnectTickets>,
  ) -> Self {
    let mut relay = Self::new(config, watched.clone(), None);
    relay.inbox = Some(Inbox::new(requests, &relay.config, Some(known)));
    relay.watched = Some(watched);
    relay.tickets = tickets;
    relay
  }

  fn router(self: Arc<Self>) -> Router {
    // Some clients normalize a relay URL to end in a slash, and WebSocket clients do not
    // follow redirects. Serve both spellings.
    let relay = get(upgrade_or_info).options(cors_preflight);
    Router::new()
      .route("/relay", relay.clone())
      .route("/relay/", relay)
      .with_state(self)
  }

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
          // Both policies restrict incoming writes to kind 24133.
          "restricted_writes": true
        }
      })),
    )
      .into_response()
  }

  fn publish(&self, source: IpAddr, ticket: Option<&Ticket>, raw: &RawValue) -> Value {
    let Some(id) = protocol::event_id(raw) else {
      return protocol::notice("invalid: expected an event with a valid ID");
    };
    match protocol::verified_event(raw).and_then(|event| self.forward(source, ticket, event)) {
      Ok(()) => json!(["OK", id, true, ""]),
      Err(inbox::DUPLICATE) => json!(["OK", id, true, inbox::DUPLICATE]),
      Err(reason) => json!(["OK", id, false, reason]),
    }
  }

  fn forward(
    &self,
    source: IpAddr,
    ticket: Option<&Ticket>,
    event: Event,
  ) -> Result<(), &'static str> {
    let response = self.signers.contains(&event.pubkey);
    let recipient = protocol::recipient(&event);
    let local_recipient = recipient.filter(|key| self.signers.contains(key));
    if matches!(self.config.policy, RelayPolicy::SignersOnly)
      && !(local_recipient.is_some() || response && recipient.is_some())
    {
      return Err("restricted: only local signer traffic is accepted");
    }

    let event = Arc::new(event);
    // Local B authors are treated as signer responses, even if another local B is
    // tagged. The relay cannot classify encrypted payloads and must avoid feeding
    // locally authored traffic back into the request inbox.
    if !response && let (Some(signer), Some(inbox)) = (local_recipient, &self.inbox) {
      let now = Timestamp::now().as_secs();
      let sender = Sender {
        ip: source,
        ticketed: ticket.is_some_and(|ticket| self.tickets.is_valid(ticket, &signer, now)),
      };
      self.admit(inbox, sender, signer, &event, RelayRef::BuiltIn)?;
    }
    self.connections.forward(&event);
    Ok(())
  }

  fn accept_external(&self, source: IpAddr, signer: PublicKey, event: Event, url: &str) {
    if protocol::recipient(&event) == Some(signer)
      && !self.signers.contains(&event.pubkey)
      && let Some(inbox) = &self.inbox
    {
      let source = source::group_ip(source, self.config.ipv6_prefix_length);
      let _ = self.admit(
        inbox,
        source,
        signer,
        &Arc::new(event),
        RelayRef::External(url.to_owned()),
      );
    }
  }

  fn admit(
    &self,
    inbox: &Inbox,
    source: impl Into<Sender>,
    signer: PublicKey,
    event: &Arc<Event>,
    relay: RelayRef,
  ) -> Result<(), &'static str> {
    if let Some(watched) = &self.watched
      && watched
        .since(&signer)
        .is_none_or(|since| event.created_at.as_secs() < since)
    {
      return Err("restricted: event predates the active signer watch or the signer is unwatched");
    }
    inbox.enqueue(&self.config, source, signer, event, relay)
  }
}
