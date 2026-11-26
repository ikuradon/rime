use axum::{
  Json,
  http::{Method, StatusCode},
  response::{IntoResponse as _, Response},
};
use rime_api::{EnrollmentMessage, EnrollmentReply, ErrorCode, Hex32, PushMessage};
use serde::Deserialize;

use super::{Api, Failure};
use crate::{
  ports::PushTarget,
  store::{EnrollmentRoute, Id, Operation, Reply, hash},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeRequest {}

pub(super) fn route(
  method: &Method,
  target: &str,
  body: &[u8],
  origin: &str,
) -> Result<Option<EnrollmentRoute>, Failure> {
  let from_json = |error| {
    let _: serde_json::Error = error;
    ErrorCode::BadRequest
  };
  let operation = || Operation {
    method: method.to_string(),
    target: target.to_owned(),
    body_hash: hash(body),
  };
  let trigger = || {
    if !body.is_empty() {
      let RevokeRequest {} = serde_json::from_slice(body).map_err(from_json)?;
    }
    Ok::<(), Failure>(())
  };
  let parts: Vec<_> = target.split('/').collect();
  let route = match (method, parts.as_slice()) {
    (&Method::POST, ["", "v1", "enrollments"]) => EnrollmentRoute::Start(
      serde_json::from_slice(body).map_err(from_json)?,
      operation(),
    ),
    (&Method::POST, ["", "v1", "enrollments", id, "messages"]) => EnrollmentRoute::Message(
      parse_id(id)?,
      serde_json::from_slice(body).map_err(from_json)?,
      operation(),
    ),
    (&Method::GET, ["", "v1", "enrollments", id, "new-device"]) => {
      EnrollmentRoute::Bundle(parse_id(id)?)
    }
    (&Method::GET, ["", "v1", "devices", "self", "enrollments"]) => EnrollmentRoute::Pending,
    (&Method::GET, ["", "v1", "devices"]) => EnrollmentRoute::Devices,
    (&Method::POST, ["", "v1", "devices", id, "revoke"]) => {
      let RevokeRequest {} = serde_json::from_slice(body).map_err(from_json)?;
      EnrollmentRoute::Revoke(parse_id(id)?)
    }
    (&Method::POST, ["", "v1", "devices", id, "revoke", "cancel"]) => {
      trigger()?;
      EnrollmentRoute::CancelRevoke(parse_id(id)?)
    }
    (&Method::POST, ["", "v1", "enrollments", id, "takeover"]) => EnrollmentRoute::Takeover(
      parse_id(id)?,
      serde_json::from_slice(body).map_err(from_json)?,
      operation(),
      origin.to_owned(),
    ),
    (&Method::GET, ["", "v1", "transfers"]) => EnrollmentRoute::Transfers,
    (&Method::POST, ["", "v1", "transfers", id, "cancel"]) => {
      trigger()?;
      EnrollmentRoute::CancelTransfer(parse_id(id)?)
    }
    (&Method::GET, ["", "v1", "enrollments", id, "transfer"]) => {
      EnrollmentRoute::Transfer(parse_id(id)?)
    }
    (&Method::POST, ["", "v1", "enrollments", id, "transfer", "complete"]) => {
      trigger()?;
      EnrollmentRoute::CompleteTransfer(parse_id(id)?)
    }
    (&Method::GET, ["", "v1", "devices", "self", "revocation"]) => EnrollmentRoute::Revocation,
    (&Method::PUT, ["", "v1", "devices", "self", "push"]) => {
      EnrollmentRoute::SetPush(serde_json::from_slice(body).map_err(from_json)?)
    }
    (&Method::DELETE, ["", "v1", "devices", "self", "push"]) => EnrollmentRoute::DeletePush,
    _ => return Ok(None),
  };
  Ok(Some(route))
}

fn parse_id(raw: &str) -> Result<Id, Failure> {
  let parsed = Hex32::try_from(raw.to_owned()).map_err(|_| ErrorCode::BadRequest)?;
  Ok(parsed.to_bytes())
}

pub(super) async fn handle(
  api: &Api,
  key: Id,
  route: EnrollmentRoute,
) -> Result<Response, Failure> {
  if let EnrollmentRoute::SetPush(push) = &route
    && !api
      .push_destinations
      .accepts(&push.subscription.endpoint)
      .await
  {
    return Err(ErrorCode::BadRequest.into());
  }
  let notify = match &route {
    EnrollmentRoute::Message(
      id,
      EnrollmentMessage::ReshareContribution { .. } | EnrollmentMessage::Cancel {},
      _,
    ) => Some(*id),
    _ => None,
  };
  let clock = api.clock.clone();
  let reply = api
    .store
    .enroll(key, route, clock)
    .await
    .map_err(Failure::store)?;
  if let (
    Some(sender),
    Some(id),
    Reply::Message(EnrollmentReply::Accepted { .. } | EnrollmentReply::Cancelled {}),
  ) = (&api.push_sender, notify, &reply)
  {
    match api.store.enrollment_push_recipient(key, id).await {
      Ok(Some(device)) => {
        // The transaction already committed. Polling covers missed wake-ups.
        drop(sender.send(
          PushTarget::Device(Hex32::from_bytes(&device)),
          PushMessage::Enrollment {
            enrollment_id: Hex32::from_bytes(&id),
          },
        ));
      }
      Ok(None) => (),
      Err(_) => tracing::debug!("Web Push enrollment recipient unavailable"),
    }
  }
  Ok(match reply {
    Reply::Empty => StatusCode::NO_CONTENT.into_response(),
    _ => Json(reply).into_response(),
  })
}
