use axum::{
  Json,
  http::Method,
  response::{IntoResponse as _, Response},
};
use rime_api::{ClientState, EndSessionRequest, ErrorCode, Hex32, SessionEnd, StartSessionRequest};

use crate::store::{Id, Operation, hash, sessions::SessionChange};

use super::{Api, Failure, jobs::job_failure};

pub(super) enum Route {
  List,
  Change(SessionChange),
  Ticket,
}

/// Not in `rime-api`: a change there makes new sync rules, and every device then stops signing until
/// the user opens Rime on it.
#[derive(serde::Serialize)]
struct ConnectTicket {
  ticket: Hex32,
}

pub(super) fn route(method: &Method, target: &str, body: &[u8]) -> Result<Option<Route>, Failure> {
  if method == Method::GET && target == "/v1/sessions" {
    return Ok(Some(Route::List));
  }
  if method != Method::POST {
    return Ok(None);
  }
  if target == "/v1/connect-tickets" {
    if !body.is_empty() {
      return Err(ErrorCode::BadRequest.into());
    }
    return Ok(Some(Route::Ticket));
  }
  let (account, client, op_id, expected, state) = match target {
    "/v1/sessions" => {
      let request: StartSessionRequest =
        serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)?;
      (
        request.account_id,
        request.client_key,
        request.op_id,
        request.expected_generation,
        ClientState::Known,
      )
    }
    "/v1/sessions/end" => {
      let request: EndSessionRequest =
        serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)?;
      let state = match request.end {
        SessionEnd::Logout => ClientState::LoggedOut,
        SessionEnd::Block => ClientState::Blocked,
      };
      (
        request.account_id,
        request.client_key,
        request.op_id,
        request.expected_generation,
        state,
      )
    }
    _ => return Ok(None),
  };
  Ok(Some(Route::Change(SessionChange {
    account: account.to_bytes(),
    client: client.to_bytes(),
    op_id: op_id.to_bytes(),
    expected,
    state,
    operation: Operation {
      method: method.as_str().to_owned(),
      target: target.to_owned(),
      body_hash: hash(body),
    },
  })))
}

pub(super) async fn handle(api: &Api, key: Id, route: Route) -> Result<Response, Failure> {
  let clock = api.clock.clone();
  match route {
    Route::List => api
      .store
      .list_sessions(key, clock)
      .await
      .map(|reply| Json(reply).into_response()),
    Route::Change(change) => api
      .store
      .change_session(key, change, clock)
      .await
      .map(|reply| Json(reply).into_response()),
    Route::Ticket => api
      .store
      .issue_ticket(key, clock)
      .await
      .map(|ticket| Json(ConnectTicket { ticket }).into_response()),
  }
  .map_err(|error| job_failure(error, api.clock.now()))
}
