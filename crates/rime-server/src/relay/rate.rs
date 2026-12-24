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
    Self::with_credit(now, u128::from(burst) * TOKEN)
  }

  fn with_credit(now: Instant, credit: u128) -> Self {
    Self {
      updated: now,
      credit,
    }
  }

  fn credit_at(&self, now: Instant, per_second: u128, burst: u128) -> u128 {
    let elapsed = now.saturating_duration_since(self.updated);
    let replenished = elapsed.as_nanos().saturating_mul(per_second) / TOKEN;
    self.credit.saturating_add(replenished).min(burst)
  }

  pub(super) fn is_full(&self, now: Instant, per_second: u32) -> bool {
    self.full_with_burst(now, per_second, per_second)
  }

  pub(super) fn take(&mut self, now: Instant, per_second: u32) -> bool {
    self.take_with_burst(now, per_second, per_second)
  }

  pub(super) fn full_with_burst(&self, now: Instant, rate: u32, burst: u32) -> bool {
    let capacity = u128::from(burst) * TOKEN;
    self.credit_at(now, u128::from(rate) * TOKEN, capacity) == capacity
  }

  pub(super) fn full_at(&self, rate: u32, burst: u32) -> Instant {
    let deficit = (u128::from(burst) * TOKEN).saturating_sub(self.credit);
    let nanos = u64::try_from(deficit)
      .unwrap_or(u64::MAX)
      .div_ceil(u64::from(rate));
    self.updated + Duration::from_nanos(nanos)
  }

  pub(super) fn available(&self, now: Instant, rate: u32, burst: u32) -> bool {
    self.credit_at(now, u128::from(rate) * TOKEN, u128::from(burst) * TOKEN) >= TOKEN
  }

  pub(super) fn take_with_burst(&mut self, now: Instant, rate: u32, burst: u32) -> bool {
    self.take_credit(now, u128::from(rate) * TOKEN, u128::from(burst) * TOKEN)
  }

  fn take_credit(&mut self, now: Instant, rate: u128, burst: u128) -> bool {
    self.credit = self.credit_at(now, rate, burst);
    self.updated = now;
    if self.credit < TOKEN {
      return false;
    }
    self.credit -= TOKEN;
    true
  }
}

/// A rate in token-nanoseconds per second. Dividing at this precision keeps
/// the sum within the budget and supports shares below one request per second.
#[derive(Clone, Copy)]
pub(super) struct Share(u128);

impl Share {
  pub(super) fn new(rate: u32) -> Self {
    Self(u128::from(rate) * TOKEN)
  }

  /// One request every `seconds`.
  pub(super) fn every(seconds: u32) -> Self {
    Self(TOKEN.div_ceil(u128::from(seconds)))
  }

  pub(super) fn split(self, groups: usize) -> Self {
    Self(self.0 / groups.max(2) as u128)
  }

  pub(super) fn burst_shortfall(self, requests: u32) -> u32 {
    requests.saturating_sub(u32::try_from(self.capacity(1) / TOKEN).unwrap_or(u32::MAX))
  }

  fn capacity(self, factor: u32) -> u128 {
    (self.0 * u128::from(factor)).max(TOKEN)
  }
}

/// A budget shared by competing groups. Newly active groups can draw on
/// protected credit when established groups have spent the shared credit.
pub(super) struct FairRate<K> {
  shared: TokenBucket,
  protected: TokenBucket,
  shared_rate: u32,
  protected_rate: u32,
  groups: Shares<K>,
  ceilings: Shares<K>,
  client_loans: Shares<K>,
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

  /// Forgets the groups that have all their credit back.
  pub(super) fn prune_full(&mut self, share: Share, factor: u32, now: Instant) {
    let capacity = share.capacity(factor);
    self
      .buckets
      .retain(|_, bucket| bucket.credit_at(now, share.0, capacity) < capacity);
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

  pub(super) fn share(&self, key: &K, budget: Share) -> Share {
    let extra = usize::from(!self.buckets.contains_key(key));
    // Even a lone group cannot borrow the entire budget. A second group
    // can start during the initial burst without waiting for refills.
    budget.split(self.buckets.len() + extra)
  }

  pub(super) fn allows(&self, key: &K, share: Share, factor: u32, now: Instant) -> bool {
    share.0 > 0
      && self
        .buckets
        .get(key)
        .is_none_or(|bucket| bucket.credit_at(now, share.0, share.capacity(factor)) >= TOKEN)
  }

  pub(super) fn charge(&mut self, key: K, share: Share, factor: u32, now: Instant) {
    let capacity = share.capacity(factor);
    self
      .buckets
      .entry(key)
      .or_insert_with(|| TokenBucket::with_credit(now, capacity))
      .take_credit(now, share.0, capacity);
  }

  #[cfg(test)]
  pub(super) fn len(&self) -> usize {
    self.buckets.len()
  }

  fn has_only(&self, key: &K) -> bool {
    self.buckets.len() == 1 && self.buckets.contains_key(key)
  }

  fn claimed_tokens(&self, share: Share, now: Instant) -> u128 {
    let capacity = share.capacity(1);
    self
      .buckets
      .values()
      .filter(|bucket| active(bucket, now))
      .map(|bucket| bucket.credit_at(now, share.0, capacity) / TOKEN)
      .sum()
  }
}

fn active(bucket: &TokenBucket, now: Instant) -> bool {
  now.saturating_duration_since(bucket.updated) < Duration::from_secs(2)
}

impl<K: Eq + Hash> FairRate<K> {
  pub(super) fn new(now: Instant, rate: u32) -> Self {
    let protected_rate = (rate / 8).max(u32::from(rate >= 2));
    let shared_rate = rate - protected_rate;
    Self {
      shared_rate,
      protected_rate,
      shared: TokenBucket::new(now, shared_rate),
      protected: TokenBucket::new(now, protected_rate),
      groups: Shares::new(now),
      ceilings: Shares::new(now),
      client_loans: Shares::new(now),
    }
  }

  pub(super) fn share(&mut self, key: &K, now: Instant) -> Share {
    self.groups.prune(now);
    self.groups.share(key, Share::new(self.shared_rate))
  }

  pub(super) fn take(&mut self, key: K, now: Instant) -> bool {
    let rate = self.share(&key, now);
    if !self.groups.allows(&key, rate, 1, now) {
      return false;
    }
    // Prefer the reserve for the first request so new groups do not spend
    // credit already apportioned to active groups while reserve is available.
    if (self.groups.is_new(&key, now) && self.protected.take(now, self.protected_rate))
      || self.shared.take(now, self.shared_rate)
    {
      self.groups.charge(key, rate, 1, now);
      return true;
    }
    false
  }

  pub(super) fn take_with_slack(
    &mut self,
    key: K,
    client_has_share: bool,
    login_shortfall: u32,
    now: Instant,
  ) -> bool
  where
    K: Copy,
  {
    self.ceilings.prune(now);
    let ceiling = Share::new(self.shared_rate).split(2);
    if !self.ceilings.allows(&key, ceiling, 1, now) {
      return false;
    }
    if client_has_share && self.take(key, now) {
      self.ceilings.charge(key, ceiling, 1, now);
      return true;
    }

    let loan = Share::new(login_shortfall);
    if !client_has_share {
      // All clients of this account share one loan limit. A loan does not
      // spend the account's fair credit, which its other clients can still use.
      self.client_loans.prune(now);
      if self.groups.has_only(&key) || !self.client_loans.allows(&key, loan, 1, now) {
        return false;
      }
    }

    // Lend the shared tokens that other admissions cannot currently claim
    // through an active group's share. New groups have a separate reserve.
    let capacity = u128::from(self.shared_rate) * TOKEN;
    let rate = self.share(&key, now);
    let claimed = self.groups.claimed_tokens(rate, now);
    if self.shared.credit_at(now, capacity, capacity) / TOKEN > claimed {
      self.shared.take(now, self.shared_rate);
    } else if client_has_share || login_shortfall != 1 || !self.lend_from_reserve(now) {
      return false;
    }
    self.ceilings.charge(key, ceiling, 1, now);
    if client_has_share {
      self.groups.charge(key, rate, 1, now);
    } else {
      self.client_loans.charge(key, loan, 1, now);
    }
    true
  }

  fn lend_from_reserve(&mut self, now: Instant) -> bool {
    // Cover a one-request shortfall without spending the lower half of the
    // new-group reserve. The caller limits the loan to one per B per second.
    let capacity = u128::from(self.protected_rate) * TOKEN;
    self.protected_rate >= 8
      && self.protected.credit_at(now, capacity, capacity) >= capacity / 2 + TOKEN
      && self.protected.take(now, self.protected_rate)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn group_refills_add_up_to_at_most_the_shared_budget() {
    let now = Instant::now();
    for groups in [1_usize, 2, 17, 33, 65, 513] {
      let mut rate = FairRate::new(now, 512);
      for key in 0..groups {
        rate.groups.charge(key, Share::new(1), 1, now);
      }
      let share = rate.share(&0, now);
      assert_eq!(share.0, 448 * TOKEN / groups.max(2) as u128);
      assert!(share.0 * groups as u128 <= 448 * TOKEN);
    }
  }
}
