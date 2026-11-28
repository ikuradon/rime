use axum::{
  Json,
  http::header::CACHE_CONTROL,
  response::{IntoResponse as _, Response},
};

use super::{Api, Failure};
use crate::store::Id;

pub(super) async fn page(
  api: &Api,
  key: Id,
  cursor: String,
  now: u64,
) -> Result<Response, Failure> {
  let page = api
    .store
    .run(move |db| db.security_changes(key, cursor, now))
    .await
    .map_err(Failure::store)?;
  Ok(([(CACHE_CONTROL, "private, no-store")], Json(page)).into_response())
}
