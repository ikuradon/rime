use std::{
  borrow::Cow,
  net::{IpAddr, Ipv6Addr, SocketAddr},
};

use axum::http::HeaderMap;
use ipnet::{IpNet, Ipv4Net};
use serde::Deserialize;

use super::RelayConfig;

/// The client-address header written by the configured trusted proxies.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForwardedHeader {
  /// A comma-separated list of IP addresses.
  #[default]
  XForwardedFor,
  /// RFC 7239 Forwarded, using the `for` parameter.
  Forwarded,
}

pub(crate) fn prepare_trusted_proxies(proxies: &mut [IpNet]) {
  for proxy in proxies {
    if let IpNet::V6(network) = *proxy
      && let Some(prefix) = network.prefix_len().checked_sub(96)
      && let Some(ip) = network.network().to_ipv4_mapped()
      && let Ok(mapped) = Ipv4Net::new(ip, prefix)
    {
      *proxy = IpNet::V4(mapped);
    }
    let minimum = match proxy {
      IpNet::V4(_) => 8,
      IpNet::V6(_) => 32,
    };
    if proxy.prefix_len() < minimum {
      tracing::warn!(cidr = %proxy, "trusted_proxies contains a broad range. Use proxy-only CIDRs");
    }
  }
}

pub(super) fn group(peer: IpAddr, headers: &HeaderMap, config: &RelayConfig) -> IpAddr {
  let client = client_ip(
    peer,
    headers,
    config.forwarded_header,
    &config.trusted_proxies,
  );
  group_ip(client, config.ipv6_prefix_length)
}

pub(crate) fn client_ip(
  peer: IpAddr,
  headers: &HeaderMap,
  header: ForwardedHeader,
  proxies: &[IpNet],
) -> IpAddr {
  let peer = peer.to_canonical();
  if trusted(peer, proxies) {
    forwarded_client(headers, header, proxies).unwrap_or(peer)
  } else {
    peer
  }
}

pub(crate) fn group_ip(ip: IpAddr, ipv6_prefix_length: u8) -> IpAddr {
  match ip.to_canonical() {
    IpAddr::V4(ip) => IpAddr::V4(ip),
    IpAddr::V6(ip) => {
      let host_bits = u32::from(128 - ipv6_prefix_length);
      let mask = u128::MAX.checked_shl(host_bits).unwrap_or_default();
      IpAddr::V6(Ipv6Addr::from_bits(ip.to_bits() & mask))
    }
  }
}

fn trusted(ip: IpAddr, proxies: &[IpNet]) -> bool {
  proxies.iter().any(|net| net.contains(&ip))
}

fn forwarded_client(
  headers: &HeaderMap,
  header: ForwardedHeader,
  proxies: &[IpNet],
) -> Option<IpAddr> {
  let name = match header {
    ForwardedHeader::XForwardedFor => "x-forwarded-for",
    ForwardedHeader::Forwarded => "forwarded",
  };

  // A trusted proxy writes the rightmost hop. Only a trusted hop can vouch for
  // the next address to its left. Ignore everything to the left of the first
  // untrusted hop, even when the untrusted client supplied malformed data.
  for field in headers.get_all(name).iter().rev() {
    let mut remaining = Some(field.as_bytes());
    while let Some(tail) = remaining {
      let (left, part) = match header {
        ForwardedHeader::XForwardedFor => {
          let mut parts = tail.rsplitn(2, |&byte| byte == b',');
          let part = parts.next()?;
          (parts.next(), part)
        }
        ForwardedHeader::Forwarded => split_right(tail, b',')?,
      };
      let ip = match header {
        ForwardedHeader::XForwardedFor => parse_node(str::from_utf8(part.trim_ascii()).ok()?),
        ForwardedHeader::Forwarded => parse_forwarded(part),
      }?
      .to_canonical();
      if !trusted(ip, proxies) {
        return Some(ip);
      }
      remaining = left;
    }
  }
  None
}

// Split from the trusted (right) side, respecting separators inside quoted strings.
fn split_right(value: &[u8], separator: u8) -> Option<(Option<&[u8]>, &[u8])> {
  let mut quoted = false;
  for (index, &byte) in value.iter().enumerate().rev() {
    if byte == b'"' {
      let escapes = value[..index]
        .iter()
        .rev()
        .take_while(|&&byte| byte == b'\\')
        .count();
      if escapes % 2 == 0 {
        quoted = !quoted;
      }
    } else if byte == separator && !quoted {
      return Some((Some(&value[..index]), &value[index + 1..]));
    }
  }
  (!quoted).then_some((None, value))
}

fn parse_forwarded(element: &[u8]) -> Option<IpAddr> {
  let mut remaining = Some(element);
  let mut ip = None;
  while let Some(tail) = remaining {
    let (left, pair) = split_right(tail, b';')?;
    remaining = left;
    if !pair.trim_ascii().is_empty() {
      let separator = pair.iter().position(|&byte| byte == b'=')?;
      if pair[..separator].trim_ascii().eq_ignore_ascii_case(b"for") {
        if ip.is_some() {
          return None;
        }
        let value = str::from_utf8(pair[separator + 1..].trim_ascii()).ok()?;
        ip = Some(parse_node(&unquote(value)?)?);
      }
    }
  }
  ip
}

fn unquote(value: &str) -> Option<Cow<'_, str>> {
  let Some(quoted) = value.strip_prefix('"') else {
    return Some(Cow::Borrowed(value));
  };
  let inner = quoted.strip_suffix('"')?;
  if !inner.contains('\\') {
    return Some(Cow::Borrowed(inner));
  }
  let mut unescaped = String::with_capacity(inner.len());
  let mut chars = inner.chars();
  while let Some(ch) = chars.next() {
    unescaped.push(if ch == '\\' { chars.next()? } else { ch });
  }
  Some(Cow::Owned(unescaped))
}

fn parse_node(value: &str) -> Option<IpAddr> {
  if let Ok(ip) = value.parse::<IpAddr>() {
    return Some(ip);
  }
  if let Ok(addr) = value.parse::<SocketAddr>() {
    return Some(addr.ip());
  }
  value
    .strip_prefix('[')?
    .strip_suffix(']')?
    .parse::<Ipv6Addr>()
    .ok()
    .map(IpAddr::V6)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use std::{
    collections::BTreeSet,
    sync::{
      Arc,
      atomic::{AtomicUsize, Ordering},
    },
  };

  use axum::http::HeaderValue;
  use tracing_subscriber::{
    Layer,
    layer::{Context, SubscriberExt as _},
  };

  use super::*;

  fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
  }

  #[test]
  fn broad_proxy_ranges_warn_at_router_startup() {
    struct CountWarnings(Arc<AtomicUsize>);
    impl<S: tracing::Subscriber> Layer<S> for CountWarnings {
      fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        if *event.metadata().level() == tracing::Level::WARN {
          self.0.fetch_add(1, Ordering::Relaxed);
        }
      }
    }

    let warnings = Arc::new(AtomicUsize::new(0));
    let subscriber = tracing_subscriber::registry().with(CountWarnings(Arc::clone(&warnings)));
    tracing::subscriber::with_default(subscriber, || {
      for (cidr, expected) in [
        ("0.0.0.0/0", 1),
        ("192.0.0.0/7", 1),
        ("::/0", 1),
        ("2001:db8::/31", 1),
        ("::ffff:192.0.0.0/103", 1),
        ("192.0.0.0/8", 0),
        ("2001:db8::/32", 0),
        ("::ffff:192.0.0.0/104", 0),
        ("192.0.2.1/32", 0),
      ] {
        let config = RelayConfig {
          trusted_proxies: vec![cidr.parse().unwrap()],
          ..RelayConfig::default()
        };
        let _router = crate::router_with_relay(config, Arc::new(BTreeSet::new()), None).unwrap();
        assert_eq!(warnings.swap(0, Ordering::Relaxed), expected, "{cidr}");
      }
    });
  }

  #[test]
  fn mapped_ipv4_proxy_ranges_are_normalized_and_keep_their_scope() {
    let mut config = RelayConfig {
      trusted_proxies: vec![
        "::ffff:192.0.2.16/124".parse().unwrap(),
        "2001:db8::/48".parse().unwrap(),
      ],
      ..RelayConfig::default()
    };
    prepare_trusted_proxies(&mut config.trusted_proxies);
    assert_eq!(
      config.trusted_proxies[0],
      "192.0.2.16/28".parse::<IpNet>().unwrap()
    );
    assert!(trusted(ip("192.0.2.16"), &config.trusted_proxies));
    assert!(trusted(ip("192.0.2.31"), &config.trusted_proxies));
    assert!(!trusted(ip("192.0.2.32"), &config.trusted_proxies));
    assert!(trusted(ip("2001:db8::1"), &config.trusted_proxies));
    assert!(!trusted(ip("203.0.113.1"), &["::/0".parse().unwrap()]));
  }

  #[test]
  fn x_forwarded_for_walks_header_fields_from_the_right() {
    let config = RelayConfig {
      trusted_proxies: vec![
        "192.0.2.0/28".parse().unwrap(),
        "2001:db8:ff::/64".parse().unwrap(),
      ],
      ..RelayConfig::default()
    };
    let mut headers = HeaderMap::new();
    headers.append(
      "x-forwarded-for",
      HeaderValue::from_static("not-an-address, 203.0.113.7"),
    );
    headers.append(
      "x-forwarded-for",
      HeaderValue::from_static("2001:db8:ff::2, 192.0.2.3"),
    );
    headers.insert("forwarded", HeaderValue::from_static("for=198.51.100.3"));
    assert_eq!(
      group(ip("::ffff:192.0.2.2"), &headers, &config),
      ip("203.0.113.7")
    );
    assert_eq!(group(ip("192.0.2.20"), &headers, &config), ip("192.0.2.20"));
  }

  #[test]
  fn forwarded_handles_quoted_ipv6_ports_escaped_quotes_and_multiple_hops() {
    let config = RelayConfig {
      trusted_proxies: vec!["192.0.2.0/28".parse().unwrap()],
      forwarded_header: ForwardedHeader::Forwarded,
      ..RelayConfig::default()
    };
    let mut headers = HeaderMap::new();
    headers.append(
      "forwarded",
      HeaderValue::from_static(
        r#"for="broken, FOR="[2001:db8:2:3::f]:8443";x="quoted \" ;foo,bar";proto=https"#,
      ),
    );
    headers.append(
      "forwarded",
      HeaderValue::from_static("for=192.0.2.3;proto=https"),
    );
    headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.7"));
    assert_eq!(
      group(ip("192.0.2.2"), &headers, &config),
      ip("2001:db8:2:3::")
    );
  }

  #[test]
  fn malformed_selected_hop_does_not_fall_back_to_the_other_header_or_skip_a_hop() {
    let config = RelayConfig {
      trusted_proxies: vec!["192.0.2.0/28".parse().unwrap()],
      forwarded_header: ForwardedHeader::Forwarded,
      ..RelayConfig::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.7"));
    let peer = ip("192.0.2.2");
    assert_eq!(group(peer, &headers, &config), peer);
    for header in [
      "for=198.51.100.1, for=unknown, for=192.0.2.3",
      "for=198.51.100.1, for=192.0.2.3;for=203.0.113.7",
      "for=192.0.2.3",
    ] {
      headers.insert("forwarded", HeaderValue::from_static(header));
      assert_eq!(group(peer, &headers, &config), peer);
    }
    headers.insert(
      "forwarded",
      HeaderValue::from_bytes(b"for=198.51.100.1, for=\xff, for=192.0.2.3").unwrap(),
    );
    assert_eq!(group(peer, &headers, &config), peer);
  }

  #[test]
  fn ipv6_prefix_is_configurable_and_mapped_ipv4_keeps_its_full_address() {
    let headers = HeaderMap::new();
    let ipv6 = ip("2001:db8:abcd:12f4:1::a");
    let ipv4_mapped = ip("::ffff:203.0.113.7");
    for (prefix, expected) in [
      (0, "::"),
      (56, "2001:db8:abcd:1200::"),
      (128, "2001:db8:abcd:12f4:1::a"),
    ] {
      let config = RelayConfig {
        ipv6_prefix_length: prefix,
        ..RelayConfig::default()
      };
      assert_eq!(group(ipv6, &headers, &config), ip(expected));
      assert_eq!(group(ipv4_mapped, &headers, &config), ip("203.0.113.7"));
    }
  }
}
