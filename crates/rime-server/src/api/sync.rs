use axum::{
  Json,
  http::Method,
  response::{IntoResponse as _, Response},
};
use rime_api::ErrorCode;
use serde::de::DeserializeOwned;

use super::{Api, Failure};
use crate::store::{Id, Operation, SyncRequest, hash};

pub(super) fn route(
  method: &Method,
  target: &str,
  body: &[u8],
) -> Result<Option<SyncRequest>, ErrorCode> {
  let mut segments = target.split('/');
  if segments.next() != Some("") || segments.next() != Some("v1") || segments.next() != Some("sync")
  {
    return Ok(None);
  }
  let rest: Vec<_> = segments.collect();
  let operation = || Operation {
    method: method.as_str().into(),
    target: target.into(),
    body_hash: hash(body),
  };
  let request = match (method, rest.as_slice()) {
    (&Method::POST, ["log-repair"]) => SyncRequest::Repair(parse(body)?, operation()),
    (&Method::POST, ["records"]) => SyncRequest::Append(parse(body)?, operation()),
    (&Method::POST, ["epochs"]) => SyncRequest::Publish(parse(body)?, operation()),
    (&Method::POST, ["epochs", epoch, "parts"]) => SyncRequest::Part(number(epoch)?, parse(body)?),
    (&Method::POST, ["epochs", epoch, "wraps"]) => SyncRequest::Wraps(number(epoch)?, parse(body)?),
    (&Method::GET, ["records", "after", seq]) => SyncRequest::Records(number(seq)?),
    (&Method::GET, ["checkpoints", seq, "parts", index]) => {
      SyncRequest::ReadPart(number(seq)?, number(index)?)
    }
    (&Method::GET, ["checkpoints", seq, "wraps"]) => SyncRequest::ReadWraps(number(seq)?),
    (&Method::GET, ["keys", "self"]) => SyncRequest::SelfKeys,
    _ => return Ok(None),
  };
  Ok(Some(request))
}

pub(super) async fn handle(api: &Api, key: Id, request: SyncRequest) -> Result<Response, Failure> {
  let clock = api.clock.clone();
  api
    .store
    .run(move |db| db.sync_request(key, request, clock.as_ref()))
    .await
    .map(|reply| Json(reply).into_response())
    .map_err(Failure::store)
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, ErrorCode> {
  serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)
}

fn number<T: std::str::FromStr>(value: &str) -> Result<T, ErrorCode> {
  if value.bytes().all(|c| c.is_ascii_digit()) {
    value.parse().map_err(|_| ErrorCode::BadRequest)
  } else {
    Err(ErrorCode::BadRequest)
  }
}
