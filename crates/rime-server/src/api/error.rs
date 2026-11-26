use axum::{
  Json,
  http::StatusCode,
  response::{IntoResponse, Response},
};
use rime_api::{ApiError, ErrorBody, ErrorCode};

pub(super) struct Failure(ErrorCode, Option<u64>);

impl Failure {
  pub(super) fn store(_: anyhow::Error) -> Self {
    tracing::warn!("API storage operation failed");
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
}
