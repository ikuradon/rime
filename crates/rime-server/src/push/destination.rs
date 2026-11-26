use std::{collections::HashSet, io, net::SocketAddr, path::Path, time::Duration};

use anyhow::{Context as _, Result};
use rime_api::ErrorCode;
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

impl From<DestinationError> for ErrorCode {
  fn from(error: DestinationError) -> Self {
    match error {
      DestinationError::Rejected => Self::BadRequest,
      DestinationError::Resolution => Self::Unavailable,
    }
  }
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
  pub(crate) async fn validate_registration(&self, input: &str) -> Result<(), ErrorCode> {
    self.resolve(input).await.map(drop).map_err(ErrorCode::from)
  }

  pub(super) async fn resolve(&self, input: &str) -> Result<Destination, DestinationError> {
    self.resolve_with(input, resolve_host).await
  }

  async fn resolve_with(
    &self,
    input: &str,
    lookup: impl AsyncFnOnce(Host<&str>, u16) -> io::Result<Vec<SocketAddr>>,
  ) -> Result<Destination, DestinationError> {
    let (url, loopback) = self.parse(input).ok_or(DestinationError::Rejected)?;
    let host = url.host().ok_or(DestinationError::Rejected)?;
    let port = url.port().unwrap_or(443);
    let addresses = tokio::time::timeout(Duration::from_secs(3), lookup(host, port))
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
  const EXACT: &[&str] = &["fcm.googleapis.com", "push.services.mozilla.com"];
  const SUFFIXES: &[&str] = &[
    ".push.apple.com",
    ".push.services.mozilla.com",
    ".notify.windows.com",
  ];
  EXACT.contains(&host)
    || host
      .strip_prefix("jmt")
      .and_then(|host| host.strip_suffix(".google.com"))
      .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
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
      "jmt8.google.com",
      "jmt00240.google.com",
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
      "https://jmt.google.com",
      "https://jmt17a.google.com",
      "https://jmt17.stage.google.com",
      "https://jmt17.google.com.example",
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

  #[tokio::test(start_paused = true)]
  async fn allowed_endpoint_dns_failure_is_retryable() {
    let policy = PushDestinations::default();
    let endpoint = "https://fcm.googleapis.com/capability";
    let unavailable = policy
      .resolve_with(endpoint, async |host, port| {
        assert_eq!(host, Host::Domain("fcm.googleapis.com"));
        assert_eq!(port, 443);
        Err(io::ErrorKind::TimedOut.into())
      })
      .await
      .err()
      .map(ErrorCode::from);
    assert_eq!(unavailable, Some(ErrorCode::Unavailable));

    let timeout = policy
      .resolve_with(endpoint, async |_, _| std::future::pending().await)
      .await
      .err()
      .map(ErrorCode::from);
    assert_eq!(timeout, Some(ErrorCode::Unavailable));

    let rejected = policy
      .resolve_with("https://unknown.example/capability", async |_, _| {
        panic!("must reject a disallowed host before DNS lookup");
      })
      .await
      .err()
      .map(ErrorCode::from);
    assert_eq!(rejected, Some(ErrorCode::BadRequest));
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
