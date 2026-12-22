use std::{
  collections::{HashMap, HashSet},
  ffi::OsStr,
  net::SocketAddr,
  time::Duration,
};

use anyhow::Context as _;
use futures_util::future::join_all;
use rime_api::MAX_PREPARE_RELAYS;
use rustls::pki_types::CertificateDer;
use tokio::time::timeout;
use url::{Host, Position, Url};

use crate::net::{is_public, resolve_host};

/// Address rules shared by job preparation and the external relay pool.
#[derive(Clone, Debug, Default)]
pub struct RelayDestinationPolicy {
  allow: HashMap<u16, HashSet<String>>,
  public: bool,
  pub(super) loopback_ca: Option<CertificateDer<'static>>,
  #[cfg(test)]
  dns_lookups: std::sync::Arc<std::sync::atomic::AtomicUsize>,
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
  /// Entries default to port 443 and may specify another port explicitly.
  pub fn new(allow: impl IntoIterator<Item = impl AsRef<str>>, public: bool) -> Self {
    let mut policy = Self {
      public,
      ..Self::default()
    };
    for entry in allow {
      let entry = entry.as_ref().trim();
      let (prefix, authority) = entry
        .strip_prefix("*.")
        .map_or(("", entry), |host| ("*.", host));
      if authority.contains(['/', '?', '#']) {
        continue;
      }
      if let Some(url) =
        normalize_url(&format!("wss://{authority}")).and_then(|url| Url::parse(&url).ok())
        && let Some(host) = url.host()
        && (prefix.is_empty() || matches!(host, Host::Domain(_)))
      {
        policy
          .allow
          .entry(url.port().unwrap_or(443))
          .or_default()
          .insert(format!("{prefix}{host}"));
      }
    }
    policy
  }

  /// Reads the relay allowlist, public mode and optional development loopback CA.
  ///
  /// # Errors
  /// Returns an error if `RIME_RELAY_PUBLIC` is neither `0` nor `1`, or the configured
  /// development CA file cannot be read.
  pub fn from_env() -> anyhow::Result<Self> {
    let allow = std::env::var("RIME_RELAY_ALLOW").unwrap_or_default();
    let public = allows_public(std::env::var_os("RIME_RELAY_PUBLIC").as_deref())?;
    let mut policy = Self::new(allow.split(','), public);
    if let Some(path) = std::env::var_os("RIME_RELAY_DEV_LOOPBACK_CA_FILE") {
      policy.loopback_ca = Some(CertificateDer::from(std::fs::read(path)?));
      tracing::warn!("development Relay loopback CA enabled");
    }
    Ok(policy)
  }

  /// Normalizes and checks all candidates without opening WebSocket connections.
  ///
  /// # Errors
  /// Returns an error if the normalized, deduplicated list exceeds the preparation limit.
  pub async fn prepare_relays(
    &self,
    candidates: &[String],
  ) -> Result<PreparedRelays, TooManyRelays> {
    Ok(self.resolve_candidates(normalize(candidates)?).await)
  }

  pub(crate) async fn resolve_candidates(&self, mut prepared: PreparedRelays) -> PreparedRelays {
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
    prepared
  }

  #[cfg(test)]
  pub(crate) fn dns_lookups(&self) -> usize {
    self.dns_lookups.load(std::sync::atomic::Ordering::Relaxed)
  }

  pub(crate) fn allows_candidate(&self, candidate: &str) -> bool {
    Url::parse(candidate)
      .ok()
      .filter(|url| url.scheme() == "wss")
      .and_then(|url| {
        url
          .host()
          .map(|host| self.allows_host(&host, url.port().unwrap_or(443)))
      })
      .unwrap_or(false)
  }

  fn allows_host(&self, host: &Host<&str>, port: u16) -> bool {
    self.uses_loopback_ca(host)
      || self.explicitly_allowed(host, port)
      || self.public && port == 443 && matches!(host, Host::Domain(_))
  }

  pub(super) fn uses_loopback_ca(&self, host: &Host<&str>) -> bool {
    self.loopback_ca.is_some()
      && match host {
        Host::Domain(name) => *name == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
      }
  }

  fn explicitly_allowed(&self, host: &Host<&str>, port: u16) -> bool {
    let Some(allow) = self.allow.get(&port) else {
      return false;
    };
    match host {
      Host::Domain(host) => {
        allow.contains(*host)
          || host
            .match_indices('.')
            .any(|(index, _)| allow.contains(&format!("*{}", &host[index..])))
      }
      _ => allow.contains(&host.to_string()),
    }
  }

  pub(super) async fn addresses(&self, candidate: &str) -> anyhow::Result<Vec<SocketAddr>> {
    self.addresses_with(candidate, resolve_host).await
  }

  pub(super) async fn addresses_with(
    &self,
    candidate: &str,
    lookup: impl AsyncFnOnce(Host<&str>, u16) -> std::io::Result<Vec<SocketAddr>>,
  ) -> anyhow::Result<Vec<SocketAddr>> {
    let url = Url::parse(candidate)?;
    anyhow::ensure!(url.scheme() == "wss", "relay scheme is disallowed");
    let host = url
      .host()
      .ok_or_else(|| anyhow::anyhow!("missing relay host"))?;
    let port = url.port_or_known_default().unwrap_or(443);
    anyhow::ensure!(
      self.allows_host(&host, port),
      "relay host or port is disallowed"
    );
    #[cfg(test)]
    if matches!(host, Host::Domain(_)) {
      self
        .dns_lookups
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    let addresses = lookup(host.clone(), port).await?;
    anyhow::ensure!(!addresses.is_empty(), "relay host did not resolve");
    if self.uses_loopback_ca(&host) {
      anyhow::ensure!(
        addresses.iter().all(|addr| addr.ip().is_loopback()),
        "development relay host resolved to a non-loopback address"
      );
    } else {
      anyhow::ensure!(
        self.explicitly_allowed(&host, port) || addresses.iter().all(|addr| is_public(addr.ip())),
        "relay host resolved to a non-public address"
      );
    }
    Ok(addresses)
  }
}

/// Safe public relays are allowed unless the operator turns them off. An unknown value is
/// an error: a typo must not leave outside connections on.
fn allows_public(value: Option<&OsStr>) -> anyhow::Result<bool> {
  match value {
    None => Ok(true),
    Some(value) => match value.to_str() {
      Some("1") => Some(true),
      Some("0") => Some(false),
      _ => None,
    }
    .context("RIME_RELAY_PUBLIC must be 0 or 1"),
  }
}

pub(crate) fn normalize(candidates: &[String]) -> Result<PreparedRelays, TooManyRelays> {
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

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use super::*;

  #[tokio::test]
  async fn unset_external_relay_configuration_allows_only_safe_public_destinations() {
    let unset = RelayDestinationPolicy::new([""], allows_public(None).unwrap());
    assert!(unset.allow.is_empty());
    assert!(unset.loopback_ca.is_none());
    assert!(unset.allows_candidate("wss://relay.example"));
    for refused in [
      "ws://relay.example",
      "wss://relay.example:8443",
      "wss://8.8.8.8",
      "wss://[2001:4860::8888]",
    ] {
      assert!(!unset.allows_candidate(refused), "{refused}");
    }
    let public = "8.8.8.8:443".parse::<SocketAddr>().unwrap();
    for (answer, permitted) in [
      (vec![public], true),
      (vec![public, "10.0.0.1:443".parse().unwrap()], false),
      (vec!["[::ffff:127.0.0.1]:443".parse().unwrap()], false),
      (vec!["[64:ff9b::a00:1]:443".parse().unwrap()], false),
    ] {
      let checked = unset
        .addresses_with("wss://relay.example", async |_, _| Ok(answer.clone()))
        .await;
      assert_eq!(checked.is_ok(), permitted, "{answer:?}");
    }

    let off = RelayDestinationPolicy::new(
      ["listed.example"],
      allows_public(Some("0".as_ref())).unwrap(),
    );
    assert!(!off.allows_candidate("wss://relay.example"));
    assert!(off.allows_candidate("wss://listed.example"));
    assert!(allows_public(Some("1".as_ref())).unwrap());
    for typo in ["", "false", "off", "00"] {
      assert!(allows_public(Some(typo.as_ref())).is_err(), "{typo:?}");
    }
  }

  #[tokio::test]
  async fn development_root_is_opt_in_and_rejects_mixed_dns_answers() {
    let url = "wss://localhost:8443/relay";
    assert!(!RelayDestinationPolicy::default().allows_candidate(url));
    let policy = RelayDestinationPolicy {
      loopback_ca: Some(CertificateDer::from(vec![])),
      ..RelayDestinationPolicy::default()
    };
    assert!(policy.allows_candidate(url));
    assert!(!policy.allows_candidate("wss://192.0.2.10:8443/relay"));
    assert!(!policy.uses_loopback_ca(&Host::Domain("other.example")));
    let loopback = "127.0.0.2:8443".parse::<SocketAddr>().unwrap();
    let public = "8.8.8.8:8443".parse::<SocketAddr>().unwrap();
    assert!(
      policy
        .addresses_with(url, async |_, _| Ok(vec![loopback, public]))
        .await
        .is_err()
    );
    assert!(
      policy
        .addresses_with(url, async |_, _| Ok(vec![public]))
        .await
        .is_err()
    );
    assert_eq!(
      policy
        .addresses_with(url, async |_, _| Ok(vec![loopback]))
        .await
        .unwrap(),
      [loopback],
    );
  }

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
      "192.31.196.255",
      "192.175.48.0",
      "192.52.193.1",
      "::ffff:192.175.48.1",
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
    for ip in [
      "8.8.8.8",
      "1.1.1.1",
      "192.31.197.1",
      "192.175.49.1",
      "192.52.194.1",
      "2001:4860::8888",
      "2606:4700::1111",
    ] {
      assert!(is_public(ip.parse().unwrap()), "{ip}");
    }
  }

  #[tokio::test]
  async fn nonstandard_ports_require_an_explicit_host_and_port_before_dns() {
    let policy = RelayDestinationPolicy::new(
      [
        "localhost",
        "127.0.0.1:8443",
        "*.example.test:9443",
        "[::1]:7443",
      ],
      true,
    );
    assert!(policy.allows_candidate("wss://public.test"));
    for denied in [
      "wss://localhost:6379",
      "wss://public.test:22",
      "wss://127.0.0.1",
      "wss://example.test:9443",
    ] {
      assert!(!policy.allows_candidate(denied));
      assert_eq!(
        policy.addresses(denied).await.unwrap_err().to_string(),
        "relay host or port is disallowed"
      );
    }
    assert!(policy.allows_candidate("wss://a.example.test:9443"));
    let candidates = [
      "wss://127.0.0.1:8443",
      "wss://[::1]:7443",
      "wss://localhost:22",
    ]
    .map(str::to_owned);
    let prepared = policy.prepare_relays(&candidates).await.unwrap();
    assert_eq!(prepared.allowed, candidates[..2]);
    assert_eq!(prepared.rejected, candidates[2..]);
  }
}
