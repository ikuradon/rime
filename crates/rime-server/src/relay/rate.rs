use std::{collections::HashMap, hash::Hash, time::Duration};

use tokio::time::Instant;

const TOKEN: u128 = 1_000_000_000;

/// A token bucket with configurable burst credit, measured in token-nanoseconds.
pub(super) struct TokenBucket {
  updated: Instant,
  credit: u128,
}

impl TokenBucket {
  pub(super) fn new(now: Instant, per_second: u32) -> Self {
    Self::with_burst(now, per_second)
  }

  pub(super) fn with_burst(now: Instant, burst: u32) -> Self {
    Self {
      updated: now,
      credit: u128::from(burst) * TOKEN,
    }
  }

  fn credit_at(&self, now: Instant, per_second: u32, burst: u32) -> u128 {
    let elapsed = now.saturating_duration_since(self.updated);
    let replenished = elapsed.as_nanos().saturating_mul(u128::from(per_second));
    self
      .credit
      .saturating_add(replenished)
      .min(u128::from(burst) * TOKEN)
  }

  pub(super) fn is_full(&self, now: Instant, per_second: u32) -> bool {
    self.full_with_burst(now, per_second, per_second)
  }

  pub(super) fn take(&mut self, now: Instant, per_second: u32) -> bool {
    self.take_with_burst(now, per_second, per_second)
  }

  pub(super) fn full_with_burst(&self, now: Instant, rate: u32, burst: u32) -> bool {
    self.credit_at(now, rate, burst) == u128::from(burst) * TOKEN
  }

  pub(super) fn available(&self, now: Instant, rate: u32, burst: u32) -> bool {
    self.credit_at(now, rate, burst) >= TOKEN
  }

  pub(super) fn take_with_burst(&mut self, now: Instant, rate: u32, burst: u32) -> bool {
    self.credit = self.credit_at(now, rate, burst);
    self.updated = now;
    if self.credit < TOKEN {
      return false;
    }
    self.credit -= TOKEN;
    true
  }
}

/// A budget shared by competing groups. Newly active groups can draw on
/// protected credit when established groups have spent the shared credit.
pub(super) struct FairRate<K> {
  shared: TokenBucket,
  protected: TokenBucket,
  rate: u32,
  protected_rate: u32,
  groups: Shares<K>,
}

/// Equal token-bucket shares among groups with a recent admission.
pub(super) struct Shares<K> {
  prune_at: Instant,
  buckets: HashMap<K, TokenBucket>,
}

impl<K: Eq + Hash> Shares<K> {
  pub(super) fn new(now: Instant) -> Self {
    Self {
      prune_at: now,
      buckets: HashMap::new(),
    }
  }

  pub(super) fn prune(&mut self, now: Instant) {
    if now >= self.prune_at {
      self.buckets.retain(|_, bucket| active(bucket, now));
      self.prune_at = now + Duration::from_secs(1);
    }
  }

  pub(super) fn is_empty(&self) -> bool {
    self.buckets.is_empty()
  }

  fn is_new(&self, key: &K, now: Instant) -> bool {
    self
      .buckets
      .get(key)
      .is_none_or(|bucket| !active(bucket, now))
  }

  pub(super) fn share(&self, key: &K, rate: u32) -> u32 {
    let extra = usize::from(!self.buckets.contains_key(key));
    let groups = u32::try_from(self.buckets.len() + extra).unwrap_or(u32::MAX);
    // Even a lone group cannot borrow the entire budget. A second group
    // can start during the initial burst without waiting for refills.
    rate.div_ceil(groups.max(2))
  }

  pub(super) fn allows(&self, key: &K, rate: u32, burst: u32, now: Instant) -> bool {
    rate > 0
      && self
        .buckets
        .get(key)
        .is_none_or(|bucket| bucket.available(now, rate, burst))
  }

  pub(super) fn charge(&mut self, key: K, rate: u32, burst: u32, now: Instant) {
    self
      .buckets
      .entry(key)
      .or_insert_with(|| TokenBucket::with_burst(now, burst))
      .take_with_burst(now, rate, burst);
  }
}

fn active(bucket: &TokenBucket, now: Instant) -> bool {
  now.saturating_duration_since(bucket.updated) < Duration::from_secs(2)
}

impl<K: Eq + Hash> FairRate<K> {
  pub(super) fn new(now: Instant, rate: u32) -> Self {
    let protected_rate = (rate / 8).max(u32::from(rate >= 2));
    Self {
      rate,
      protected_rate,
      shared: TokenBucket::new(now, rate - protected_rate),
      protected: TokenBucket::new(now, protected_rate),
      groups: Shares::new(now),
    }
  }

  pub(super) fn share(&mut self, key: &K, now: Instant) -> u32 {
    self.groups.prune(now);
    self.groups.share(key, self.rate)
  }

  pub(super) fn take(&mut self, key: K, now: Instant) -> bool {
    let rate = self.share(&key, now);
    if !self.groups.allows(&key, rate, rate, now) {
      return false;
    }
    if self.shared.take(now, self.rate - self.protected_rate)
      || (self.groups.is_new(&key, now) && self.protected.take(now, self.protected_rate))
    {
      self.groups.charge(key, rate, rate, now);
      return true;
    }
    false
  }
}
