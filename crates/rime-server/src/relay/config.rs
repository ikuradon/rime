use std::time::Duration;

use anyhow::ensure;
use serde::Deserialize;
use tokio::sync::Semaphore;

/// Policy for verified kind 24133 events.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayPolicy {
  /// Accept events between any parties.
  #[default]
  Open,
  /// Accept requests addressed to local signers and responses authored by them.
  SignersOnly,
}

/// Limits and policy for the built-in relay. Missing JSON fields use defaults.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RelayConfig {
  pub policy: RelayPolicy,
  pub max_message_bytes: usize,
  pub max_connections: usize,
  pub messages_per_second: u32,
  pub max_subscriptions: usize,
  pub max_filters_per_request: usize,
  pub idle_timeout_seconds: u32,
  pub write_timeout_seconds: u32,
}

impl Default for RelayConfig {
  fn default() -> Self {
    Self {
      policy: RelayPolicy::Open,
      max_message_bytes: 64 * 1024,
      max_connections: 128,
      messages_per_second: 20,
      max_subscriptions: 16,
      max_filters_per_request: 8,
      idle_timeout_seconds: 300,
      write_timeout_seconds: 5,
    }
  }
}

impl RelayConfig {
  pub(crate) fn validate(&self) -> anyhow::Result<()> {
    ensure!(
      self.max_message_bytes > 0,
      "max_message_bytes must be positive"
    );
    ensure!(
      (1..=Semaphore::MAX_PERMITS).contains(&self.max_connections),
      "max_connections must be positive and within the semaphore capacity"
    );
    ensure!(
      self.messages_per_second > 0,
      "messages_per_second must be positive"
    );
    ensure!(
      self.max_subscriptions > 0,
      "max_subscriptions must be positive"
    );
    ensure!(
      self.max_filters_per_request > 0,
      "max_filters_per_request must be positive"
    );
    ensure!(
      self.idle_timeout_seconds > 0,
      "idle_timeout_seconds must be positive"
    );
    ensure!(
      self.write_timeout_seconds > 0,
      "write_timeout_seconds must be positive"
    );
    Ok(())
  }

  pub(super) fn idle_timeout(&self) -> Duration {
    Duration::from_secs(u64::from(self.idle_timeout_seconds))
  }

  pub(super) fn write_timeout(&self) -> Duration {
    Duration::from_secs(u64::from(self.write_timeout_seconds))
  }
}
