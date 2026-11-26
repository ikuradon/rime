//! Error bodies.

use serde::{Deserialize, Serialize};

/// Body of every non-2xx response.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApiError {
  /// What went wrong.
  pub error: ErrorBody,
}

/// What went wrong. `message` is for logs and developers, never parsed;
/// clients branch on `code` only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorBody {
  /// Machine-readable reason.
  pub code: ErrorCode,
  /// Human-readable detail. Never contains secrets or echoes the request.
  pub message: String,
  /// When to retry, for `rate_limited` and `unavailable`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub retry_after_ms: Option<u64>,
}

/// Machine-readable error reasons. The HTTP status for each is in
/// `docs/architecture.md`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
  /// Malformed request (JSON, encoding, a field out of range).
  BadRequest,
  /// Missing or invalid request signature, unknown device key, clock skew,
  /// replayed request nonce.
  Unauthorized,
  /// Authenticated, but this device may not do this (another account, a
  /// pending device outside its enrollment, a revoked device).
  Forbidden,
  /// No such account, enrollment, job or device.
  NotFound,
  /// The request conflicts with the current state (e.g. an enrollment step
  /// out of order). Do not retry the same request.
  Conflict,
  /// `REGISTRATION=closed`, or `invite` without a valid code.
  RegistrationClosed,
  /// The invite code is unknown, used up or expired.
  InviteInvalid,
  /// The enrollment was cancelled, expired, or its source pair revoked.
  EnrollmentClosed,
  /// The imported key A is already active in another account (A is unique
  /// on the server). The importer may ask for a takeover.
  KeyInUse,
  /// A `rime-core` check failed (proof, storage check, reshare check). The
  /// enrollment stays as it was; ask for a new challenge.
  CheckFailed,
  /// The job's lease has expired or was taken by another device (stale
  /// fence). Drop the job; do not send its result.
  LeaseLost,
  /// The job is already answered, expired or cancelled.
  JobClosed,
  /// Too many requests; wait `retry_after_ms`.
  RateLimited,
  /// The server or its store is temporarily unavailable; retry the same
  /// request after `retry_after_ms`.
  Unavailable,
  /// Anything else.
  Internal,
}
