use std::{
  collections::HashMap,
  net::IpAddr,
  sync::{Arc, Mutex, MutexGuard, PoisonError, Weak, atomic::AtomicU64},
  time::Duration,
};

use nostr::prelude::Event;
use serde_json::{Value, json, value::RawValue};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use super::{
  RelayConfig,
  protocol::{self, Filter},
  rate::TokenBucket,
  warn_overload,
};

const MAX_CONNECTION_RATE_SOURCES: usize = 65_536;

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
  source_rates: HashMap<IpAddr, TokenBucket>,
  rate_cleanup: Option<Instant>,
}

impl Registry {
  fn allow_connection(&mut self, source: IpAddr, rate: u32) -> Result<(), &'static str> {
    let now = Instant::now();
    if self.rate_cleanup.is_none_or(|cleanup| now >= cleanup) {
      self
        .source_rates
        .retain(|_, bucket| !bucket.is_full(now, rate));
      self.rate_cleanup = Some(now + Duration::from_secs(1));
    }
    if self.source_rates.len() >= MAX_CONNECTION_RATE_SOURCES
      && !self.source_rates.contains_key(&source)
    {
      return Err("Relay connection rate tracking limit reached");
    }
    let bucket = self
      .source_rates
      .entry(source)
      .or_insert_with(|| TokenBucket::new(now, rate));
    if !bucket.take(now, rate) {
      return Err("Relay source connection rate limit reached");
    }
    Ok(())
  }
}

struct Session {
  source: IpAddr,
  subscriptions: HashMap<String, Subscription>,
  outgoing: mpsc::Sender<Delivery>,
  overload: Option<oneshot::Sender<()>>,
}

struct Subscription {
  id: Arc<str>,
  filters: Arc<[Filter]>,
}

pub(super) struct Delivery {
  pub event: Arc<Event>,
  // Dropping a subscription invalidates its deliveries, including on REQ replacement.
  pub subscriptions: Vec<Weak<str>>,
}

pub(super) struct Connection {
  registry: Arc<Connections>,
  id: u64,
  pub source: IpAddr,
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
    source: IpAddr,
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
      .filter(|session| session.source == source)
      .count()
      >= config.max_connections_per_ip
    {
      drop(registry);
      warn_overload(&self.refused, "relay source IP connection limit reached");
      return Err("Relay source IP connection limit reached");
    }
    if let Err(reason) =
      registry.allow_connection(source, config.new_connections_per_source_per_second)
    {
      drop(registry);
      warn_overload(&self.refused, reason);
      return Err(reason);
    }

    let (outgoing, events) = mpsc::channel(config.max_pending_events);
    let (overload, overloaded) = oneshot::channel();
    let id = registry.next_id;
    registry.next_id += 1;
    registry.sessions.insert(
      id,
      Session {
        source,
        subscriptions: HashMap::new(),
        outgoing,
        overload: Some(overload),
      },
    );
    Ok((
      Connection {
        registry: Arc::clone(self),
        id,
        source,
      },
      SocketQueues { events, overloaded },
    ))
  }

  pub(super) fn forward(&self, event: &Arc<Event>) {
    let indexed_tags = protocol::index_tags(event);
    // Take a snapshot of the subscriptions that existed when publication began.
    // Retain filters for matching but keep only weak references to subscription IDs.
    let snapshot: Vec<_> = self
      .lock()
      .sessions
      .iter()
      .filter(|(_, session)| session.overload.is_some() && !session.subscriptions.is_empty())
      .map(|(&id, session)| {
        let subscriptions: Vec<_> = session
          .subscriptions
          .values()
          .map(|sub| (Arc::downgrade(&sub.id), Arc::clone(&sub.filters)))
          .collect();
        (id, subscriptions)
      })
      .collect();

    let matched: Vec<_> = snapshot
      .into_iter()
      .filter_map(|(id, subs)| {
        let subscriptions: Vec<_> = subs
          .into_iter()
          .filter(|(_, filters)| {
            filters
              .iter()
              .any(|filter| filter.matches(event, &indexed_tags))
          })
          .map(|(id, _)| id)
          .collect();
        (!subscriptions.is_empty()).then_some((id, subscriptions))
      })
      .collect();
    if matched.is_empty() {
      return;
    }
    self.enqueue(event, matched);
  }

  fn enqueue(&self, event: &Arc<Event>, matched: Vec<(u64, Vec<Weak<str>>)>) {
    let mut overloaded = 0;
    let mut registry = self.lock();
    for (id, mut subscriptions) in matched {
      let Some(session) = registry.sessions.get_mut(&id) else {
        continue;
      };
      if session.overload.is_none() {
        continue;
      }
      // REQ or CLOSE may have invalidated a match since the snapshot.
      subscriptions.retain(|id| id.strong_count() > 0);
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
    drop(registry);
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
        .collect::<Result<Arc<[Filter]>, _>>()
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

  #[tokio::test(start_paused = true)]
  async fn source_connection_rate_survives_disconnect_and_refills() {
    let config = RelayConfig::default();
    let registry = Arc::new(Connections::default());
    let source = IpAddr::from([192, 0, 2, 1]);
    let other = IpAddr::from([192, 0, 2, 2]);
    for _ in 0..config.new_connections_per_source_per_second {
      drop(registry.connect(source, &config).unwrap());
    }
    assert_eq!(
      registry.connect(source, &config).err(),
      Some("Relay source connection rate limit reached")
    );
    assert!(registry.connect(other, &config).is_ok());

    tokio::time::advance(Duration::from_millis(250)).await;
    drop(registry.connect(source, &config).unwrap());
    assert_eq!(
      registry.connect(source, &config).err(),
      Some("Relay source connection rate limit reached")
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(registry.connect(source, &config).is_ok());
    assert!(!registry.lock().source_rates.contains_key(&other));
  }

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
    registry.enqueue(&signed, vec![(active.id, first.subscriptions)]);
    assert!(matches!(
      active_queues.events.try_recv(),
      Err(mpsc::error::TryRecvError::Empty)
    ));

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
