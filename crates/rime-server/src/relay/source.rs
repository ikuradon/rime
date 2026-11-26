use std::{
  borrow::Cow,
  net::{IpAddr, Ipv6Addr, SocketAddr},
};

use axum::http::HeaderMap;
use ipnet::IpNet;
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

pub(super) fn group(peer: IpAddr, headers: &HeaderMap, config: &RelayConfig) -> IpAddr {
  let peer = peer.to_canonical();
  let client = if trusted(peer, &config.trusted_proxies) {
    forwarded_client(headers, config.forwarded_header, &config.trusted_proxies).unwrap_or(peer)
  } else {
    peer
  };
  match client {
    IpAddr::V4(_) => client,
    IpAddr::V6(ip) => {
      let host_bits = u32::from(128 - config.ipv6_prefix_length);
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
    let mut remaining = Some(field.to_str().ok()?);
    while let Some(tail) = remaining {
      let (left, part) = match header {
        ForwardedHeader::XForwardedFor => tail
          .rsplit_once(',')
          .map_or((None, tail), |(left, part)| (Some(left), part)),
        ForwardedHeader::Forwarded => split_right(tail, b',')?,
      };
      let ip = match header {
        ForwardedHeader::XForwardedFor => parse_node(part.trim()),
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
fn split_right(value: &str, separator: u8) -> Option<(Option<&str>, &str)> {
  let bytes = value.as_bytes();
  let mut quoted = false;
  for (index, &byte) in bytes.iter().enumerate().rev() {
    if byte == b'"' {
      let escapes = bytes[..index]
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

fn parse_forwarded(element: &str) -> Option<IpAddr> {
  let mut remaining = Some(element);
  let mut ip = None;
  while let Some(tail) = remaining {
    let (left, pair) = split_right(tail, b';')?;
    remaining = left;
    if !pair.trim().is_empty() {
      let (name, value) = pair.split_once('=')?;
      if name.trim().eq_ignore_ascii_case("for") {
        if ip.is_some() {
          return None;
        }
        ip = Some(parse_node(&unquote(value.trim())?)?);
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
  use axum::http::HeaderValue;

  use super::*;

  fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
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
