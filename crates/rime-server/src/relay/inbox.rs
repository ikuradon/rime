use std::{
  collections::{BTreeMap, HashMap, hash_map::Entry},
  net::IpAddr,
  sync::{Arc, Mutex, PoisonError, Weak, atomic::AtomicU64},
  time::Duration,
};

use nostr::prelude::{Event, EventId, PublicKey, Timestamp};
use tokio::{sync::mpsc, time::Instant};

use super::{RelayConfig, warn_overload};

const QUEUE_FULL: &str = "rate-limited: signer request queue is full";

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
  clock: u64,
  expirations: BTreeMap<(u64, EventId), IpAddr>,
  replay_counts: HashMap<IpAddr, usize>,
  outstanding: Vec<Outstanding>,
  next_window: Instant,
  author_counts: HashMap<PublicKey, u32>,
  source_counts: HashMap<IpAddr, u32>,
}

struct Outstanding {
  author: PublicKey,
  source: IpAddr,
  slot: Weak<()>,
}

impl Inbox {
  pub(super) fn new(sender: mpsc::Sender<RelayRequest>) -> Self {
    Self {
      sender,
      state: Mutex::new(RequestState {
        clock: 0,
        expirations: BTreeMap::new(),
        replay_counts: HashMap::new(),
        outstanding: Vec::new(),
        next_window: Instant::now(),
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
    // Avoid reopening an expired replay window if the system clock moves backwards.
    let now = state.clock.max(Timestamp::now().as_secs());
    state.clock = now;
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
    if state.expirations.len() >= config.signer_replay_capacity {
      return Err("rate-limited: signer replay cache is full");
    }
    if state
      .replay_counts
      .get(&source)
      .copied()
      .unwrap_or_default()
      >= config.signer_replay_capacity_per_source
    {
      return Err("rate-limited: signer replay cache is full for this source");
    }

    let permit = self.sender.try_reserve().map_err(|error| match error {
      mpsc::error::TrySendError::Full(()) => QUEUE_FULL,
      mpsc::error::TrySendError::Closed(()) => "error: signer request handler is unavailable",
    })?;
    state.check_sender(config, self.sender.max_capacity(), source, event.pubkey)?;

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

    let now = Instant::now();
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
  fn inbox_reserves_room_for_other_authors_and_sources() {
    let config = RelayConfig::default();
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender);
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
    let inbox = Inbox::new(sender);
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
  fn sixteen_full_sources_leave_room_for_other_sources_at_default_capacity_ratio() {
    let defaults = RelayConfig::default();
    // Scale both limits together to exercise admission without filling the entire cache.
    let config = RelayConfig {
      signer_replay_capacity: defaults.signer_replay_capacity
        / defaults.signer_replay_capacity_per_source,
      signer_replay_capacity_per_source: 1,
      ..defaults
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender);
    let signer = Keys::generate().public_key();
    let now = Timestamp::now();
    for index in 1..=17 {
      let source = IpAddr::from([192, 0, 2, index]);
      let first = request(&Keys::generate(), signer, now, "first");
      let second = request(
        &Keys::generate(),
        signer,
        now,
        "source has filled its allotment",
      );
      inbox.enqueue(&config, source, signer, &first).unwrap();
      drop(receiver.try_recv().unwrap());
      assert_eq!(
        inbox.enqueue(&config, source, signer, &second),
        Err("rate-limited: signer replay cache is full for this source")
      );
    }
  }

  #[test]
  fn replay_record_limit_is_separate_for_each_source_and_expires() {
    let config = RelayConfig {
      signer_replay_capacity_per_source: 1,
      ..RelayConfig::default()
    };
    let (sender, mut receiver) = mpsc::channel(4);
    let inbox = Inbox::new(sender);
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
      state.clock = expiry + 1;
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
    let inbox = Inbox::new(sender);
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
