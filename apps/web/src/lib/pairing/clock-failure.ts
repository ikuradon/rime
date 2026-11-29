import { ApiFailure } from "../api/index.ts";

/**
 * The clock sync that a 401 starts (`GET /v1/server`) failed. Its answer is about the server's
 * clock endpoint, not the mailbox, so the screen must not read it as the mailbox's state. The code,
 * status and delay are the original's, so every retry or stop decision stays the same. An exception
 * without an answer (a time limit) is carried as an unreadable answer, which ends the attempt as
 * the exception did.
 */
export class ClockFailure extends ApiFailure {
  constructor(cause: unknown) {
    if (cause instanceof ApiFailure) super(cause.code, cause.status, cause.retry_after_ms);
    else super("invalid_response");
    this.cause = cause;
  }
}
