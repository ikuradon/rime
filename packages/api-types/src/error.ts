// Errors (see `crates/rime-api/src/error.rs`).
/** Machine-readable error reasons (HTTP statuses in `docs/architecture.md`). */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "registration_closed"
  | "invite_invalid"
  | "enrollment_closed"
  | "key_in_use"
  | "check_failed"
  | "lease_lost"
  | "job_closed"
  | "rate_limited"
  | "unavailable"
  | "internal";

/** What went wrong. Branch on `code` only; `message` is for developers. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  /** For `rate_limited` and `unavailable`. */
  retry_after_ms?: number;
}

/** Body of every non-2xx response. */
export interface ApiError {
  error: ErrorBody;
}
