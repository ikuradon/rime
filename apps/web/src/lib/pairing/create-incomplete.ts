/**
 * The create ended with an exception after the clock sync a 401 started: either that sync timed
 * out, or a check before the re-sent PUT threw once it had answered. This device cannot tell
 * which, so the screen names neither. The PUT before the sync was answered, so this create itself
 * is not unconfirmed.
 */
export class CreateIncomplete extends Error {
  constructor(cause: unknown) {
    super("create incomplete", { cause });
    this.name = "CreateIncomplete";
  }
}
