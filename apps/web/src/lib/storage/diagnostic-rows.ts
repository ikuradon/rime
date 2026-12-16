import type { Diagnostic } from "./diagnostics.ts";

export const DIAGNOSTIC_LIMIT = 128;

export function eventsFromStore(value: unknown): Diagnostic[] {
  // Only WorkerDiagnostics writes the events key.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- local diagnostic row schema
  return Array.isArray(value) ? (value as Diagnostic[]) : [];
}

export function addDiagnostic(rows: Diagnostic[], entry: Diagnostic): Diagnostic[] {
  // B1: a journal import keeps the journal entry's ID as `attempt`, so a retried import replaces its row.
  // t450: the SW rewrites its one row of a hold (same `attempt`) while the hold lasts and when it ends.
  if (entry.event === "storage-stalled" || entry.event === "sw-event-held") {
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
  return confirmationSample(rows, entry) ?? [...rows.slice(1 - DIAGNOSTIC_LIMIT), entry];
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
  return [...settled.slice(1 - DIAGNOSTIC_LIMIT), { ...entry, count: 1, lastAt: entry.at }];
}
