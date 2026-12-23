import type { Diagnostic } from "./diagnostics.ts";

/**
 * t511 (F20): ordinary activity (about 60 rows per approval) must not push out the rows of a failure. The ring is one
 * list in time order with two separate bounds: each class only evicts its own oldest rows. Each bound is in rows and
 * in bytes (the rows are ASCII, so the length of the JSON is the size).
 */
export const DIAGNOSTIC_LIMIT = 512;
export const DIAGNOSTIC_BYTES = 128 * 1024;
export const KEPT_LIMIT = 256;
export const KEPT_BYTES = 64 * 1024;

/** Rows of a failure or a stall, and the changes of the app and its push state: the kept class. */
const KEPT_EVENTS: ReadonlySet<Diagnostic["event"]> = new Set([
  "storage-stalled",
  "storage-lost",
  "storage-aborted",
  "storage-resumed",
  "sw-event-held",
  "sw-event-released",
  "job-lock-busy",
  "job-release-pending",
  "rules-mismatch",
  "click-invalid",
  "push-unrecognized",
  "notice-push-unshown",
  "notice-close-pending",
  "app-state",
  "write-snapshot",
  "write-started",
  "write-queued",
  "write-waited",
]);
const KEPT_ENDINGS = ["-failed", "-timeout", "-rejected"] as const;

export function isKept({
  event,
  result,
  pending = 0,
}: {
  event: Diagnostic["event"];
  result?: Diagnostic["result"] | undefined;
  pending?: number | undefined;
}): boolean {
  return (
    // t534: hiding a page is ordinary; only one that left transactions open may have to explain a stall later.
    (event === "page-hidden" && pending > 0) ||
    result === "failed" ||
    result === "timeout" ||
    KEPT_EVENTS.has(event) ||
    KEPT_ENDINGS.some((ending) => event.endsWith(ending))
  );
}

export function eventsFromStore(value: unknown): Diagnostic[] {
  // Only WorkerDiagnostics writes the events keys.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- local diagnostic row schema
  return Array.isArray(value) ? (value as Diagnostic[]) : [];
}

/** Keep the newest rows of each class within its bounds, in the order they have. */
export function trimRows(rows: readonly Diagnostic[]): Diagnostic[] {
  const kept = { rows: KEPT_LIMIT, bytes: KEPT_BYTES };
  const routine = { rows: DIAGNOSTIC_LIMIT, bytes: DIAGNOSTIC_BYTES };
  const newest: Diagnostic[] = [];
  for (const row of rows.toReversed()) {
    const room = isKept(row) ? kept : routine;
    if (room.rows === 0) continue;
    const size = JSON.stringify(row).length + 1;
    // Full by bytes: nothing older of this class is kept either.
    if (size > room.bytes) room.rows = 0;
    else {
      room.rows -= 1;
      room.bytes -= size;
      newest.push(row);
    }
  }
  return newest.toReversed();
}

/** The rows with `entry` added or folded in. The caller bounds them afterwards (`trimRows`). */
export function addDiagnostic(rows: Diagnostic[], entry: Diagnostic): Diagnostic[] {
  // B1: a journal import keeps the journal entry's ID as `attempt`, so a retried import replaces its row.
  // t450: the SW rewrites its one row of a hold (same `attempt`) while the hold lasts and when it ends.
  if (["storage-stalled", "page-hidden", "sw-event-held"].includes(entry.event)) {
    const index = rows.findIndex(
      ({ event, attempt }) => event === entry.event && attempt === entry.attempt,
    );
    if (index !== -1) return rows.with(index, entry);
  }
  if (entry.event === "lease-renew") {
    const renew = rows.find(
      ({ event, attempt }) => event === entry.event && attempt === entry.attempt,
    );
    if (renew !== undefined) {
      renew.count = (renew.count ?? 1) + 1;
      return rows;
    }
    entry.count = 1;
  }
  return confirmationSample(rows, entry) ?? [...rows, entry];
}

/** Keep an unfinished read visible and leave each failed read as its own diagnostic. */
function confirmationSample(rows: Diagnostic[], entry: Diagnostic): Diagnostic[] | undefined {
  const { event, job, attempt, result, http } = entry;
  const success =
    (event === "confirmation-outcome" &&
      http === "2xx" &&
      result !== undefined &&
      result !== "failed" &&
      result !== "timeout") ||
    (event === "confirmation-mailbox" && result === "ok");
  if (!success || job === undefined) return undefined;

  const previous = rows.findLast((row) => row.event === event && row.job === job);
  const started = `${event}-started`;
  const settled = rows.filter(
    (row) => row.event !== started || row.job !== job || row.attempt !== attempt,
  );
  if (previous !== undefined && previous.result === result && previous.http === http) {
    previous.count = (previous.count ?? 1) + 1;
    previous.lastAt = Math.max(previous.lastAt ?? previous.at, entry.at);
    if (entry.durationMs !== undefined) previous.durationMs = entry.durationMs;
    return settled;
  }
  return [...settled, { ...entry, count: 1, lastAt: entry.at }];
}
