use axum::{
  Json,
  http::{Method, StatusCode},
  response::{IntoResponse as _, Response},
};
use rime_api::{ErrorCode, PutPushProbe};

use super::{Api, Failure, Id};

pub(super) const PATH: &str = "/v1/devices/self/push/probe";

pub(super) async fn handle(
  api: &Api,
  device: Id,
  method: &Method,
  body: &[u8],
  now: u64,
) -> Result<Response, Failure> {
  match *method {
    Method::GET => api
      .store
      .run(move |db| db.push_probe_status(device, now))
      .await
      .map(|status| Json(status).into_response())
      .map_err(Failure::store),
    Method::PUT => {
      let request: PutPushProbe =
        serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)?;
      if !matches!(request.delay_minutes, 0 | 1 | 5 | 15) {
        return Err(ErrorCode::BadRequest.into());
      }
      api
        .store
        .run(move |db| db.schedule_push_probe(device, request, now))
        .await
        .map(|reservation| Json(reservation).into_response())
        .map_err(Failure::store)
    }
    Method::DELETE => api
      .store
      .run(move |db| db.cancel_push_probe(device, now))
      .await
      .map(|()| StatusCode::NO_CONTENT.into_response())
      .map_err(Failure::store),
    _ => Err(ErrorCode::NotFound.into()),
  }
}
