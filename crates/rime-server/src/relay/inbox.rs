use std::{
  collections::{BTreeMap, HashMap, hash_map::Entry},
  net::IpAddr,
  sync::{Arc, Mutex, PoisonError, Weak, atomic::AtomicU64},
  time::Duration,
};

use nostr::prelude::{Event, EventId, PublicKey, Timestamp};
use tokio::{sync::mpsc, time::Instant};

use super::{RelayConfig, rate::TokenBucket, warn_overload};

const QUEUE_FULL: &str = "rate-limited: signer request queue is full";
const GLOBAL_RATE: &str = "rate-limited: relay signer request rate exceeded";

/// A verified kind 24133 request addressed to a local signer.
///
/// The NIP-46 handler owns decryption, parsing and authorization, including checking
/// the NIP-46 request ID after decryption. Drop the request after processing to free
/// its sender's slot. Clones keep the slot charged.
#[derive(Clone, Debug)]
pub struct RelayRequest {
  pub signer: PublicKey,
  pub event: Arc<Event>,
  _slot: Arc<()>,
}

pub(super) struct Inbox {
  sender: mpsc::Sender<RelayRequest>,
  state: Mutex<RequestState>,
  queue_full: AtomicU64,
  pressure: AtomicU64,
}

struct RequestState {
  clock: ReplayClock,
  global_rate: TokenBucket,
  expirations: BTreeMap<(u64, EventId), IpAddr>,
  replay_counts: HashMap<IpAddr, usize>,
  outstanding: Vec<Outstanding>,
  next_window: Instant,
  author_counts: HashMap<PublicKey, u32>,
  source_counts: HashMap<IpAddr, u32>,
}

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
  source: IpAddr,
  slot: Weak<()>,
}

impl Inbox {
  pub(super) fn new(sender: mpsc::Sender<RelayRequest>, config: &RelayConfig) -> Self {
    let now = Instant::now();
    Self {
      sender,
      state: Mutex::new(RequestState {
        clock: ReplayClock {
          unix: Duration::from_secs(Timestamp::now().as_secs()),
          sampled_at: now,
        },
        global_rate: TokenBucket::new(now, config.signer_requests_total_per_second),
        expirations: BTreeMap::new(),
        replay_counts: HashMap::new(),
        outstanding: Vec::new(),
        next_window: now,
        author_counts: HashMap::new(),
        source_counts: HashMap::new(),
      }),
      queue_full: AtomicU64::new(0),
      pressure: AtomicU64::new(0),
    }
  }

  pub(super) fn enqueue(
    &self,
    config: &RelayConfig,
    source: IpAddr,
    signer: PublicKey,
    event: &Arc<Event>,
  ) -> Result<(), &'static str> {
    let result = self.try_enqueue(config, source, signer, event);
    if let Err(reason) = result {
      if reason == QUEUE_FULL {
        warn_overload(&self.queue_full, reason);
      } else if reason.starts_with("rate-limited:") || reason.starts_with("error:") {
        warn_overload(&self.pressure, reason);
      }
    }
    result
  }

  fn try_enqueue(
    &self,
    config: &RelayConfig,
    source: IpAddr,
    signer: PublicKey,
    event: &Arc<Event>,
  ) -> Result<(), &'static str> {
    let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
    let instant = Instant::now();
    let now = state.clock.now(instant, Timestamp::now().as_secs());
    let created_at = event.created_at.as_secs();
    let past = u64::from(config.signer_request_clock_skew_seconds);
    let future = u64::from(config.signer_request_future_skew_seconds);
    if created_at < now.saturating_sub(past) || created_at > now.saturating_add(future) {
      return Err("invalid: signer request timestamp outside the allowed window");
    }
    state.expire(now);
    let expiration = (created_at.saturating_add(past), event.id);
    if state.expirations.contains_key(&expiration) {
      return Err("duplicate: signer request already accepted");
    }
    state.check_replay_room(config, source)?;

    let permit = self.sender.try_reserve().map_err(|error| match error {
      mpsc::error::TrySendError::Full(()) => QUEUE_FULL,
      mpsc::error::TrySendError::Closed(()) => "error: signer request handler is unavailable",
    })?;
    state.check_sender(
      config,
      self.sender.max_capacity(),
      source,
      event.pubkey,
      instant,
    )?;
    if !state
      .global_rate
      .take(instant, config.signer_requests_total_per_second)
    {
      return Err(GLOBAL_RATE);
    }

    let slot = Arc::new(());
    state.outstanding.push(Outstanding {
      author: event.pubkey,
      source,
      slot: Arc::downgrade(&slot),
    });
    *state.author_counts.entry(event.pubkey).or_default() += 1;
    *state.source_counts.entry(source).or_default() += 1;
    state.expirations.insert(expiration, source);
    *state.replay_counts.entry(source).or_default() += 1;
    permit.send(RelayRequest {
      signer,
      event: Arc::clone(event),
      _slot: slot,
    });
    Ok(())
  }
}

impl RequestState {
  fn check_replay_room(&self, config: &RelayConfig, source: IpAddr) -> Result<(), &'static str> {
    let capacity = config.signer_replay_capacity;
    let used = self.expirations.len();
    if used >= capacity {
      return Err("rate-limited: signer replay cache is full");
    }
    let from_source = self.replay_counts.get(&source).copied().unwrap_or_default();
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
    while let Some((&(expiry, _), &source)) = self.expirations.first_key_value() {
      if expiry >= now {
        break;
      }
      self.expirations.pop_first();
      if let Entry::Occupied(mut count) = self.replay_counts.entry(source) {
        *count.get_mut() -= 1;
        if *count.get() == 0 {
          count.remove();
        }
      }
    }
  }

  fn check_sender(
    &mut self,
    config: &RelayConfig,
    capacity: usize,
    source: IpAddr,
    author: PublicKey,
    now: Instant,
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
      .filter(|request| request.source == source)
      .count();
    if author_in_flight >= (capacity / 4).max(1) || source_in_flight >= (capacity / 2).max(1) {
      return Err("rate-limited: too many outstanding requests from sender");
    }

    if now >= self.next_window {
      self.next_window = now + Duration::from_secs(1);
      self.author_counts.clear();
      self.source_counts.clear();
    }
    let limit = config.signer_requests_per_second;
    if self.author_counts.get(&author).copied().unwrap_or_default() >= limit
      || self.source_counts.get(&source).copied().unwrap_or_default() >= limit.saturating_mul(2)
    {
      return Err("rate-limited: too many signer requests from sender");
    }
    Ok(())
  }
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
    let inbox = Inbox::new(sender, &config);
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
        if accepted < config.signer_requests_total_per_second {
          for event in burst() {
            inbox
              .try_enqueue(&config, connection.source, signer, &event)
              .unwrap();
            assert_eq!(receiver.try_recv().unwrap().event.id, event.id);
            accepted += 1;
          }
        } else {
          for event in &denied_burst {
            assert_eq!(
              inbox.try_enqueue(&config, connection.source, signer, event),
              Err(GLOBAL_RATE)
            );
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
    inbox.try_enqueue(&config, source, signer, &event).unwrap();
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
    let inbox = Inbox::new(sender, &config);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let timestamp = Timestamp::now();
    let heavy = IpAddr::from([192, 0, 2, 1]);
    let light = IpAddr::from([192, 0, 2, 2]);
    for index in 0..7 {
      let event = request(&author, signer, timestamp, &index.to_string());
      inbox.enqueue(&config, heavy, signer, &event).unwrap();
      drop(receiver.try_recv().unwrap());
    }
    let event = request(&author, signer, timestamp, "at soft limit");
    assert_eq!(
      inbox.enqueue(&config, heavy, signer, &event),
      Err("rate-limited: signer replay cache share reached for this source")
    );
    inbox.enqueue(&config, light, signer, &event).unwrap();
    drop(receiver.try_recv().unwrap());
    assert_eq!(
      inbox.enqueue(&config, heavy, signer, &event),
      Err("duplicate: signer request already accepted")
    );
  }

  #[test]
  fn inbox_reserves_room_for_other_authors_and_sources() {
    let config = RelayConfig::default();
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let another = Keys::generate();
    let third = Keys::generate();
    let first_ip = IpAddr::from([192, 0, 2, 1]);
    let other_ip = IpAddr::from([192, 0, 2, 2]);
    let now = Timestamp::now();

    let first = request(&author, signer, now, "first author");
    inbox.enqueue(&config, first_ip, signer, &first).unwrap();
    let in_progress = receiver.try_recv().unwrap();
    let retry = request(&author, signer, now, "same author from a different IP");
    assert!(
      inbox
        .enqueue(&config, other_ip, signer, &retry)
        .unwrap_err()
        .starts_with("rate-limited:")
    );

    let second = request(&another, signer, now, "one more author from the first IP");
    inbox.enqueue(&config, first_ip, signer, &second).unwrap();
    let from_third = request(
      &third,
      signer,
      now,
      "rotate keys but keep using the same IP",
    );
    assert!(
      inbox
        .enqueue(&config, first_ip, signer, &from_third)
        .unwrap_err()
        .starts_with("rate-limited:")
    );
    inbox
      .enqueue(&config, other_ip, signer, &from_third)
      .unwrap();
    drop(in_progress);
    inbox.enqueue(&config, other_ip, signer, &retry).unwrap();
  }

  #[test]
  fn inbox_rejects_replays_and_out_of_window_requests_without_eviction() {
    let config = RelayConfig {
      signer_replay_capacity: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender, &config);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let now = Timestamp::now();
    let old = Timestamp::from_secs(now.as_secs() - 700);
    let future = Timestamp::from_secs(now.as_secs() + 100);
    let first_ip = IpAddr::from([192, 0, 2, 1]);
    let other_ip = IpAddr::from([192, 0, 2, 2]);
    let first = request(&author, signer, now, "accepted once");
    inbox.enqueue(&config, first_ip, signer, &first).unwrap();
    drop(receiver.try_recv().unwrap());
    assert!(
      inbox
        .enqueue(&config, other_ip, signer, &first)
        .unwrap_err()
        .starts_with("duplicate:")
    );
    for timestamp in [old, future] {
      let outside = request(&author, signer, timestamp, "outside the timestamp window");
      assert!(
        inbox
          .enqueue(&config, first_ip, signer, &outside)
          .unwrap_err()
          .starts_with("invalid:")
      );
    }
    let other = request(&author, signer, now, "cache has no room");
    assert_eq!(
      inbox.enqueue(&config, first_ip, signer, &other),
      Err("rate-limited: signer replay cache is full")
    );
    assert!(
      inbox
        .enqueue(&config, first_ip, signer, &first)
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
    let inbox = Inbox::new(sender, &config);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let now = Timestamp::now();
    let first_source = IpAddr::from([192, 0, 2, 1]);
    let second_source = IpAddr::from([192, 0, 2, 2]);

    let first = request(&author, signer, now, "first source");
    inbox
      .enqueue(&config, first_source, signer, &first)
      .unwrap();
    drop(receiver.try_recv().unwrap());
    let second = request(&author, signer, now, "different ID");
    assert_eq!(
      inbox.enqueue(&config, first_source, signer, &second),
      Err("rate-limited: signer replay cache is full for this source")
    );
    inbox
      .enqueue(&config, second_source, signer, &second)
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
      .enqueue(&config, first_source, signer, &fresh)
      .unwrap();
    assert!(
      inbox
        .enqueue(&config, second_source, signer, &first)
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
    let inbox = Inbox::new(sender, &config);
    let signer = Keys::generate().public_key();
    let author = Keys::generate();
    let ip = IpAddr::from([192, 0, 2, 1]);
    let now = Timestamp::now();
    let first = request(&author, signer, now, "first");
    let second = request(&author, signer, now, "second");
    inbox.enqueue(&config, ip, signer, &first).unwrap();
    drop(receiver.try_recv().unwrap());
    assert_eq!(
      inbox.enqueue(&config, ip, signer, &second),
      Err("rate-limited: too many signer requests from sender")
    );
  }
}
