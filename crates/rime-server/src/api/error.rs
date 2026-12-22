use axum::{
  Json,
  http::StatusCode,
  response::{IntoResponse, Response},
};
use rime_api::{ApiError, ErrorBody, ErrorCode};

pub(super) struct Failure(ErrorCode, Option<u64>);

impl Failure {
  pub(super) fn store(error: anyhow::Error) -> Self {
    let error = match error.downcast::<crate::store::Rejection>() {
      Ok(crate::store::Rejection(code, retry)) => return (code, retry).into(),
      Err(error) => error,
    };
    match error.downcast_ref::<rusqlite::Error>() {
      Some(rusqlite::Error::SqliteFailure(code, _)) => tracing::warn!(
        category = "sqlite", sqlite_code = ?code.code, sqlite_extended_code = code.extended_code,
        "API storage operation failed"
      ),
      Some(_) => tracing::warn!(category = "sqlite_result", "API storage operation failed"),
      None if error.is::<rime_core::Error>() => tracing::warn!(
        category = "enrollment_record",
        "API storage operation failed"
      ),
      None => tracing::warn!(category = "storage", "API storage operation failed"),
    }
    ErrorCode::Unavailable.into()
  }
}

impl From<ErrorCode> for Failure {
  fn from(code: ErrorCode) -> Self {
    Self(code, (code == ErrorCode::Unavailable).then_some(1000))
  }
}

impl From<(ErrorCode, Option<u64>)> for Failure {
  fn from((code, retry): (ErrorCode, Option<u64>)) -> Self {
    Self(
      code,
      retry.or_else(|| (code == ErrorCode::Unavailable).then_some(1000)),
    )
  }
}

/// The readiness answer. Asking for it is not a failed API call, so it is not reported as one.
pub(super) fn not_ready() -> Response {
  body(
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
    "service unavailable",
    None,
  )
}

fn body(
  status: StatusCode,
  code: ErrorCode,
  message: &str,
  retry_after_ms: Option<u64>,
) -> Response {
  (
    status,
    Json(ApiError {
      error: ErrorBody {
        code,
        message: message.into(),
        retry_after_ms,
      },
    }),
  )
    .into_response()
}

impl IntoResponse for Failure {
  fn into_response(self) -> Response {
    let Self(code, retry_after_ms) = self;
    let (status, message) = match code {
      ErrorCode::BadRequest => (StatusCode::BAD_REQUEST, "invalid request"),
      ErrorCode::Unauthorized => (StatusCode::UNAUTHORIZED, "authentication failed"),
      ErrorCode::Forbidden => (StatusCode::FORBIDDEN, "request forbidden"),
      ErrorCode::NotFound => (StatusCode::NOT_FOUND, "resource not found"),
      ErrorCode::Conflict => (
        StatusCode::CONFLICT,
        "operation conflicts with stored state",
      ),
      ErrorCode::RegistrationClosed => (StatusCode::FORBIDDEN, "registration closed"),
      ErrorCode::InviteInvalid => (StatusCode::FORBIDDEN, "invalid invite"),
      ErrorCode::RateLimited => (StatusCode::TOO_MANY_REQUESTS, "too many requests"),
      ErrorCode::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "service unavailable"),
      ErrorCode::EnrollmentClosed => (StatusCode::GONE, "enrollment closed"),
      ErrorCode::KeyInUse => (StatusCode::CONFLICT, "key in use"),
      ErrorCode::CheckFailed => (StatusCode::UNPROCESSABLE_ENTITY, "check failed"),
      ErrorCode::LeaseLost => (StatusCode::CONFLICT, "lease lost"),
      ErrorCode::JobClosed => (StatusCode::GONE, "job closed"),
      ErrorCode::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "internal error"),
    };
    match code {
      ErrorCode::Unavailable => {
        crate::observability::report(crate::observability::ErrorType::ApiUnavailable);
      }
      ErrorCode::Internal => {
        crate::observability::report(crate::observability::ErrorType::ApiInternal);
      }
      _ => {}
    }
    body(status, code, message, retry_after_ms)
  }
}
