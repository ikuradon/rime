use std::time::Duration;

use anyhow::ensure;
use ipnet::IpNet;
use serde::Deserialize;
use tokio::sync::Semaphore;

use super::ForwardedHeader;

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
  pub max_connections_per_ip: usize,
  pub new_connections_per_source_per_second: u32,
  pub trusted_proxies: Vec<IpNet>,
  pub forwarded_header: ForwardedHeader,
  pub ipv6_prefix_length: u8,
  pub messages_per_second: u32,
  pub max_pending_events: usize,
  pub max_subscriptions: usize,
  pub max_filters_per_request: usize,
  pub idle_timeout_seconds: u32,
  pub initial_command_timeout_seconds: u32,
  pub write_timeout_seconds: u32,
  pub signer_requests_per_second: u32,
  pub signer_requests_total_per_second: u32,
  pub signer_requests_unconnected_at_once: u32,
  pub signer_request_clock_skew_seconds: u32,
  pub signer_request_future_skew_seconds: u32,
  pub signer_replay_capacity: usize,
  pub signer_replay_capacity_per_source: usize,
}

impl Default for RelayConfig {
  fn default() -> Self {
    Self {
      policy: RelayPolicy::Open,
      max_message_bytes: 64 * 1024,
      max_connections: 128,
      max_connections_per_ip: 16,
      new_connections_per_source_per_second: 4,
      trusted_proxies: Vec::new(),
      forwarded_header: ForwardedHeader::default(),
      ipv6_prefix_length: 64,
      messages_per_second: 20,
      max_pending_events: 256,
      max_subscriptions: 16,
      max_filters_per_request: 8,
      idle_timeout_seconds: 300,
      initial_command_timeout_seconds: 10,
      write_timeout_seconds: 5,
      signer_requests_per_second: 4,
      signer_requests_total_per_second: 1_024,
      signer_requests_unconnected_at_once: 4,
      signer_request_clock_skew_seconds: 600,
      signer_request_future_skew_seconds: 60,
      signer_replay_capacity: 1_048_576,
      signer_replay_capacity_per_source: 4_096,
    }
  }
}

impl RelayConfig {
  pub(crate) fn validate(&self) -> anyhow::Result<()> {
    ensure!(
      self.max_message_bytes > 0,
      "max_message_bytes must be positive"
    );
    ensure!(self.max_connections > 0, "max_connections must be positive");
    ensure!(
      self.max_connections_per_ip > 0,
      "max_connections_per_ip must be positive"
    );
    ensure!(
      self.new_connections_per_source_per_second > 0,
      "new_connections_per_source_per_second must be positive"
    );
    ensure!(
      self.ipv6_prefix_length <= 128,
      "ipv6_prefix_length must be in 0..=128"
    );
    ensure!(
      (1..=Semaphore::MAX_PERMITS).contains(&self.max_pending_events),
      "max_pending_events must be positive and within the channel capacity"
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
      self.initial_command_timeout_seconds > 0,
      "initial_command_timeout_seconds must be positive"
    );
    ensure!(
      self.write_timeout_seconds > 0,
      "write_timeout_seconds must be positive"
    );
    ensure!(
      self.signer_requests_per_second > 0,
      "signer_requests_per_second must be positive"
    );
    ensure!(
      self.signer_requests_total_per_second > 0,
      "signer_requests_total_per_second must be positive"
    );
    ensure!(
      self.signer_requests_unconnected_at_once > 0,
      "signer_requests_unconnected_at_once must be positive"
    );
    ensure!(
      self.signer_request_clock_skew_seconds > 0,
      "signer_request_clock_skew_seconds must be positive"
    );
    ensure!(
      self.signer_replay_capacity > 0,
      "signer_replay_capacity must be positive"
    );
    ensure!(
      self.signer_replay_capacity_per_source > 0,
      "signer_replay_capacity_per_source must be positive"
    );
    // Integer timestamps retain the inclusive last second. A token bucket
    // also allows one second of credit to have accumulated before the window.
    let retention_seconds = u128::from(self.signer_request_clock_skew_seconds)
      + u128::from(self.signer_request_future_skew_seconds)
      + 1;
    let required = u128::from(self.signer_requests_total_per_second) * (retention_seconds + 1);
    ensure!(
      self.signer_replay_capacity as u128 >= required,
      "signer_replay_capacity is {} but must be at least {required} for the configured global request rate, burst, and timestamp limits",
      self.signer_replay_capacity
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use super::RelayConfig;

  #[test]
  fn relay_configuration_rejects_unknown_fields_and_invalid_limits() {
    assert!(serde_json::from_str::<RelayConfig>(r#"{"max_pending_event":1}"#).is_err());
    for field in [
      "max_message_bytes",
      "max_connections",
      "max_connections_per_ip",
      "new_connections_per_source_per_second",
      "messages_per_second",
      "max_pending_events",
      "max_subscriptions",
      "max_filters_per_request",
      "idle_timeout_seconds",
      "initial_command_timeout_seconds",
      "write_timeout_seconds",
      "signer_requests_per_second",
      "signer_requests_total_per_second",
      "signer_requests_unconnected_at_once",
      "signer_request_clock_skew_seconds",
      "signer_replay_capacity",
      "signer_replay_capacity_per_source",
    ] {
      let config: RelayConfig = serde_json::from_str(&format!(r#"{{"{field}":0}}"#)).unwrap();
      assert!(config.validate().unwrap_err().to_string().contains(field));
    }
    assert!(RelayConfig::default().validate().is_ok());
    let config: RelayConfig = serde_json::from_str(r#"{"ipv6_prefix_length":129}"#).unwrap();
    assert!(config.validate().is_err());
    assert!(
      serde_json::from_str::<RelayConfig>(r#"{"trusted_proxies":["192.0.2.0/33"]}"#).is_err()
    );
    assert!(serde_json::from_str::<RelayConfig>(r#"{"trusted_proxies":["192.0.2.0/24", "2001:db8::/64"],"forwarded_header":"x_forwarded_for"}"#).is_ok());
  }

  #[test]
  fn replay_capacity_must_cover_the_global_rate_burst_and_retention() {
    for (settings, required) in [
      ("{}", 677_888),
      (r#"{"max_connections":1024}"#, 677_888),
      (r#"{"signer_requests_per_second":8}"#, 677_888),
      (r#"{"signer_requests_total_per_second":2048}"#, 1_355_776),
      (r#"{"signer_request_clock_skew_seconds":1200}"#, 1_292_288),
      (r#"{"signer_request_future_skew_seconds":600}"#, 1_230_848),
      (r#"{"signer_request_future_skew_seconds":0}"#, 616_448),
    ] {
      let mut config: RelayConfig = serde_json::from_str(settings).unwrap();
      config.signer_replay_capacity = required - 1;
      let error = config.validate().unwrap_err().to_string();
      assert!(
        error.contains(&format!("must be at least {required}")),
        "{error}"
      );

      config.signer_replay_capacity = required;
      assert!(config.validate().is_ok(), "{settings}");
    }
  }

  #[test]
  fn replay_capacity_validation_rejects_extreme_settings_without_overflowing() {
    let config = RelayConfig {
      signer_requests_total_per_second: u32::MAX,
      signer_request_clock_skew_seconds: u32::MAX,
      signer_request_future_skew_seconds: u32::MAX,
      signer_replay_capacity: usize::MAX,
      ..RelayConfig::default()
    };
    assert!(
      config
        .validate()
        .unwrap_err()
        .to_string()
        .contains("signer_replay_capacity")
    );
  }
}
