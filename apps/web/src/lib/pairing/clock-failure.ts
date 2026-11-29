import { ApiFailure } from "../api/index.ts";

/**
 * The clock sync that a 401 starts (`GET /v1/server`) failed in its own HTTP exchange: an answer,
 * a lost connection or an unreadable response. Its answer is about the server's clock endpoint,
 * not the mailbox, so the screen must not read it as the mailbox's state. The code, status and
 * delay are the original's, so every retry or stop decision stays the same.
 */
export class ClockFailure extends ApiFailure {
  constructor(cause: ApiFailure) {
    super(cause.code, cause.status, cause.retry_after_ms);
  }
}
