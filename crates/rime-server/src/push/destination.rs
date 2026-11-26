use std::{collections::HashSet, net::SocketAddr, path::Path, time::Duration};

use anyhow::{Context as _, Result};
use rustls::{RootCertStore, pki_types::CertificateDer};
use url::{Host, Url};

use crate::net::{is_public, resolve_host};

/// Extra exact push hosts and an optional development-only loopback trust root.
#[derive(Clone, Debug, Default)]
pub struct PushDestinations {
  allow: HashSet<String>,
  pub(super) loopback_ca: Option<CertificateDer<'static>>,
}

pub(super) enum DestinationError {
  Rejected,
  Resolution,
}

pub(super) struct Destination {
  pub(super) url: Url,
  pub(super) addresses: Vec<SocketAddr>,
  pub(super) loopback: bool,
}

impl PushDestinations {
  /// Loads exact host additions from `RIME_PUSH_ALLOW` and, if explicitly set, a
  /// DER certificate from `RIME_PUSH_DEV_LOOPBACK_CA_FILE`.
  ///
  /// # Errors
  /// A configured host or certificate is invalid.
  pub fn from_env() -> Result<Self> {
    let mut policy = Self::default();
    match std::env::var("RIME_PUSH_ALLOW") {
      Ok(allow) => {
        for entry in allow.split(',').map(str::trim).filter(|s| !s.is_empty()) {
          let host = Host::parse(entry).ok();
          anyhow::ensure!(
            matches!(&host, Some(Host::Domain(name)) if name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')),
            "RIME_PUSH_ALLOW must contain exact DNS hostnames"
          );
          if let Some(Host::Domain(host)) = host {
            policy.allow.insert(host);
          }
        }
      }
      Err(std::env::VarError::NotPresent) => (),
      Err(std::env::VarError::NotUnicode(_)) => anyhow::bail!("invalid RIME_PUSH_ALLOW"),
    }
    if let Some(path) = std::env::var_os("RIME_PUSH_DEV_LOOPBACK_CA_FILE") {
      policy = policy.with_dev_loopback_ca(Path::new(&path))?;
      tracing::warn!("development Web Push loopback endpoints enabled");
    }
    Ok(policy)
  }

  /// Enables HTTPS push to localhost and literal loopback addresses with a
  /// separate, explicitly configured trust root. For local development only.
  ///
  /// # Errors
  /// The file could not be read or does not contain a DER certificate.
  pub fn with_dev_loopback_ca(mut self, path: &Path) -> Result<Self> {
    let certificate =
      CertificateDer::from(std::fs::read(path).context("cannot read development Web Push CA")?);
    RootCertStore::empty()
      .add(certificate.clone())
      .context("invalid development Web Push CA")?;
    self.loopback_ca = Some(certificate);
    Ok(self)
  }

  /// Validates an endpoint for subscription registration, including DNS results.
  pub(crate) async fn accepts(&self, input: &str) -> bool {
    self.resolve(input).await.is_ok()
  }

  pub(super) async fn resolve(&self, input: &str) -> Result<Destination, DestinationError> {
    let (url, loopback) = self.parse(input).ok_or(DestinationError::Rejected)?;
    let host = url.host().ok_or(DestinationError::Rejected)?;
    let port = url.port().unwrap_or(443);
    let addresses = tokio::time::timeout(Duration::from_secs(3), resolve_host(host, port))
      .await
      .map_err(|_| DestinationError::Resolution)?
      .map_err(|_| DestinationError::Resolution)?;
    if addresses.is_empty() {
      return Err(DestinationError::Resolution);
    }
    if !all_allowed(&addresses, loopback) {
      return Err(DestinationError::Rejected);
    }
    Ok(Destination {
      url,
      addresses,
      loopback,
    })
  }

  fn parse(&self, input: &str) -> Option<(Url, bool)> {
    let (_, rest) = input.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if input.len() > 2048
      || authority.is_empty()
      || authority.contains('@')
      || input
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b.is_ascii_control() || b == b'\\')
    {
      return None;
    }
    let url = Url::parse(input).ok()?;
    if url.scheme() != "https" || url.fragment().is_some() {
      return None;
    }
    let host = url.host()?;
    let loopback = self.loopback_ca.is_some()
      && match host {
        Host::Domain(name) => name == "localhost",
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
      };
    if !loopback {
      let Host::Domain(name) = host else {
        return None;
      };
      if url.port().is_some() || !(builtin(name) || self.allow.contains(name)) {
        return None;
      }
    }
    (url.port() != Some(0)).then_some((url, loopback))
  }
}

fn all_allowed(addresses: &[SocketAddr], loopback: bool) -> bool {
  addresses.iter().all(|address| {
    if loopback {
      address.ip().is_loopback()
    } else {
      is_public(address.ip())
    }
  })
}

fn builtin(host: &str) -> bool {
  const EXACT: &[&str] = &[
    "fcm.googleapis.com",
    "jmt17.google.com",
    "push.services.mozilla.com",
  ];
  const SUFFIXES: &[&str] = &[
    ".push.apple.com",
    ".push.services.mozilla.com",
    ".notify.windows.com",
  ];
  EXACT.contains(&host)
    || SUFFIXES.iter().any(|suffix| {
      host.strip_suffix(suffix).is_some_and(|label| {
        !label.is_empty()
          && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
      })
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use super::*;

  #[test]
  fn only_https_port_443_and_allowed_hosts_in_production() {
    let policy = PushDestinations::default();
    for host in [
      "fcm.googleapis.com",
      "jmt17.google.com",
      "updates.push.services.mozilla.com",
      "push.services.mozilla.com",
      "web.push.apple.com",
      "sin.notify.windows.com",
    ] {
      assert!(
        policy
          .parse(&format!("https://{host}:443/capability"))
          .is_some()
      );
    }
    for endpoint in [
      "http://fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://unknown.example",
      "https://web.push.apple.com.example",
      "https://@fcm.googleapis.com",
      "https://fcm.googleapis.com/#",
      "https://localhost:8443/x",
      "https://localhost/x",
      "https://127.0.0.1:8443/x",
      "https://[::1]:8443/x",
      "https://168.63.129.16/x",
    ] {
      assert!(policy.parse(endpoint).is_none(), "{endpoint}");
    }
  }

  #[tokio::test]
  async fn all_dns_answers_must_be_public_even_for_an_explicitly_allowed_host() {
    let policy = PushDestinations {
      allow: HashSet::from(["localhost".into()]),
      ..PushDestinations::default()
    };
    assert!(matches!(
      policy.resolve("https://localhost/x").await,
      Err(DestinationError::Rejected)
    ));
    let public = "8.8.8.8:443".parse().unwrap();
    for private in [
      "10.1.1.1:443",
      "127.0.0.1:443",
      "169.254.1.2:443",
      "100.64.0.1:443",
      "[fd00::1]:443",
      "[fe80::1]:443",
      "169.254.169.254:443",
      "168.63.129.16:443",
    ] {
      assert!(
        !all_allowed(&[public, private.parse().unwrap()], false),
        "{private}"
      );
    }
    assert!(all_allowed(
      &[public, "[2606:4700::1111]:443".parse().unwrap()],
      false
    ));
  }
}
