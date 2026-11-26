use std::time::Duration;

use tokio::time::Instant;

const TOKEN: u128 = 1_000_000_000;

/// A token bucket with a one-second burst. Credit is measured in token-nanoseconds.
pub(super) struct TokenBucket {
  updated: Instant,
  credit: u128,
}

impl TokenBucket {
  pub(super) fn new(now: Instant, per_second: u32) -> Self {
    Self {
      updated: now,
      credit: u128::from(per_second) * TOKEN,
    }
  }

  fn credit_at(&self, now: Instant, per_second: u32) -> u128 {
    let elapsed = now
      .saturating_duration_since(self.updated)
      .min(Duration::from_secs(1));
    let rate = u128::from(per_second);
    (self.credit + elapsed.as_nanos() * rate).min(rate * TOKEN)
  }

  pub(super) fn is_full(&self, now: Instant, per_second: u32) -> bool {
    self.credit_at(now, per_second) == u128::from(per_second) * TOKEN
  }

  pub(super) fn take(&mut self, now: Instant, per_second: u32) -> bool {
    self.credit = self.credit_at(now, per_second);
    self.updated = now;
    if self.credit < TOKEN {
      return false;
    }
    self.credit -= TOKEN;
    true
  }
}
