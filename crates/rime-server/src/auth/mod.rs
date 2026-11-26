//! Authentication of the bytes received at the HTTP boundary.

use axum::http::{HeaderMap, Method, Uri, header::AUTHORIZATION};
use rime_api::{
  ErrorCode,
  auth::{MAX_SKEW_SECS, RequestAuth, check_origin, check_target, is_fresh},
};

use crate::store::{Id, Store};

pub(crate) fn parse(headers: &HeaderMap) -> Result<RequestAuth, ErrorCode> {
  let mut values = headers.get_all(AUTHORIZATION).iter();
  let value = values
    .next()
    .and_then(|v| v.to_str().ok())
    .ok_or(ErrorCode::Unauthorized)?;
  if values.next().is_some() {
    return Err(ErrorCode::Unauthorized);
  }
  RequestAuth::parse(value).map_err(|_| ErrorCode::Unauthorized)
}

pub(crate) fn target<'a>(
  origin: &str,
  method: &Method,
  uri: &'a Uri,
) -> Result<&'a str, ErrorCode> {
  check_origin(origin).map_err(|_| ErrorCode::BadRequest)?;
  if uri.scheme().is_some()
    || uri.authority().is_some()
    || !matches!(
      *method,
      Method::GET | Method::POST | Method::PUT | Method::DELETE
    )
  {
    return Err(ErrorCode::BadRequest);
  }
  let raw = uri.path_and_query().ok_or(ErrorCode::BadRequest)?.as_str();
  check_target(raw).map_err(|_| ErrorCode::BadRequest)?;
  Ok(raw)
}

pub(crate) async fn authenticate(
  store: &Store,
  auth: &RequestAuth,
  origin: &str,
  method: &str,
  target: &str,
  body: &[u8],
  now: u64,
) -> Result<Id, ErrorCode> {
  if !is_fresh(auth.ts, now) {
    return Err(ErrorCode::Unauthorized);
  }
  rime_core::server::verify_request(auth, origin, method, target, body)
    .map_err(|_| ErrorCode::Unauthorized)?;
  let key = auth.key.to_bytes();
  let nonce = auth.nonce.to_bytes();
  let expires_at = auth.ts.saturating_add(MAX_SKEW_SECS);
  let inserted = store
    .run(move |db| db.consume_auth(key, nonce, expires_at, now))
    .await
    .map_err(|_| {
      tracing::warn!("authentication replay store unavailable");
      ErrorCode::Unavailable
    })?;
  if !inserted {
    return Err(ErrorCode::Unauthorized);
  }
  Ok(key)
}
