use std::{
  collections::HashSet,
  net::{IpAddr, SocketAddr},
  time::Duration,
};

use futures_util::future::join_all;
use rime_api::MAX_PREPARE_RELAYS;
use tokio::{net::lookup_host, time::timeout};
use url::{Host, Position, Url};

/// Address rules shared by job preparation and the external relay pool.
#[derive(Clone, Debug, Default)]
pub struct RelayDestinationPolicy {
  allow: HashSet<String>,
  public: bool,
}

/// Normalized candidates that passed policy, and the names of rejected candidates.
#[derive(Debug, PartialEq, Eq)]
pub struct PreparedRelays {
  pub allowed: Vec<String>,
  pub rejected: Vec<String>,
}

/// Too many distinct normalized candidates for one preparation.
#[derive(Clone, Copy, Debug, thiserror::Error)]
#[error("at most {MAX_PREPARE_RELAYS} distinct external relays can be prepared")]
pub struct TooManyRelays;

impl RelayDestinationPolicy {
  /// Allows exact hosts and subdomain patterns such as `*.example.com`.
  pub fn new(allow: impl IntoIterator<Item = impl AsRef<str>>, public: bool) -> Self {
    Self {
      allow: allow
        .into_iter()
        .filter_map(|entry| {
          let entry = entry.as_ref().trim();
          let (prefix, host) = entry
            .strip_prefix("*.")
            .map_or(("", entry), |host| ("*.", host));
          let host = Host::parse(host.trim_end_matches('.')).ok()?;
          if !prefix.is_empty() && !matches!(host, Host::Domain(_)) {
            return None;
          }
          Some(format!("{prefix}{host}"))
        })
        .collect(),
      public,
    }
  }

  /// Reads the comma-separated `RIME_RELAY_ALLOW` patterns and `RIME_RELAY_PUBLIC=1`.
  pub fn from_env() -> Self {
    let allow = std::env::var("RIME_RELAY_ALLOW").unwrap_or_default();
    let public = std::env::var("RIME_RELAY_PUBLIC").is_ok_and(|value| value == "1");
    Self::new(allow.split(','), public)
  }

  /// Normalizes and checks all candidates without opening WebSocket connections.
  ///
  /// # Errors
  /// Returns an error if the normalized, deduplicated list exceeds the preparation limit.
  pub async fn prepare_relays(
    &self,
    candidates: &[String],
  ) -> Result<PreparedRelays, TooManyRelays> {
    let mut prepared = normalize(candidates)?;
    let checks = join_all(prepared.allowed.iter().map(|candidate| async move {
      timeout(Duration::from_secs(3), self.addresses(candidate))
        .await
        .is_ok_and(|result| result.is_ok())
    }))
    .await;
    let allowed = std::mem::take(&mut prepared.allowed);
    for (candidate, permitted) in allowed.into_iter().zip(checks) {
      if permitted {
        prepared.allowed.push(candidate);
      } else {
        prepared.rejected.push(candidate);
      }
    }
    Ok(prepared)
  }

  pub(super) fn allows_candidate(&self, candidate: &str) -> bool {
    Url::parse(candidate)
      .ok()
      .and_then(|url| url.host().map(|host| self.allows_host(&host)))
      .unwrap_or(false)
  }

  fn allows_host(&self, host: &Host<&str>) -> bool {
    self.explicitly_allowed(host) || self.public && matches!(host, Host::Domain(_))
  }

  fn explicitly_allowed(&self, host: &Host<&str>) -> bool {
    match host {
      Host::Domain(host) => {
        self.allow.contains(*host)
          || host
            .match_indices('.')
            .any(|(index, _)| self.allow.contains(&format!("*{}", &host[index..])))
      }
      _ => self.allow.contains(&host.to_string()),
    }
  }

  pub(super) async fn addresses(&self, candidate: &str) -> anyhow::Result<Vec<SocketAddr>> {
    let url = Url::parse(candidate)?;
    let host = url
      .host()
      .ok_or_else(|| anyhow::anyhow!("missing relay host"))?;
    anyhow::ensure!(self.allows_host(&host), "relay host is disallowed");
    let port = url.port_or_known_default().unwrap_or(443);
    let addresses: Vec<_> = match host {
      Host::Domain(name) => lookup_host((name, port)).await?.collect(),
      Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
      Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
    };
    anyhow::ensure!(!addresses.is_empty(), "relay host did not resolve");
    anyhow::ensure!(
      self.explicitly_allowed(&host) || addresses.iter().all(|addr| is_public(addr.ip())),
      "relay host resolved to a non-public address"
    );
    Ok(addresses)
  }
}

pub(super) fn normalize(candidates: &[String]) -> Result<PreparedRelays, TooManyRelays> {
  let mut allowed = Vec::new();
  let mut rejected = Vec::new();
  let mut seen = HashSet::new();
  let mut invalid = HashSet::new();
  for candidate in candidates {
    if let Some(url) = normalize_url(candidate) {
      if seen.insert(url.clone()) {
        allowed.push(url);
        if allowed.len() > MAX_PREPARE_RELAYS {
          return Err(TooManyRelays);
        }
      }
    } else if invalid.insert(candidate) {
      rejected.push(candidate.clone());
    }
  }
  Ok(PreparedRelays { allowed, rejected })
}

pub(super) fn normalize_url(input: &str) -> Option<String> {
  if input
    .chars()
    .any(|c| c.is_ascii_whitespace() || c.is_ascii_control() || c == '\\')
  {
    return None;
  }
  let (scheme, rest) = input.split_once("://")?;
  let authority = rest.split(['/', '?', '#']).next()?;
  if !scheme.eq_ignore_ascii_case("wss") || authority.is_empty() || authority.contains('@') {
    return None;
  }
  let mut url = Url::parse(input).ok()?;
  if url.fragment().is_some() || url.port() == Some(0) {
    return None;
  }
  if let Host::Domain(host) = url.host()?
    && let Some(host) = host.strip_suffix('.')
  {
    let host = host.to_owned();
    url.set_host(Some(&host)).ok()?;
  }
  let mut normalized = url[..Position::BeforePath].to_owned();
  normalized.push_str(url.path().trim_end_matches('/'));
  if let Some(query) = url.query() {
    normalized.push('?');
    normalized.push_str(query);
  }
  Some(normalized)
}

fn is_public(ip: IpAddr) -> bool {
  match ip.to_canonical() {
    IpAddr::V4(ip) => !matches!(
      ip.octets(),
      [0 | 10 | 127 | 224..=255, ..]
        | [100, 64..=127, ..]
        | [169, 254, ..]
        | [172, 16..=31, ..]
        | [192, 0, 0 | 2, _]
        | [192, 88, 99, _]
        | [192, 168, ..]
        | [198, 18 | 19, ..]
        | [198, 51, 100, _]
        | [203, 0, 113, _]
        | [168, 63, 129, 16]
    ),
    IpAddr::V6(ip) => {
      matches!(ip.segments(), [0x2000..=0x3fff, ..])
        && !matches!(
          ip.segments(),
          [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0x0fff, ..]
        )
    }
  }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use super::*;

  #[test]
  fn normalize_before_deduplicating_and_counting_candidates() {
    for (input, expected) in [
      ("WSS://EXAMPLE.com:443/", "wss://example.com"),
      (
        "wss://eXamPle.com./path///?token=x",
        "wss://example.com/path?token=x",
      ),
      (
        "wss://example.com:8443/?token=x",
        "wss://example.com:8443?token=x",
      ),
      ("wss://[2001:4860:0::8888]:443/", "wss://[2001:4860::8888]"),
      ("wss://example.com/a%2Fb/", "wss://example.com/a%2Fb"),
    ] {
      assert_eq!(normalize_url(input).as_deref(), Some(expected));
    }
    for input in [
      "ws://example.com",
      "wss://user@example.com",
      "wss://@example.com",
      "wss://example.com/#",
      "wss:///example.com",
      "wss://example.com:0",
      "wss:// example.com",
      "wss://example.com\\other.test",
    ] {
      assert!(normalize_url(input).is_none(), "{input}");
    }
    let mut list: Vec<_> = (1..=MAX_PREPARE_RELAYS)
      .map(|index| format!("wss://example.com/{index}"))
      .collect();
    list.push("WSS://EXAMPLE.COM:443/1/".into());
    assert_eq!(normalize(&list).unwrap().allowed.len(), MAX_PREPARE_RELAYS);
    list.push("wss://example.com/extra".into());
    assert_eq!(
      normalize(&list).unwrap_err().to_string(),
      "at most 8 distinct external relays can be prepared"
    );
  }

  #[tokio::test]
  async fn public_destinations_refuse_literal_and_resolved_local_addresses() {
    let destinations = RelayDestinationPolicy::new(["*.example.org", "[::1]"], true);
    let candidates = ["wss://LOCALHOST:443/", "wss://8.8.8.8", "wss://[::1]"].map(String::from);
    let prepared = destinations.prepare_relays(&candidates).await.unwrap();
    assert_eq!(prepared.allowed, ["wss://[::1]"]);
    assert_eq!(prepared.rejected, ["wss://localhost", "wss://8.8.8.8"]);
    assert!(destinations.addresses("wss://localhost").await.is_err());
    let allow_list = RelayDestinationPolicy::new(["*.exaMPLe.org", "localhost"], false);
    assert!(
      allow_list
        .addresses("wss://localhost")
        .await
        .unwrap()
        .iter()
        .all(|addr| addr.ip().is_loopback())
    );
    assert!(allow_list.allows_candidate("wss://test.sub.example.org"));
    assert!(!allow_list.allows_candidate("wss://example.org"));
    assert!(!allow_list.allows_candidate("wss://test.example.org.other"));
    assert!(!allow_list.allows_candidate("wss://otherexample.org"));
  }

  #[test]
  fn public_unicast_excludes_special_use_ranges_and_metadata() {
    for ip in [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.1.2",
      "192.168.1.2",
      "100.100.100.200",
      "169.254.169.254",
      "168.63.129.16",
      "224.0.0.1",
      "0.0.0.0",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "fd00::1",
      "fe80::1",
      "ff00::1",
      "2001:db8::1",
      "3fff::1",
      "2002::1",
    ] {
      assert!(!is_public(ip.parse().unwrap()), "{ip}");
    }
    for ip in ["8.8.8.8", "1.1.1.1", "2001:4860::8888", "2606:4700::1111"] {
      assert!(is_public(ip.parse().unwrap()), "{ip}");
    }
  }
}
