//! Request authentication: every API request is signed by the device key.
//!
//! This module fixes the **bytes** that are signed and the header format, so
//! that the device (`rime-wasm`), the server and anything in between agree
//! on them; the BIP-340 signing and verification themselves are `rime-core`'s
//! (U1-e). Test vectors: `packages/api-types/vectors/request-auth.json`
//! (checked by `tests/auth_vectors.rs` here and by
//! `packages/api-types/test/auth.test.ts`, an independent implementation of
//! the digest).
//!
//! Signed digest (same tagged hash as `rime-core`: `SHA-256(SHA-256(tag) ‖
//! SHA-256(tag) ‖ parts)`, each part prefixed with its length as a 4-byte
//! big-endian integer), tag [`AUTH_TAG`], parts in this order:
//!
//! 1. the server's **configured** public origin (`RIME_PUBLIC_ORIGIN`, never
//!    the `Host` header), e.g. `https://rime.example` ([`check_origin`]);
//! 2. the method (`GET`, `POST`, `PUT`, `DELETE`);
//! 3. the request target exactly as sent: an absolute path under `/v1/`
//!    from a restricted alphabet, no query, no dot segments, no `//`, no
//!    trailing `/` ([`check_target`]). Anything else is refused before
//!    authentication, so there is nothing to normalize; a reverse proxy must
//!    pass the path through unchanged;
//! 4. SHA-256 of the body bytes exactly as received (not re-serialized);
//!    `GET` and `DELETE` have an empty body;
//! 5. the timestamp, 8 bytes big-endian;
//! 6. the request nonce, 16 bytes;
//! 7. the device key, 32 bytes.
//!
//! Header ([`RequestAuth`]), exactly this form:
//! `Authorization: Rime-v1 key=<64 hex>, ts=<decimal>, nonce=<32 hex>, sig=<128 hex>`.
//!
//! Server order: parse the header → check origin/method/target → freshness
//! ([`is_fresh`], window inclusive at both ends) → verify the signature →
//! insert `(key, nonce)` into the durable nonce table with a unique
//! constraint (one statement; a conflict is a replay) → only then
//! authorize (key state, role, account) and handle. A used nonce stays used
//! even if handling fails (retries sign anew; idempotency comes from the
//! operation ids). Rows may be purged once `now > ts + MAX_SKEW_SECS`
//! (they can no longer pass the freshness check); they survive restarts.

use sha2::{Digest as _, Sha256};

use crate::{Hex, Hex32, Hex64};

/// Tag of the signed digest.
pub const AUTH_TAG: &str = "rime/api/v1/request";
/// Scheme in the `Authorization` header.
pub const AUTH_SCHEME: &str = "Rime-v1";
/// Allowed clock difference, in seconds, either way (inclusive).
pub const MAX_SKEW_SECS: u64 = 60;
/// Longest accepted request target.
pub const MAX_TARGET_LEN: usize = 256;

/// 16-byte request nonce.
pub type Nonce16 = Hex<16>;

/// Why a request was refused before or during authentication (all map to
/// `unauthorized`, except a malformed request line, which is `bad_request`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthError {
  /// The origin is not a canonical origin.
  Origin,
  /// Method not allowed.
  Method,
  /// The target is not in the canonical form.
  Target,
  /// `GET` or `DELETE` with a body.
  Body,
  /// The header is not exactly in the documented form.
  Header,
}

/// The parsed `Authorization` header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestAuth {
  /// Device key.
  pub key: Hex32,
  /// Unix seconds.
  pub ts: u64,
  /// Request nonce.
  pub nonce: Nonce16,
  /// BIP-340 signature over [`signing_digest`].
  pub sig: Hex64,
}

impl RequestAuth {
  /// Parses the header value (without `Authorization: `). Strict: one space
  /// after the scheme, `, ` between fields, fields in order, `ts` without
  /// leading zeros.
  ///
  /// # Errors
  ///
  /// [`AuthError::Header`] for anything else.
  pub fn parse(value: &str) -> Result<Self, AuthError> {
    let rest = value
      .strip_prefix(AUTH_SCHEME)
      .and_then(|r| r.strip_prefix(' '))
      .ok_or(AuthError::Header)?;
    let mut fields = rest.split(", ");
    let mut field = |name: &str| {
      fields
        .next()
        .and_then(|f| f.strip_prefix(name))
        .and_then(|f| f.strip_prefix('='))
        .map(str::to_owned)
        .ok_or(AuthError::Header)
    };
    let key = Hex32::try_from(field("key")?).map_err(|_| AuthError::Header)?;
    let ts_str = field("ts")?;
    let nonce = Nonce16::try_from(field("nonce")?).map_err(|_| AuthError::Header)?;
    let sig = Hex64::try_from(field("sig")?).map_err(|_| AuthError::Header)?;
    if fields.next().is_some() {
      return Err(AuthError::Header);
    }
    let canonical_ts = !ts_str.is_empty()
      && ts_str.len() <= 20
      && ts_str.bytes().all(|c| c.is_ascii_digit())
      && (ts_str == "0" || !ts_str.starts_with('0'));
    let ts = ts_str
      .parse::<u64>()
      .ok()
      .filter(|_| canonical_ts)
      .ok_or(AuthError::Header)?;
    Ok(Self {
      key,
      ts,
      nonce,
      sig,
    })
  }

  /// The header value.
  pub fn to_header(&self) -> String {
    format!(
      "{AUTH_SCHEME} key={}, ts={}, nonce={}, sig={}",
      self.key.as_str(),
      self.ts,
      self.nonce.as_str(),
      self.sig.as_str()
    )
  }
}

/// What the device signs.
#[derive(Clone, Copy, Debug)]
pub struct RequestToSign<'a> {
  /// Configured public origin of the server.
  pub origin: &'a str,
  /// HTTP method.
  pub method: &'a str,
  /// Request target as sent.
  pub target: &'a str,
  /// Body bytes as sent.
  pub body: &'a [u8],
  /// Device key.
  pub key: &'a Hex32,
  /// Unix seconds.
  pub ts: u64,
  /// Request nonce.
  pub nonce: &'a Nonce16,
}

/// `scheme://host[:port]`, lowercase. `https` for any host without the
/// default port written out; `http` only for `localhost` and `127.0.0.1`
/// (development). No path, no trailing `/`, no user info.
///
/// # Errors
///
/// [`AuthError::Origin`].
pub fn check_origin(origin: &str) -> Result<(), AuthError> {
  let (host_port, https) = if let Some(rest) = origin.strip_prefix("https://") {
    (rest, true)
  } else if let Some(rest) = origin.strip_prefix("http://") {
    (rest, false)
  } else {
    return Err(AuthError::Origin);
  };
  let (host, port) = match host_port.split_once(':') {
    Some((h, p)) => (h, Some(p)),
    None => (host_port, None),
  };
  let host_ok = !host.is_empty()
    && host.len() <= 253
    && !host.starts_with(['.', '-'])
    && !host.ends_with(['.', '-'])
    && !host.contains("..")
    && host
      .bytes()
      .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'.' || c == b'-');
  let port_ok = port.is_none_or(|p| {
    !p.is_empty()
      && !p.starts_with('0')
      && p.len() <= 5
      && p.bytes().all(|c| c.is_ascii_digit())
      && p
        .parse::<u16>()
        .is_ok_and(|n| n != if https { 443 } else { 80 })
  });
  let scheme_ok = https || host == "localhost" || host == "127.0.0.1";
  if host_ok && port_ok && scheme_ok {
    Ok(())
  } else {
    Err(AuthError::Origin)
  }
}

/// `/v1/` followed by segments of `[a-z0-9_-]`, separated by single `/`, no
/// trailing `/`, no query, at most [`MAX_TARGET_LEN`] bytes.
///
/// # Errors
///
/// [`AuthError::Target`].
pub fn check_target(target: &str) -> Result<(), AuthError> {
  let ok = target.len() <= MAX_TARGET_LEN
    && target.strip_prefix("/v1/").is_some_and(|rest| {
      rest.split('/').all(|seg| {
        !seg.is_empty()
          && seg
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
      })
    });
  if ok { Ok(()) } else { Err(AuthError::Target) }
}

fn check_method(method: &str, body: &[u8]) -> Result<(), AuthError> {
  match method {
    "GET" | "DELETE" if body.is_empty() => Ok(()),
    "GET" | "DELETE" => Err(AuthError::Body),
    "POST" | "PUT" => Ok(()),
    _ => Err(AuthError::Method),
  }
}

/// The parts of the tagged hash, after the canonical-form checks.
///
/// # Errors
///
/// [`AuthError::Origin`], [`AuthError::Method`], [`AuthError::Target`],
/// [`AuthError::Body`].
pub fn signing_parts(req: &RequestToSign<'_>) -> Result<Vec<Vec<u8>>, AuthError> {
  check_origin(req.origin)?;
  check_method(req.method, req.body)?;
  check_target(req.target)?;
  Ok(vec![
    req.origin.as_bytes().to_vec(),
    req.method.as_bytes().to_vec(),
    req.target.as_bytes().to_vec(),
    Sha256::digest(req.body).to_vec(),
    req.ts.to_be_bytes().to_vec(),
    req.nonce.to_bytes().to_vec(),
    req.key.to_bytes().to_vec(),
  ])
}

/// The 32-byte digest the device signs with BIP-340.
///
/// # Errors
///
/// As [`signing_parts`].
pub fn signing_digest(req: &RequestToSign<'_>) -> Result<[u8; 32], AuthError> {
  let parts = signing_parts(req)?;
  let tag = Sha256::digest(AUTH_TAG.as_bytes());
  let mut h = Sha256::new();
  h.update(tag);
  h.update(tag);
  for part in &parts {
    // Every part is bounded (origin ≤ 300 bytes, target ≤ 256).
    let len = u32::try_from(part.len()).map_err(|_| AuthError::Target)?;
    h.update(len.to_be_bytes());
    h.update(part);
  }
  Ok(h.finalize().into())
}

/// Whether `ts` is within [`MAX_SKEW_SECS`] of `now`, both ends included.
pub const fn is_fresh(ts: u64, now: u64) -> bool {
  ts.abs_diff(now) <= MAX_SKEW_SECS
}
