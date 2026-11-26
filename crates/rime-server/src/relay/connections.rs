use std::{
  collections::HashMap,
  net::IpAddr,
  sync::{Arc, Mutex, MutexGuard, PoisonError, Weak, atomic::AtomicU64},
};

use nostr::prelude::Event;
use serde_json::{Value, json, value::RawValue};
use tokio::sync::{mpsc, oneshot};

use super::{
  RelayConfig,
  protocol::{self, Filter},
  warn_overload,
};

#[derive(Default)]
pub(super) struct Connections {
  state: Mutex<Registry>,
  refused: AtomicU64,
  slow_readers: AtomicU64,
}

#[derive(Default)]
struct Registry {
  next_id: u64,
  sessions: HashMap<u64, Session>,
}

struct Session {
  ip: IpAddr,
  subscriptions: HashMap<String, Subscription>,
  outgoing: mpsc::Sender<Delivery>,
  overload: Option<oneshot::Sender<()>>,
}

struct Subscription {
  id: Arc<str>,
  filters: Vec<Filter>,
}

pub(super) struct Delivery {
  pub event: Arc<Event>,
  // Dropping a subscription invalidates its deliveries, including on REQ replacement.
  pub subscriptions: Vec<Weak<str>>,
}

pub(super) struct Connection {
  registry: Arc<Connections>,
  id: u64,
  pub ip: IpAddr,
}

pub(super) struct SocketQueues {
  pub events: mpsc::Receiver<Delivery>,
  pub overloaded: oneshot::Receiver<()>,
}

impl Connections {
  fn lock(&self) -> MutexGuard<'_, Registry> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  pub(super) fn connect(
    self: &Arc<Self>,
    ip: IpAddr,
    config: &RelayConfig,
  ) -> Result<(Connection, SocketQueues), &'static str> {
    let mut registry = self.lock();
    if registry.sessions.len() >= config.max_connections {
      drop(registry);
      warn_overload(&self.refused, "relay connection limit reached");
      return Err("Relay connection limit reached");
    }
    if registry
      .sessions
      .values()
      .filter(|session| session.ip == ip)
      .count()
      >= config.max_connections_per_ip
    {
      drop(registry);
      warn_overload(&self.refused, "relay source IP connection limit reached");
      return Err("Relay source IP connection limit reached");
    }

    let (outgoing, events) = mpsc::channel(config.max_pending_events);
    let (overload, overloaded) = oneshot::channel();
    let id = registry.next_id;
    registry.next_id += 1;
    registry.sessions.insert(
      id,
      Session {
        ip,
        subscriptions: HashMap::new(),
        outgoing,
        overload: Some(overload),
      },
    );
    Ok((
      Connection {
        registry: Arc::clone(self),
        id,
        ip,
      },
      SocketQueues { events, overloaded },
    ))
  }

  pub(super) fn forward(&self, event: &Arc<Event>) {
    let indexed_tags = protocol::index_tags(event);
    // The registry lock orders publication with REQ and CLOSE. Only matching events
    // consume queue space, and a writer never holds the lock across socket I/O.
    let mut overloaded = 0;
    for session in self.lock().sessions.values_mut() {
      if session.overload.is_none() {
        continue;
      }
      let subscriptions: Vec<_> = session
        .subscriptions
        .values()
        .filter(|sub| {
          sub
            .filters
            .iter()
            .any(|filter| filter.matches(event, &indexed_tags))
        })
        .map(|sub| Arc::downgrade(&sub.id))
        .collect();
      if !subscriptions.is_empty()
        && matches!(
          session.outgoing.try_send(Delivery {
            event: Arc::clone(event),
            subscriptions
          }),
          Err(mpsc::error::TrySendError::Full(_))
        )
        && let Some(overload) = session.overload.take()
      {
        overloaded += 1;
        let _ = overload.send(());
      }
    }
    for _ in 0..overloaded {
      warn_overload(&self.slow_readers, "relay subscriber fell behind");
    }
  }
}

impl Connection {
  pub(super) fn unsubscribe(&self, id: &str) {
    if let Some(session) = self.registry.lock().sessions.get_mut(&self.id) {
      session.subscriptions.remove(id);
    }
  }

  pub(super) fn subscribe(&self, config: &RelayConfig, id: String, raw: &[&RawValue]) -> Value {
    if !protocol::valid_subscription_id(&id) {
      return json!([
        "CLOSED",
        id,
        "invalid: subscription id must contain 1 to 64 characters"
      ]);
    }
    // Parse without holding up other connections. Then replace the subscription atomically,
    // including when a valid ID's replacement filter is refused.
    let filters = if raw.is_empty() || raw.len() > config.max_filters_per_request {
      Err("invalid: unexpected number of filters")
    } else {
      raw
        .iter()
        .map(|raw| Filter::parse(raw))
        .collect::<Result<_, _>>()
    };
    let mut registry = self.registry.lock();
    let Some(session) = registry.sessions.get_mut(&self.id) else {
      return json!(["CLOSED", id, "error: connection is closing"]);
    };
    session.subscriptions.remove(&id);
    if session.subscriptions.len() >= config.max_subscriptions {
      return json!(["CLOSED", id, "restricted: subscription limit reached"]);
    }
    match filters {
      Ok(filters) => {
        let reply = json!(["EOSE", id]);
        let sub = Subscription {
          id: Arc::from(id.as_str()),
          filters,
        };
        session.subscriptions.insert(id, sub);
        reply
      }
      Err(reason) => json!(["CLOSED", id, reason]),
    }
  }

  pub(super) fn subscription_ids(&self) -> Vec<String> {
    self
      .registry
      .lock()
      .sessions
      .get(&self.id)
      .map_or_default(|session| session.subscriptions.keys().cloned().collect())
  }
}

impl Drop for Connection {
  fn drop(&mut self) {
    self.registry.lock().sessions.remove(&self.id);
  }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use nostr::prelude::{EventBuilder, FinalizeEvent as _, Keys, Kind};

  use super::*;

  #[test]
  fn only_a_full_matching_queue_is_closed() {
    let config = RelayConfig {
      max_pending_events: 1,
      ..RelayConfig::default()
    };
    let registry = Arc::new(Connections::default());
    let ip = IpAddr::from([127, 0, 0, 1]);
    let (slow, mut slow_queues) = registry.connect(ip, &config).unwrap();
    let (active, mut active_queues) = registry.connect(ip, &config).unwrap();
    let (unrelated, mut unrelated_queues) = registry.connect(ip, &config).unwrap();
    let author = Keys::generate();
    let signed = Arc::new(
      EventBuilder::new(Kind::NostrConnect, "pending")
        .finalize(&author)
        .unwrap(),
    );

    let all: &RawValue = serde_json::from_str("{}").unwrap();
    let notes: &RawValue = serde_json::from_str(r#"{"kinds":[1]}"#).unwrap();
    for connection in [&slow, &active] {
      assert_eq!(
        connection.subscribe(&config, "s".to_owned(), &[all]),
        json!(["EOSE", "s"])
      );
    }
    assert_eq!(
      unrelated.subscribe(&config, "s".to_owned(), &[notes]),
      json!(["EOSE", "s"])
    );

    registry.forward(&signed);
    let first = active_queues.events.try_recv().unwrap();
    assert!(first.subscriptions[0].upgrade().is_some());
    assert_eq!(
      active.subscribe(&config, "s".to_owned(), &[all]),
      json!(["EOSE", "s"])
    );
    assert!(first.subscriptions[0].upgrade().is_none());

    registry.forward(&signed);
    assert!(slow_queues.overloaded.try_recv().is_ok());
    assert!(matches!(
      unrelated_queues.overloaded.try_recv(),
      Err(oneshot::error::TryRecvError::Empty)
    ));
    assert!(matches!(
      active_queues.overloaded.try_recv(),
      Err(oneshot::error::TryRecvError::Empty)
    ));
    assert!(matches!(
      unrelated_queues.events.try_recv(),
      Err(mpsc::error::TryRecvError::Empty)
    ));
    assert_eq!(active_queues.events.try_recv().unwrap().event.id, signed.id);
  }

  #[test]
  fn source_disconnect_restores_the_slot_and_other_sources_have_their_own() {
    let config = RelayConfig {
      max_connections_per_ip: 1,
      max_connections: 2,
      ..RelayConfig::default()
    };
    let registry = Arc::new(Connections::default());
    let first = IpAddr::from([192, 0, 2, 1]);
    let second = IpAddr::from([192, 0, 2, 2]);
    let third = IpAddr::from([192, 0, 2, 3]);
    let (first_slot, _first_queues) = registry.connect(first, &config).unwrap();
    assert_eq!(
      registry.connect(first, &config).err(),
      Some("Relay source IP connection limit reached")
    );
    let (_second_slot, _second_queues) = registry.connect(second, &config).unwrap();
    assert_eq!(
      registry.connect(third, &config).err(),
      Some("Relay connection limit reached")
    );
    drop(first_slot);
    assert!(registry.connect(first, &config).is_ok());
  }
}
