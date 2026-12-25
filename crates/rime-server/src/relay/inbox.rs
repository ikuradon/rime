use std::{
  collections::{BTreeMap, BTreeSet, HashMap, hash_map::Entry},
  net::IpAddr,
  sync::{Arc, Mutex, PoisonError, Weak, atomic::AtomicU64},
  time::Duration,
};

use nostr::prelude::{Event, EventId, PublicKey, Timestamp};
use rime_api::ClientState;
use tokio::{sync::mpsc, time::Instant};

use crate::ports::{KnownClients, RelayRef};

use super::{
  RelayConfig,
  rate::{FairRate, Share, Shares, TokenBucket},
  warn_overload,
};

const QUEUE_FULL: &str = "rate-limited: signer request queue is full";
pub(super) const DUPLICATE: &str = "duplicate: signer request already accepted";
const GLOBAL_RATE: &str = "rate-limited: relay signer request rate exceeded";
const CONNECTION_RATE: &str = "rate-limited: signer-client request rate exceeded";
const CONNECTION_CAPACITY: &str = "rate-limited: signer-client rate table is full";
const CONNECTION_PER_SECOND: u32 = 2;
const CONNECTION_BURST: u32 = 120;
const LOGIN_BURST: u32 = 4;
/// For everybody who may not ring. It does not say why: a stranger learns nothing about who is
/// connected, logged out or blocked, nor whether a ticket was old or never valid.
const REFUSED: &str =
  "restricted: this app is not connected to the signer; connect it again with a new link from Rime";
const NOT_CONNECTED: &str =
  "rate-limited: too many requests from apps that are not connected to this signer";
/// All senders that may ring without being connected to a signer, together: 4 at once by default,
/// then one every 20 seconds. A request waits for at most 120 seconds, so at most 10 of theirs can
/// stand before a connected app's request. A phone that takes two seconds for each still answers the
/// app within 30 seconds.
const STRANGERS_REFILL: u32 = 20;
/// One key of theirs: three quarters of that at once, by default 3 for a connect that is tried three
/// times, then one a minute. So from a setting of 4 on, one key cannot take every place.
const STRANGER_REFILL: u32 = 60;

/// A verified kind 24133 request addressed to a local signer.
///
/// The NIP-46 handler owns decryption, parsing and authorization, including checking
/// the NIP-46 request ID after decryption. Drop the request after processing to free
/// its sender's slot. Clones keep the slot charged.
#[derive(Clone, Debug)]
pub struct RelayRequest {
  pub signer: PublicKey,
  pub event: Arc<Event>,
  /// The relay on which this request was first admitted.
  pub relay: RelayRef,
  _slot: Arc<()>,
}

pub(super) struct Inbox {
  sender: mpsc::Sender<RelayRequest>,
  known_clients: Option<Arc<dyn KnownClients>>,
  state: Mutex<RequestState>,
  queue_full: AtomicU64,
  pressure: AtomicU64,
}

/// The connection a request came over.
pub(super) struct Sender {
  pub ip: IpAddr,
  /// It has a valid ticket for the signer. That lets a sender ring that is not connected, and nothing
  /// more: it proves no connection, no permission and no bunker secret.
  pub ticketed: bool,
}

impl From<IpAddr> for Sender {
  fn from(ip: IpAddr) -> Self {
    Self {
      ip,
      ticketed: false,
    }
  }
}

struct RequestState {
  clock: ReplayClock,
  global_rate: TokenBucket,
  unknown_rate: FairRate<Source>,
  known_rate: FairRate<PublicKey>,
  known_demand: HashMap<PublicKey, Shares<PublicKey>>,
  expirations: BTreeMap<(u64, EventId), Origin>,
  replay_counts: HashMap<Origin, usize>,
  connections: HashMap<ConnectionKey, TokenBucket>,
  connection_refills: BTreeSet<(Instant, ConnectionKey)>,
  outstanding: Vec<Outstanding>,
  prune_at: Instant,
  authors: HashMap<PublicKey, TokenBucket>,
  sources: HashMap<Origin, SourceBudget>,
  strangers: Shares<PublicKey>,
  stranger_keys: Shares<ConnectionKey>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
enum Source {
  Ip(IpAddr),
  External { url: Arc<str>, signer: PublicKey },
}

// Known clients retain the per-account physical source limits.
type Origin = (Option<PublicKey>, Source);
type ConnectionKey = (PublicKey, PublicKey);

struct ReplayClock {
  unix: Duration,
  sampled_at: Instant,
}

impl ReplayClock {
  fn now(&mut self, instant: Instant, wall_seconds: u64) -> u64 {
    // Forward wall-clock adjustments can expire records sooner. Backward adjustments
    // must neither reopen expired IDs nor stretch retention relative to the rate limiter.
    self.unix = self
      .unix
      .saturating_add(instant.saturating_duration_since(self.sampled_at))
      .max(Duration::from_secs(wall_seconds));
    self.sampled_at = instant;
    self.unix.as_secs()
  }
}

struct Outstanding {
  author: PublicKey,
  origin: Origin,
  slot: Weak<()>,
}

struct SourceBudget {
  total: TokenBucket,
  known_clients: Option<Shares<PublicKey>>,
}

impl SourceBudget {
  fn allows(&mut self, author: &PublicKey, rate: u32, burst: u32, now: Instant) -> bool {
    self.total.available(now, rate, burst)
      && self.known_clients.as_mut().is_none_or(|clients| {
        clients.prune(now);
        clients.allows(
          author,
          clients.share(author, Share::new(rate)),
          burst / rate,
          now,
        )
      })
  }

  fn charge(&mut self, author: PublicKey, rate: u32, burst: u32, now: Instant) {
    self.total.take_with_burst(now, rate, burst);
    if let Some(clients) = &mut self.known_clients {
      clients.charge(
        author,
        clients.share(&author, Share::new(rate)),
        burst / rate,
        now,
      );
    }
  }
}

impl Inbox {
  pub(super) fn new(
    sender: mpsc::Sender<RelayRequest>,
    config: &RelayConfig,
    known_clients: Option<Arc<dyn KnownClients>>,
  ) -> Self {
    let now = Instant::now();
    let rate = config.signer_requests_total_per_second;
    let reserved = if known_clients.is_some() {
      rate.div_ceil(2)
    } else {
      0
    };
    let unknown = rate - reserved;
    Self {
      sender,
      known_clients,
      state: Mutex::new(RequestState {
        clock: ReplayClock {
          unix: Duration::from_secs(Timestamp::now().as_secs()),
          sampled_at: now,
        },
        global_rate: TokenBucket::new(now, rate),
        unknown_rate: FairRate::new(now, unknown),
        known_rate: FairRate::new(now, reserved),
        known_demand: HashMap::new(),
        expirations: BTreeMap::new(),
        replay_counts: HashMap::new(),
        connections: HashMap::new(),
        connection_refills: BTreeSet::new(),
        outstanding: Vec::new(),
        prune_at: now,
        authors: HashMap::new(),
        sources: HashMap::new(),
        strangers: Shares::new(now),
        stranger_keys: Shares::new(now),
      }),
      queue_full: AtomicU64::new(0),
      pressure: AtomicU64::new(0),
    }
  }

  pub(super) fn enqueue(
    &self,
    config: &RelayConfig,
    source: impl Into<Sender>,
    signer: PublicKey,
    event: &Arc<Event>,
    relay: RelayRef,
  ) -> Result<(), &'static str> {
    let result = self.try_enqueue(config, source, signer, event, relay);
    if let Err(reason) = result {
      if reason == QUEUE_FULL {
        warn_overload(&self.queue_full, reason);
      } else if reason.starts_with("rate-limited:") || reason.starts_with("error:") {
        warn_overload(&self.pressure, reason);
      }
    }
    result
  }

  fn is_known(&self, signer: &PublicKey, author: &PublicKey) -> bool {
    self
      .known_clients
      .as_ref()
      .is_some_and(|clients| clients.is_known(signer, author))
  }

  /// Sorts an event from an outside relay before its signature is checked: whether its author, as
  /// claimed, is connected to `signer`. `None` for a request that would be refused as old or as a
  /// duplicate, so that repeating a connected app's requests does not use up that app's rate.
  pub(super) fn screen(
    &self,
    config: &RelayConfig,
    signer: &PublicKey,
    event: &Event,
  ) -> Option<bool> {
    let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
    state.check_new(config, event, Instant::now()).ok()?;
    drop(state);
    Some(self.is_known(signer, &event.pubkey))
  }

  fn try_enqueue(
    &self,
    config: &RelayConfig,
    source: impl Into<Sender>,
    signer: PublicKey,
    event: &Arc<Event>,
    relay: RelayRef,
  ) -> Result<(), &'static str> {
    let Sender {
      ip: source,
      ticketed,
    } = source.into();
    let session = self
      .known_clients
      .as_ref()
      .map(|clients| clients.state(&signer, &event.pubkey));
    let known = session == Some(Some(ClientState::Known));
    let stranger = session.is_some() && !known;
    // Blocked wins over a ticket. An app that logged out hears from the device that it did.
    let rings = match session {
      Some(Some(ClientState::Blocked)) => false,
      Some(None) => ticketed,
      Some(Some(ClientState::Known | ClientState::LoggedOut)) | None => true,
    };
    let source = match &relay {
      RelayRef::External(url) if !known => Source::External {
        url: Arc::from(url.as_str()),
        signer,
      },
      _ => Source::Ip(source),
    };
    let origin = (known.then_some(signer), source);
    let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
    let origin = state
      .replay_counts
      .get_key_value(&origin)
      .map_or(origin, |(active, _)| active.clone());
    let instant = Instant::now();
    // First, so that whoever sends somebody else's old request again gets the same answer about every app.
    let expiration = state.check_new(config, event, instant)?;
    if !rings {
      return Err(REFUSED);
    }
    let connection = (signer, event.pubkey);
    let at_once = config.signer_requests_unconnected_at_once;
    let (all, one) = (
      Share::every(STRANGERS_REFILL),
      Share::every(STRANGER_REFILL),
    );
    let all_burst = at_once.saturating_mul(STRANGERS_REFILL);
    let one_burst = (at_once - at_once / 4).saturating_mul(STRANGER_REFILL);
    if stranger
      && !(state.strangers.allows(&signer, all, all_burst, instant)
        && state
          .stranger_keys
          .allows(&connection, one, one_burst, instant))
    {
      return Err(NOT_CONNECTED);
    }
    state.check_replay_room(config, &origin)?;
    state.check_connection(connection, config.signer_replay_capacity, instant)?;

    let permit = self.sender.try_reserve().map_err(|error| match error {
      mpsc::error::TrySendError::Full(()) => QUEUE_FULL,
      mpsc::error::TrySendError::Closed(()) => "error: signer request handler is unavailable",
    })?;
    let capacity = self.sender.max_capacity();
    state.check_outstanding(
      capacity,
      self.known_clients.is_some(),
      &origin,
      event.pubkey,
    )?;
    let rate = config.signer_requests_per_second;
    let global = config.signer_requests_total_per_second;
    state.check_sender(rate, &origin, event.pubkey, instant)?;
    if !state.global_rate.available(instant, global, global)
      || !state.take_share(&origin, event.pubkey, instant)
    {
      return Err(GLOBAL_RATE);
    }
    state.global_rate.take(instant, global);
    state.charge_sender(rate, &origin, event.pubkey, instant);
    if stranger {
      state.strangers.prune_full(all, all_burst, instant);
      state.strangers.charge(signer, all, all_burst, instant);
      state.stranger_keys.prune_full(one, one_burst, instant);
      state
        .stranger_keys
        .charge(connection, one, one_burst, instant);
    }

    let slot = Arc::new(());
    state.outstanding.push(Outstanding {
      author: event.pubkey,
      origin: origin.clone(),
      slot: Arc::downgrade(&slot),
    });
    state.expirations.insert(expiration, origin.clone());
    *state.replay_counts.entry(origin).or_default() += 1;
    permit.send(RelayRequest {
      signer,
      event: Arc::clone(event),
      relay,
      _slot: slot,
    });
    state.charge_connection(connection, instant);
    Ok(())
  }
}

impl RequestState {
  /// The key of a new request in the replay record.
  fn check_new(
    &mut self,
    config: &RelayConfig,
    event: &Event,
    instant: Instant,
  ) -> Result<(u64, EventId), &'static str> {
    let now = self.clock.now(instant, Timestamp::now().as_secs());
    let created_at = event.created_at.as_secs();
    let past = u64::from(config.signer_request_clock_skew_seconds);
    let future = u64::from(config.signer_request_future_skew_seconds);
    if created_at < now.saturating_sub(past) || created_at > now.saturating_add(future) {
      return Err("invalid: signer request timestamp outside the allowed window");
    }
    self.expire(now);
    let expiration = (created_at.saturating_add(past), event.id);
    if self.expirations.contains_key(&expiration) {
      return Err(DUPLICATE);
    }
    Ok(expiration)
  }

  fn check_connection(
    &mut self,
    connection: ConnectionKey,
    capacity: usize,
    now: Instant,
  ) -> Result<(), &'static str> {
    while let Some(&(full_at, key)) = self.connection_refills.first() {
      if full_at > now {
        break;
      }
      self.connection_refills.pop_first();
      self.connections.remove(&key);
    }
    match self.connections.get(&connection) {
      Some(bucket) if !bucket.available(now, CONNECTION_PER_SECOND, CONNECTION_BURST) => {
        Err(CONNECTION_RATE)
      }
      None if self.connections.len() >= capacity => Err(CONNECTION_CAPACITY),
      _ => Ok(()),
    }
  }

  fn charge_connection(&mut self, connection: ConnectionKey, now: Instant) {
    let bucket = match self.connections.entry(connection) {
      Entry::Occupied(entry) => {
        let full_at = entry.get().full_at(CONNECTION_PER_SECOND, CONNECTION_BURST);
        self.connection_refills.remove(&(full_at, connection));
        entry.into_mut()
      }
      Entry::Vacant(entry) => entry.insert(TokenBucket::with_burst(now, CONNECTION_BURST)),
    };
    bucket.take_with_burst(now, CONNECTION_PER_SECOND, CONNECTION_BURST);
    self.connection_refills.insert((
      bucket.full_at(CONNECTION_PER_SECOND, CONNECTION_BURST),
      connection,
    ));
  }

  fn check_replay_room(&self, config: &RelayConfig, source: &Origin) -> Result<(), &'static str> {
    let capacity = config.signer_replay_capacity;
    let used = self.expirations.len();
    if used >= capacity {
      return Err("rate-limited: signer replay cache is full");
    }
    let from_source = self.replay_counts.get(source).copied().unwrap_or_default();
    if from_source >= config.signer_replay_capacity_per_source {
      return Err("rate-limited: signer replay cache is full for this source");
    }
    let shared = capacity - capacity.div_ceil(8);
    if used >= shared {
      // Leave a share available for an origin that has no records yet. Existing
      // sources above their equal share have to wait for their records to expire.
      let fair_share = (shared / self.replay_counts.len().saturating_add(1)).max(1);
      if from_source >= fair_share {
        return Err("rate-limited: signer replay cache share reached for this source");
      }
    }
    Ok(())
  }

  fn expire(&mut self, now: u64) {
    while self
      .expirations
      .first_key_value()
      .is_some_and(|(&(expiry, _), _)| expiry < now)
    {
      let Some((_, source)) = self.expirations.pop_first() else {
        break;
      };
      if let Entry::Occupied(mut count) = self.replay_counts.entry(source) {
        *count.get_mut() -= 1;
        if *count.get() == 0 {
          count.remove();
        }
      }
    }
  }

  fn check_outstanding(
    &mut self,
    capacity: usize,
    reserve_for_known: bool,
    origin: &Origin,
    author: PublicKey,
  ) -> Result<(), &'static str> {
    self
      .outstanding
      .retain(|request| request.slot.strong_count() > 0);
    if self.outstanding.len() >= capacity {
      return Err("rate-limited: signer processing capacity reached");
    }
    let author_in_flight = self
      .outstanding
      .iter()
      .filter(|request| request.author == author)
      .count();
    let source_in_flight = self
      .outstanding
      .iter()
      .filter(|request| &request.origin == origin)
      .count();
    let author_share = capacity / if origin.0.is_some() { 8 } else { 4 };
    if author_in_flight >= author_share.max(1) || source_in_flight >= (capacity / 2).max(1) {
      return Err("rate-limited: too many outstanding requests from sender");
    }

    if reserve_for_known
      && origin.0.is_none()
      && self
        .outstanding
        .iter()
        .filter(|request| request.origin.0.is_none())
        .count()
        >= (capacity / 2).max(1)
    {
      return Err("rate-limited: signer request queue reserved for known clients");
    }
    if origin.0.is_some()
      && self
        .outstanding
        .iter()
        .filter(|request| request.origin.0 == origin.0)
        .count()
        >= (capacity / 4).max(1)
    {
      return Err("rate-limited: too many outstanding requests for signer");
    }
    Ok(())
  }

  fn check_sender(
    &mut self,
    rate: u32,
    origin: &Origin,
    author: PublicKey,
    now: Instant,
  ) -> Result<(), &'static str> {
    let (author_burst, source_rate, source_burst) = sender_limits(rate);
    if now >= self.prune_at {
      self
        .authors
        .retain(|_, bucket| !bucket.full_with_burst(now, rate, author_burst));
      self
        .sources
        .retain(|_, budget| !budget.total.full_with_burst(now, source_rate, source_burst));
      self.known_demand.retain(|_, usage| {
        usage.prune(now);
        !usage.is_empty()
      });
      self.prune_at = now + Duration::from_secs(1);
    }
    if self
      .authors
      .get(&author)
      .is_some_and(|bucket| !bucket.available(now, rate, author_burst))
      || self
        .sources
        .get_mut(origin)
        .is_some_and(|budget| !budget.allows(&author, source_rate, source_burst, now))
    {
      return Err("rate-limited: too many signer requests from sender");
    }
    Ok(())
  }

  fn charge_sender(&mut self, rate: u32, origin: &Origin, author: PublicKey, now: Instant) {
    let (author_burst, source_rate, source_burst) = sender_limits(rate);
    self
      .authors
      .entry(author)
      .or_insert_with(|| TokenBucket::with_burst(now, author_burst))
      .take_with_burst(now, rate, author_burst);
    self
      .sources
      .entry(origin.clone())
      .or_insert_with(|| SourceBudget {
        total: TokenBucket::with_burst(now, source_burst),
        known_clients: origin.0.map(|_| Shares::new(now)),
      })
      .charge(author, source_rate, source_burst, now);
  }

  fn take_share(&mut self, origin: &Origin, author: PublicKey, now: Instant) -> bool {
    let Some(signer) = origin.0 else {
      return self.unknown_rate.take(origin.1.clone(), now);
    };
    let account_budget = self.known_rate.share(&signer, now);
    let demand = self.known_demand.get_mut(&signer);
    let (client_budget, client_has_share) = if let Some(clients) = demand {
      clients.prune(now);
      let budget = clients.share(&author, account_budget);
      (budget, clients.allows(&author, budget, 1, now))
    } else {
      (account_budget.split(1), true)
    };
    let login_shortfall = client_budget.burst_shortfall(LOGIN_BURST);
    if !self
      .known_rate
      .take_with_slack(signer, client_has_share, login_shortfall, now)
    {
      return false;
    }
    self
      .known_demand
      .entry(signer)
      .or_insert_with(|| Shares::new(now))
      .charge(author, client_budget, 1, now);
    true
  }
}

fn sender_limits(rate: u32) -> (u32, u32, u32) {
  // Permit the login burst while preserving the configured sustained rate.
  let burst = if rate == 1 { 1 } else { rate.saturating_mul(4) };
  (burst, rate.saturating_mul(2), burst.saturating_mul(2))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use nostr::prelude::{EventBuilder, FinalizeEvent as _, Keys, Kind, Tag};

  use super::*;
  use crate::relay::connections::Connections;

  fn request(author: &Keys, signer: PublicKey, timestamp: Timestamp, content: &str) -> Arc<Event> {
    Arc::new(
      EventBuilder::new(Kind::NostrConnect, content)
        .tag(Tag::public_key(signer))
        .custom_created_at(timestamp)
        .finalize(author)
        .unwrap(),
    )
  }

  #[tokio::test(start_paused = true)]
  async fn connection_limit_combines_origins_and_only_charges_admitted_requests() {
    let config = RelayConfig {
      signer_requests_per_second: 1_000,
      signer_requests_total_per_second: 10_000,
      ..RelayConfig::default()
    };
    let client = Keys::generate();
    let signer = Keys::generate().public_key();
    let known_client = Keys::generate();
    let known_signer = Keys::generate().public_key();
    let known = Arc::new(Known::new([
      (known_signer, known_client.public_key()),
      (signer, client.public_key()),
    ]));
    let (sender, mut receiver) = mpsc::channel(1);
    let inbox = Inbox::new(sender, &config, Some(known));
    let a = IpAddr::from([192, 0, 2, 1]);
    let b = IpAddr::from([192, 0, 2, 2]);
    let timestamp = Timestamp::now();
    for index in 0..CONNECTION_BURST {
      let event = request(&client, signer, timestamp, &index.to_string());
      let (source, relay) = match index % 3 {
        0 => (a, RelayRef::BuiltIn),
        1 => (b, RelayRef::BuiltIn),
        _ => (b, RelayRef::External("wss://other.example".into())),
      };
      inbox
        .try_enqueue(&config, source, signer, &event, relay)
        .unwrap();
      assert_eq!(
        inbox.try_enqueue(&config, b, signer, &event, RelayRef::BuiltIn),
        Err(DUPLICATE)
      );
      if index == CONNECTION_BURST - 2 {
        let next = request(&client, signer, timestamp, "queue full");
        assert_eq!(
          inbox.try_enqueue(&config, b, signer, &next, RelayRef::BuiltIn),
          Err(QUEUE_FULL)
        );
      }
      assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
    }
    let overflow = request(&client, signer, timestamp, "connection exhausted");
    assert_eq!(
      inbox.try_enqueue(&config, a, signer, &overflow, RelayRef::BuiltIn),
      Err(CONNECTION_RATE)
    );
    {
      let state = inbox.state.lock().unwrap();
      assert_eq!(state.expirations.len(), CONNECTION_BURST as usize);
      assert_eq!(state.connections.len(), 1);
    }
    let known_request = request(&known_client, known_signer, timestamp, "known reservation");
    inbox
      .try_enqueue(&config, a, known_signer, &known_request, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    let different_b = request(&client, known_signer, timestamp, "independent B");
    inbox
      .try_enqueue(&config, a, known_signer, &different_b, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    let different_c = request(&known_client, signer, timestamp, "independent C");
    inbox
      .try_enqueue(&config, a, signer, &different_c, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    tokio::time::advance(Duration::from_millis(500)).await;
    inbox
      .try_enqueue(&config, a, signer, &overflow, RelayRef::BuiltIn)
      .unwrap();
  }

  #[tokio::test(start_paused = true)]
  async fn connection_table_has_its_own_capacity_and_removes_full_buckets() {
    let (sender, _receiver) = mpsc::channel(1);
    let inbox = Inbox::new(sender, &RelayConfig::default(), None);
    let first = (Keys::generate().public_key(), Keys::generate().public_key());
    let second = (first.0, Keys::generate().public_key());
    {
      let mut state = inbox.state.lock().unwrap();
      let now = Instant::now();
      state.check_connection(first, 1, now).unwrap();
      state.charge_connection(first, now);
      assert_eq!(
        state.check_connection(second, 1, now),
        Err(CONNECTION_CAPACITY)
      );
      assert!(state.expirations.is_empty());
    }
    tokio::time::advance(Duration::from_millis(500)).await;
    let mut state = inbox.state.lock().unwrap();
    state.check_connection(second, 1, Instant::now()).unwrap();
    assert!(state.connections.is_empty());
    assert!(state.connection_refills.is_empty());
  }

  #[test]
  fn clock_rollback_cannot_extend_replay_retention_or_reopen_expired_ids() {
    let start = Instant::now();
    let mut clock = ReplayClock {
      unix: Duration::from_secs(100),
      sampled_at: start,
    };
    assert_eq!(clock.now(start + Duration::from_millis(500), 100), 100);
    assert_eq!(clock.now(start + Duration::from_millis(1_100), 90), 101);
    assert_eq!(clock.now(start + Duration::from_millis(2_100), 120), 120);
    assert_eq!(clock.now(start + Duration::from_millis(3_100), 100), 121);
  }

  #[tokio::test(start_paused = true)]
  async fn global_bucket_caps_admission_across_4096_sources_reusing_64_slots() {
    const SLOTS: u16 = 64;
    const SOURCES: u16 = 4_096;
    let config = RelayConfig {
      max_connections: usize::from(SLOTS),
      ..RelayConfig::default()
    };
    let registry = Arc::new(Connections::default());
    let (sender, mut receiver) = mpsc::channel(8);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let timestamp = Timestamp::now();
    let mut accepted = 0;
    let burst = || {
      let mut events = Vec::new();
      for author in [Keys::generate(), Keys::generate()] {
        for index in 0..config.signer_requests_per_second {
          events.push(request(&author, signer, timestamp, &index.to_string()));
        }
      }
      events
    };
    let denied_burst = burst();

    // Drive the production admission and connection accounting without network
    // or scheduling latency influencing the result.
    for start in (0..SOURCES).step_by(usize::from(SLOTS)) {
      let connections: Vec<_> = (start..start + SLOTS)
        .map(|prefix| {
          let source = IpAddr::from([0x2001, 0xdb8, 0, prefix, 0, 0, 0, 0]);
          registry.connect(source, &config).unwrap()
        })
        .collect();
      for (connection, _) in &connections {
        if accepted == config.signer_requests_total_per_second {
          for event in &denied_burst {
            assert_eq!(
              inbox.try_enqueue(&config, connection.source, signer, event, RelayRef::BuiltIn),
              Err(GLOBAL_RATE)
            );
          }
        } else {
          for event in burst() {
            match inbox.try_enqueue(
              &config,
              connection.source,
              signer,
              &event,
              RelayRef::BuiltIn,
            ) {
              Ok(()) => {
                assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
                accepted += 1;
              }
              Err(GLOBAL_RATE) => {}
              Err(reason) => panic!("{reason}"),
            }
          }
        }
      }
    }
    assert_eq!(accepted, 1_024);
    assert_eq!(inbox.state.lock().unwrap().expirations.len(), 1_024);
    assert!(matches!(
      receiver.try_recv(),
      Err(mpsc::error::TryRecvError::Empty)
    ));

    tokio::time::advance(Duration::from_secs(1)).await;
    let event = request(&Keys::generate(), signer, timestamp, "after replenishment");
    let source = IpAddr::from([192, 0, 2, 1]);
    inbox
      .try_enqueue(&config, source, signer, &event, RelayRef::BuiltIn)
      .unwrap();
  }

  #[test]
  fn pressured_cache_preserves_room_for_sources_with_fewer_records() {
    // Exercise the hard-cap fallback independently of the configured global rate.
    let config = RelayConfig {
      signer_replay_capacity: 8,
      signer_replay_capacity_per_source: 8,
      signer_requests_per_second: 8,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let timestamp = Timestamp::now();
    let heavy = IpAddr::from([192, 0, 2, 1]);
    let light = IpAddr::from([192, 0, 2, 2]);
    for index in 0..7 {
      let event = request(&author, signer, timestamp, &index.to_string());
      inbox
        .enqueue(&config, heavy, signer, &event, RelayRef::BuiltIn)
        .unwrap();
      drop(receiver.try_recv().unwrap());
    }
    let event = request(&author, signer, timestamp, "at soft limit");
    assert_eq!(
      inbox.enqueue(&config, heavy, signer, &event, RelayRef::BuiltIn),
      Err("rate-limited: signer replay cache share reached for this source")
    );
    inbox
      .enqueue(&config, light, signer, &event, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    assert_eq!(
      inbox.enqueue(&config, heavy, signer, &event, RelayRef::BuiltIn),
      Err("duplicate: signer request already accepted")
    );
  }

  #[test]
  fn inbox_reserves_room_for_other_authors_and_sources() {
    let config = RelayConfig::default();
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let another = Keys::generate();
    let third = Keys::generate();
    let first_ip = IpAddr::from([192, 0, 2, 1]);
    let other_ip = IpAddr::from([192, 0, 2, 2]);
    let now = Timestamp::now();

    let first = request(&author, signer, now, "first author");
    inbox
      .enqueue(&config, first_ip, signer, &first, RelayRef::BuiltIn)
      .unwrap();
    let in_progress = receiver.try_recv().unwrap();
    let retry = request(&author, signer, now, "same author from a different IP");
    assert!(
      inbox
        .enqueue(&config, other_ip, signer, &retry, RelayRef::BuiltIn)
        .unwrap_err()
        .starts_with("rate-limited:")
    );

    let second = request(&another, signer, now, "one more author from the first IP");
    inbox
      .enqueue(&config, first_ip, signer, &second, RelayRef::BuiltIn)
      .unwrap();
    let from_third = request(
      &third,
      signer,
      now,
      "rotate keys but keep using the same IP",
    );
    assert!(
      inbox
        .enqueue(&config, first_ip, signer, &from_third, RelayRef::BuiltIn)
        .unwrap_err()
        .starts_with("rate-limited:")
    );
    inbox
      .enqueue(&config, other_ip, signer, &from_third, RelayRef::BuiltIn)
      .unwrap();
    drop(in_progress);
    inbox
      .enqueue(&config, other_ip, signer, &retry, RelayRef::BuiltIn)
      .unwrap();
  }

  #[test]
  fn inbox_rejects_replays_and_out_of_window_requests_without_eviction() {
    let config = RelayConfig {
      signer_replay_capacity: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let now = Timestamp::now();
    let old = Timestamp::from_secs(now.as_secs() - 700);
    let future = Timestamp::from_secs(now.as_secs() + 100);
    let first_ip = IpAddr::from([192, 0, 2, 1]);
    let other_ip = IpAddr::from([192, 0, 2, 2]);
    let first = request(&author, signer, now, "accepted once");
    inbox
      .enqueue(&config, first_ip, signer, &first, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    assert!(
      inbox
        .enqueue(&config, other_ip, signer, &first, RelayRef::BuiltIn)
        .unwrap_err()
        .starts_with("duplicate:")
    );
    for timestamp in [old, future] {
      let outside = request(&author, signer, timestamp, "outside the timestamp window");
      assert!(
        inbox
          .enqueue(&config, first_ip, signer, &outside, RelayRef::BuiltIn)
          .unwrap_err()
          .starts_with("invalid:")
      );
    }
    let other = request(&author, signer, now, "cache has no room");
    assert_eq!(
      inbox.enqueue(&config, first_ip, signer, &other, RelayRef::BuiltIn),
      Err("rate-limited: signer replay cache is full")
    );
    assert!(
      inbox
        .enqueue(&config, first_ip, signer, &first, RelayRef::BuiltIn)
        .unwrap_err()
        .starts_with("duplicate:")
    );
    assert!(matches!(
      receiver.try_recv(),
      Err(mpsc::error::TryRecvError::Empty)
    ));
  }

  #[test]
  fn replay_record_limit_is_separate_for_each_source_and_expires() {
    let config = RelayConfig {
      signer_replay_capacity_per_source: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let now = Timestamp::now();
    let first_source = IpAddr::from([192, 0, 2, 1]);
    let second_source = IpAddr::from([192, 0, 2, 2]);

    let first = request(&author, signer, now, "first source");
    inbox
      .enqueue(&config, first_source, signer, &first, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    let second = request(&author, signer, now, "different ID");
    assert_eq!(
      inbox.enqueue(&config, first_source, signer, &second, RelayRef::BuiltIn),
      Err("rate-limited: signer replay cache is full for this source")
    );
    inbox
      .enqueue(&config, second_source, signer, &second, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());

    let expiry = now.as_secs() + u64::from(config.signer_request_clock_skew_seconds);
    {
      let mut state = inbox.state.lock().unwrap();
      state.expire(expiry);
      assert_eq!(state.replay_counts.len(), 2);
      state.clock.unix = Duration::from_secs(expiry + 1);
    }
    let fresh = request(
      &author,
      signer,
      Timestamp::from_secs(expiry + 1),
      "after expiry",
    );
    inbox
      .enqueue(&config, first_source, signer, &fresh, RelayRef::BuiltIn)
      .unwrap();
    assert!(
      inbox
        .enqueue(&config, second_source, signer, &first, RelayRef::BuiltIn)
        .unwrap_err()
        .starts_with("invalid:")
    );
    let state = inbox.state.lock().unwrap();
    assert_eq!(state.replay_counts.len(), 1);
    assert_eq!(state.expirations.len(), 1);
  }

  #[test]
  fn author_rate_still_applies_if_the_handler_keeps_up() {
    let config = RelayConfig {
      signer_requests_per_second: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config, None);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let ip = IpAddr::from([192, 0, 2, 1]);
    let now = Timestamp::now();
    let first = request(&author, signer, now, "first");
    let second = request(&author, signer, now, "second");
    inbox
      .enqueue(&config, ip, signer, &first, RelayRef::BuiltIn)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    assert_eq!(
      inbox.enqueue(&config, ip, signer, &second, RelayRef::BuiltIn),
      Err("rate-limited: too many signer requests from sender")
    );
  }

  /// Everybody else logged out: they are let in without being connected.
  struct Known(std::sync::RwLock<std::collections::HashSet<(PublicKey, PublicKey)>>);

  impl Known {
    fn new(keys: impl IntoIterator<Item = (PublicKey, PublicKey)>) -> Self {
      Self(std::sync::RwLock::new(keys.into_iter().collect()))
    }
  }

  impl KnownClients for Known {
    fn state(&self, signer: &PublicKey, client: &PublicKey) -> Option<ClientState> {
      let known = self.0.read().unwrap().contains(&(*signer, *client));
      Some(if known {
        ClientState::Known
      } else {
        ClientState::LoggedOut
      })
    }
  }

  #[tokio::test(start_paused = true)]
  async fn unknown_external_senders_share_only_their_relay_url_and_signer_budget() {
    let config = RelayConfig {
      signer_requests_per_second: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(64);
    let inbox = Inbox::new(sender, &config, Some(Arc::new(Known::new([]))));
    let relay_ip = IpAddr::from([192, 0, 2, 1]);
    let other_relay_ip = IpAddr::from([192, 0, 2, 2]);
    let a = Keys::generate().public_key();
    let b = Keys::generate().public_key();
    let submit = |ip, url: &str, signer| {
      let event = request(&Keys::generate(), signer, Timestamp::now(), "pairing");
      inbox.try_enqueue(&config, ip, signer, &event, RelayRef::External(url.into()))
    };
    let relay = "wss://relay.test";
    for _ in 0..2 {
      submit(relay_ip, relay, a).unwrap();
      assert_eq!(receiver.try_recv().unwrap().signer, a);
    }
    assert_eq!(
      submit(other_relay_ip, relay, a),
      Err("rate-limited: too many signer requests from sender")
    );
    submit(relay_ip, relay, b).unwrap();
    assert_eq!(receiver.try_recv().unwrap().signer, b);
    submit(relay_ip, "wss://other.test", a).unwrap();
    assert_eq!(receiver.try_recv().unwrap().signer, a);
  }

  #[tokio::test(start_paused = true)]
  async fn four_login_requests_fit_with_64_or_128_recently_active_known_accounts() {
    for count in [64, 128] {
      assert_login_bursts_fit(count, None).await;
    }
  }

  #[tokio::test(start_paused = true)]
  async fn four_login_requests_fit_while_another_client_of_the_same_signer_is_active() {
    for count in [128, 64] {
      let sibling = Keys::generate();
      assert_login_bursts_fit(count, Some(&sibling)).await;
    }
  }

  async fn assert_login_bursts_fit(count: usize, sibling: Option<&Keys>) {
    let config = RelayConfig::default();
    let timestamp = Timestamp::now();
    let ip = IpAddr::from([192, 0, 2, 1]);
    let accounts: Vec<_> = (0..count)
      .map(|_| (Keys::generate().public_key(), Keys::generate()))
      .collect();
    let (signer, client) = &accounts[0];
    let known = Known::new(
      accounts
        .iter()
        .map(|(b, c)| (*b, c.public_key()))
        .chain(sibling.map(|c| (*signer, c.public_key()))),
    );
    let (sender, mut receiver) = mpsc::channel(64);
    let inbox = Inbox::new(sender, &config, Some(Arc::new(known)));
    for round in 0..20 {
      for (b, c) in &accounts[1..] {
        let event = request(c, *b, timestamp, &round.to_string());
        inbox
          .enqueue(&config, ip, *b, &event, RelayRef::BuiltIn)
          .unwrap();
        assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
      }
      let steady = sibling.map(|c| request(c, *signer, timestamp, &format!("steady {round}")));
      if let Some(event) = &steady
        && round % 2 == 0
      {
        inbox
          .enqueue(&config, ip, *signer, event, RelayRef::BuiltIn)
          .unwrap();
        assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
      }
      let mut batch = Vec::new();
      for index in 0..4 {
        let event = request(client, *signer, timestamp, &format!("{round}/{index}"));
        let admitted = inbox.enqueue(&config, ip, *signer, &event, RelayRef::BuiltIn);
        assert_eq!(
          admitted,
          Ok(()),
          "{count} accounts, round {round}, request {index}"
        );
        let admitted = receiver.try_recv().unwrap();
        assert_eq!(admitted.event.id, event.id);
        batch.push(admitted);
      }
      if let Some(event) = &steady
        && round % 2 != 0
      {
        inbox
          .enqueue(&config, ip, *signer, event, RelayRef::BuiltIn)
          .unwrap();
        assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
      }
      // Exercise the documented queue capacity while the first four
      // requests are still being processed, then return their slots.
      drop(batch);
      tokio::time::advance(Duration::from_secs(1)).await;
    }
  }

  #[tokio::test(start_paused = true)]
  async fn strangers_share_one_allowance_and_a_refusal_costs_them_nothing() {
    let config = RelayConfig::default();
    let signer = Keys::generate().public_key();
    let (sender, mut receiver) = mpsc::channel(64);
    let inbox = Inbox::new(sender, &config, Some(Arc::new(Known::new([]))));
    let (start, clock) = (Timestamp::now(), Instant::now());
    let mut submit = |author: &Keys, source: u8, content: &str| {
      let event = request(author, signer, start + clock.elapsed(), content);
      let ip = IpAddr::from([192, 0, 2, source]);
      let result = inbox.try_enqueue(&config, ip, signer, &event, RelayRef::BuiltIn);
      if result.is_ok() {
        drop(receiver.try_recv().unwrap());
        // Sent again, it is a duplicate and takes no second place.
        assert_eq!(
          inbox.try_enqueue(&config, ip, signer, &event, RelayRef::BuiltIn),
          Err(DUPLICATE)
        );
      }
      result
    };

    // An app that sends its connect three times, and another new app right after it.
    let first = Keys::generate();
    for index in 0..3 {
      submit(&first, 1, &format!("connect {index}")).unwrap();
    }
    assert_eq!(submit(&first, 1, "one more"), Err(NOT_CONNECTED));
    submit(&Keys::generate(), 2, "second app").unwrap();

    // Ten minutes of many keys from many addresses. A new app keeps trying all the time.
    let strangers: Vec<_> = (0..40).map(|_| Keys::generate()).collect();
    let new_app = Keys::generate();
    let mut admitted = Vec::new();
    for second in 0..600_u32 {
      for index in 0..4_u32 {
        let number = second * 4 + index;
        let key = &strangers[number as usize % strangers.len()];
        if submit(key, (number % 40) as u8, &number.to_string()).is_ok() {
          admitted.push(second);
        }
      }
      assert_eq!(
        submit(&new_app, 200, &format!("try {second}")),
        Err(NOT_CONNECTED)
      );
      tokio::time::advance(Duration::from_secs(1)).await;
    }
    assert!((29..=30).contains(&admitted.len()), "{}", admitted.len());
    assert!(admitted.windows(2).all(|pair| pair[1] - pair[0] >= 20));
    assert!(inbox.state.lock().unwrap().stranger_keys.len() <= 13);

    // The flood stops. Within 20 seconds the new app has its place and all of its own share.
    tokio::time::advance(Duration::from_secs(19)).await;
    submit(&new_app, 200, "after the flood").unwrap();
    for index in 0..2 {
      tokio::time::advance(Duration::from_secs(20)).await;
      submit(&new_app, 200, &format!("retry {index}")).unwrap();
    }
    tokio::time::advance(Duration::from_secs(200)).await;
    submit(&first, 1, "much later").unwrap();
    assert_eq!(inbox.state.lock().unwrap().stranger_keys.len(), 1);
  }

  #[tokio::test(start_paused = true)]
  async fn known_client_survives_reviewed_connection_churn_and_source_pressure() {
    // Model the review's 8 and 64 rotating connections, and the source count
    // needed to exhaust the old shared bucket. Drive the real connection and
    // inbox state on paused time so this test does not depend on machine speed.
    // By default the allowance for unknown clients holds them back long before that. With a high
    // setting only the room that is kept for known clients protects them.
    for slots in [8_u16, 64, 128] {
      let config = RelayConfig {
        max_connections: 129,
        signer_requests_unconnected_at_once: u32::MAX,
        ..RelayConfig::default()
      };
      let signer = Keys::generate().public_key();
      let client = Keys::generate();
      let known = Arc::new(Known::new([(signer, client.public_key())]));
      let (sender, mut receiver) = mpsc::channel(32);
      let inbox = Inbox::new(sender, &config, Some(known));
      let connections = Arc::new(Connections::default());
      let client_ip = IpAddr::from([192, 0, 2, 2]);
      let (_legitimate, _queues) = connections.connect(client_ip, &config).unwrap();
      let attack_keys: Vec<_> = (0..128).map(|_| Keys::generate()).collect();
      let timestamp = Timestamp::now();
      let mut ticks_limited = 0;
      let mut admitted = 0;
      let mut known_admitted = 0;
      for tick in 0..10_u16 {
        let mut unknown_limited = false;
        for start in (0..128).step_by(usize::from(slots)) {
          let active: Vec<_> = (start..start + slots)
            .map(|prefix| {
              let source = IpAddr::from([0x2001, 0xdb8, 0, prefix, 0, 0, 0, 0]);
              connections.connect(source, &config).unwrap()
            })
            .collect();
          for (index, (connection, _)) in active.iter().enumerate() {
            let prefix = index + usize::from(start);
            let key = &attack_keys[prefix];
            for number in 0..4 {
              let event = request(key, signer, timestamp, &format!("{tick}/{number}"));
              match inbox.try_enqueue(
                &config,
                connection.source,
                signer,
                &event,
                RelayRef::BuiltIn,
              ) {
                Ok(()) => {
                  assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
                  admitted += 1;
                }
                Err(GLOBAL_RATE) => unknown_limited = true,
                Err("rate-limited: too many signer requests from sender") => {}
                Err(reason) => panic!("{reason}"),
              }
            }
          }
          if start + slots == 128 && tick % 2 == 0 {
            let batch: Vec<_> = (0..4)
              .map(|index| {
                let legit = request(
                  &client,
                  signer,
                  timestamp,
                  &format!("legitimate {tick}/{index}"),
                );
                assert_eq!(
                  inbox.try_enqueue(&config, client_ip, signer, &legit, RelayRef::BuiltIn),
                  Ok(()),
                  "{slots} connections, tick {tick}, request {index}"
                );
                let accepted = receiver.try_recv().unwrap();
                assert_eq!(accepted.event.id, legit.id);
                accepted
              })
              .collect();
            known_admitted += batch.len();
          }
        }
        ticks_limited += usize::from(unknown_limited);
        tokio::time::advance(Duration::from_millis(500)).await;
      }
      assert!(
        ticks_limited >= 9,
        "{slots} connections: {ticks_limited} saturated ticks"
      );
      assert!(admitted > 512);
      assert_eq!(known_admitted, 20);
    }
  }

  #[tokio::test(start_paused = true)]
  async fn known_budget_is_shared_between_signers_and_clients_on_the_same_source() {
    let config = RelayConfig {
      signer_requests_total_per_second: 32,
      ..RelayConfig::default()
    };
    let a = Keys::generate().public_key();
    let b = Keys::generate().public_key();
    let clients: Vec<_> = (0..8).map(|_| Keys::generate()).collect();
    let account_a = clients[..7].iter().map(|keys| (a, keys.public_key()));
    let account_b = (b, clients[7].public_key());
    let known = Arc::new(Known::new(account_a.chain([account_b])));
    let (sender, mut receiver) = mpsc::channel(32);
    let inbox = Inbox::new(sender, &config, Some(known.clone()));
    let ip = IpAddr::from([192, 0, 2, 2]);
    let timestamp = Timestamp::now();
    let submit = |author: &Keys, signer, content: &str| {
      let event = request(author, signer, timestamp, content);
      inbox.try_enqueue(&config, ip, signer, &event, RelayRef::BuiltIn)
    };
    for index in 0..3 {
      submit(&clients[0], a, &index.to_string()).unwrap();
      drop(receiver.try_recv().unwrap());
    }
    assert_eq!(
      submit(&clients[0], a, "beyond the client share"),
      Err(GLOBAL_RATE)
    );
    for index in 0..3 {
      submit(&clients[1], a, &index.to_string()).unwrap();
      drop(receiver.try_recv().unwrap());
    }
    submit(&clients[2], a, "last in the account share").unwrap();
    drop(receiver.try_recv().unwrap());
    assert_eq!(
      submit(&clients[3], a, "beyond the account share"),
      Err(GLOBAL_RATE)
    );
    submit(&clients[7], b, "independent account").unwrap();
    assert_eq!(receiver.try_recv().unwrap().signer, b);

    // Revoking the session immediately removes its access to known credit.
    known.0.write().unwrap().remove(&account_b);
    for index in 0..3 {
      submit(&clients[7], b, &format!("now unknown {index}")).unwrap();
      drop(receiver.try_recv().unwrap());
    }
    assert_eq!(
      submit(&clients[7], b, "beyond the share of one stranger"),
      Err(NOT_CONNECTED)
    );
  }

  #[tokio::test(start_paused = true)]
  async fn sequential_known_clients_keep_their_share_with_sixty_four_active_accounts() {
    let config = RelayConfig::default();
    let signer = Keys::generate().public_key();
    let clients: Vec<_> = (0..7).map(|_| Keys::generate()).collect();
    let others: Vec<_> = (0..63)
      .map(|_| (Keys::generate().public_key(), Keys::generate()))
      .collect();
    let known = others
      .iter()
      .map(|(b, c)| (*b, c.public_key()))
      .chain(clients.iter().map(|c| (signer, c.public_key())));
    let (sender, mut receiver) = mpsc::channel(64);
    let inbox = Inbox::new(sender, &config, Some(Arc::new(Known::new(known))));
    let timestamp = Timestamp::now();
    let ip = IpAddr::from([192, 0, 2, 1]);
    let mut counts = [0; 7];
    for tick in 0..20 {
      for (b, c) in &others {
        let event = request(c, *b, timestamp, &tick.to_string());
        inbox
          .try_enqueue(&config, ip, *b, &event, RelayRef::BuiltIn)
          .unwrap();
        assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
      }
      for (client, total) in clients.iter().zip(&mut counts) {
        for number in 0..8 {
          let event = request(client, signer, timestamp, &format!("{tick}/{number}"));
          match inbox.try_enqueue(&config, ip, signer, &event, RelayRef::BuiltIn) {
            Ok(()) => {
              assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
              *total += 1;
            }
            Err(GLOBAL_RATE | "rate-limited: too many signer requests from sender") => {}
            Err(reason) => panic!("{reason}"),
          }
        }
      }
      tokio::time::advance(Duration::from_secs(1)).await;
    }
    // Protect the least-served clients. For every size of cohort, their
    // combined admissions must match or exceed the base (235fd34).
    counts.sort_unstable();
    let baseline = [18, 18, 18, 19, 21, 23, 23];
    for size in 1..=counts.len() {
      assert!(
        counts[..size].iter().sum::<usize>() >= baseline[..size].iter().sum::<usize>(),
        "{size} least-served clients: {counts:?}"
      );
    }
  }

  #[tokio::test(start_paused = true)]
  async fn established_signer_keeps_its_share_with_sixteen_other_busy_signers() {
    let config = RelayConfig::default();
    let others: Vec<_> = (0..16_u8)
      .map(|_| {
        let signer = Keys::generate().public_key();
        let clients: Vec<_> = (0..32_u8).map(|_| Keys::generate()).collect();
        (signer, clients)
      })
      .collect();
    let signer = Keys::generate().public_key();
    let client = Keys::generate();
    let known = others
      .iter()
      .flat_map(|(signer, clients)| {
        clients
          .iter()
          .map(move |client| (*signer, client.public_key()))
      })
      .chain([(signer, client.public_key())]);
    let (sender, mut receiver) = mpsc::channel(32);
    let inbox = Inbox::new(sender, &config, Some(Arc::new(Known::new(known))));
    let timestamp = Timestamp::now();
    let mut submit = |author: &Keys, target, ip, label: &str| {
      let event = request(author, target, timestamp, label);
      let result = inbox.try_enqueue(&config, ip, target, &event, RelayRef::BuiltIn);
      if result.is_ok() {
        assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
      }
      result
    };
    let client_ip = IpAddr::from([192, 0, 2, 1]);
    submit(&client, signer, client_ip, "established").unwrap();
    for (signer, clients) in &others {
      submit(
        &clients[0],
        *signer,
        IpAddr::from([198, 51, 100, 1]),
        "warmup",
      )
      .unwrap();
    }
    let mut busy_admitted = 0;
    for tick in 0..10 {
      for (other, clients) in &others {
        for (index, author) in (1..=32_u8).zip(clients) {
          let ip = IpAddr::from([198, 51, 100, index]);
          match submit(author, *other, ip, &tick.to_string()) {
            Ok(()) => busy_admitted += 1,
            Err(GLOBAL_RATE | "rate-limited: too many signer requests from sender") => {}
            Err(reason) => panic!("{reason}"),
          }
        }
      }
      submit(&client, signer, client_ip, &tick.to_string()).unwrap();
      tokio::time::advance(Duration::from_millis(500)).await;
    }
    assert!(busy_admitted > 1_700);
  }

  #[tokio::test(start_paused = true)]
  async fn a_sender_can_batch_sixteen_requests_and_refills_smoothly() {
    let config = RelayConfig::default();
    let (sender, mut receiver) = mpsc::channel(32);
    let inbox = Inbox::new(sender, &config, None);
    let author = Keys::generate();
    let signer = Keys::generate().public_key();
    let timestamp = Timestamp::now();
    let ip = IpAddr::from([192, 0, 2, 9]);
    let submit = |index: usize| {
      let event = request(&author, signer, timestamp, &index.to_string());
      inbox.try_enqueue(&config, ip, signer, &event, RelayRef::BuiltIn)
    };
    for index in 0..16 {
      submit(index).unwrap();
      drop(receiver.try_recv().unwrap());
    }
    assert!(submit(16).is_err());
    tokio::time::advance(Duration::from_millis(249)).await;
    assert!(submit(16).is_err());
    tokio::time::advance(Duration::from_millis(1)).await;
    submit(16).unwrap();
    assert!(submit(17).is_err());
  }
}
