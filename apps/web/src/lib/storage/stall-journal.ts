/**
 * B1 diagnostics: the page's journal of IndexedDB transactions still unsettled 3 s after they started. It lives
 * in localStorage (another storage backend), so it can be written and read while IndexedDB does not answer. On
 * the next start of the app the entries of earlier documents are copied once into the diagnostics ring.
 */
import { isRecord } from "../api/error.ts";
import { diagnosticFields, diagnosticUuid } from "./diagnostic-fields.ts";
import type { WorkerDiagnostics } from "./diagnostics.ts";
import { STORES, type StoreName } from "./schema.ts";
import { STALL_OPS, watchStalls, type StallRecord } from "./stall.ts";

export const STALL_JOURNAL_KEY = "rime.storage-stalls";
/** The newest entries kept. */
export const STALL_JOURNAL_LIMIT = 32;

export interface StallJournalEntry extends StallRecord {
  /** Random ID of the page document that ran the transaction. */
  doc: string;
  /** Later transactions of the same document and kind (op, mode, stores) folded into this entry. */
  count?: number;
  /** The start of the last of them. */
  lastStartedAt?: number;
  /** Already copied into the ring. */
  copied?: true;
}

const ops: ReadonlySet<string> = new Set(STALL_OPS);
const storeNames: ReadonlySet<string> = new Set(Object.values(STORES));

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// oxlint-disable-next-line eslint/complexity -- one check per stored field
function entryFrom(value: unknown): StallJournalEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { id, doc, op, stores, mode, startedAt, abortAt, settledAt, result, copied } = value;
  const { count, lastStartedAt } = value;
  if (
    typeof id !== "string" ||
    !diagnosticUuid.test(id) ||
    typeof doc !== "string" ||
    !diagnosticUuid.test(doc) ||
    typeof op !== "string" ||
    !ops.has(op) ||
    !Array.isArray(stores) ||
    !stores.every((name) => typeof name === "string" && storeNames.has(name)) ||
    (mode !== "readonly" && mode !== "readwrite") ||
    !time(startedAt)
  )
    return undefined;
  return {
    id,
    doc,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against STALL_OPS above
    op: op as StallJournalEntry["op"],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against STORES above
    stores: stores as StoreName[],
    mode,
    startedAt,
    ...(time(abortAt) && { abortAt }),
    ...(time(settledAt) && { settledAt }),
    ...((result === "ok" || result === "failed") && { result }),
    ...(time(count) && count > 1 && { count }),
    ...(time(lastStartedAt) && { lastStartedAt }),
    ...(copied === true && { copied }),
  };
}

/** The journal, oldest first. Unreadable storage or entries read as none. */
export function readStallJournal(): StallJournalEntry[] {
  try {
    const raw = globalThis.localStorage?.getItem(STALL_JOURNAL_KEY);
    if (raw === null || raw === undefined) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.flatMap((value) => entryFrom(value) ?? []) : [];
  } catch {
    return [];
  }
}

function save(entries: readonly StallJournalEntry[]): void {
  try {
    globalThis.localStorage?.setItem(
      STALL_JOURNAL_KEY,
      JSON.stringify(entries.slice(-STALL_JOURNAL_LIMIT)),
    );
  } catch {
    // Diagnostics only.
  }
}

function sameKind(a: StallJournalEntry, b: StallJournalEntry): boolean {
  return (
    a.doc === b.doc &&
    a.op === b.op &&
    a.mode === b.mode &&
    a.stores.join("+") === b.stores.join("+") &&
    a.copied !== true
  );
}

/**
 * A new unsettled transaction: the first of its kind in this document gets an entry; later ones only count, so
 * a stall that blocks every write cannot push the first entries out of the journal.
 */
function journalUnsettled(entry: StallJournalEntry): void {
  const entries = readStallJournal();
  const first = entries.find((saved) => sameKind(saved, entry));
  if (first === undefined) entries.push(entry);
  else {
    first.count = (first.count ?? 1) + 1;
    first.lastStartedAt = entry.startedAt;
  }
  save(entries);
}

/** A journaled transaction settled after all (only the first of its kind is kept). */
function journalSettled(entry: StallJournalEntry): void {
  const entries = readStallJournal();
  const saved = entries.find(({ id }) => id === entry.id);
  if (saved === undefined) return;
  const { settledAt, result, abortAt } = entry;
  if (settledAt !== undefined) saved.settledAt = settledAt;
  if (result !== undefined) saved.result = result;
  if (abortAt !== undefined) saved.abortAt = abortAt;
  save(entries);
}

async function importEntry(
  diagnostics: WorkerDiagnostics,
  entry: StallJournalEntry,
): Promise<void> {
  const acknowledged = await diagnostics.localAcknowledged("storage-stalled", {
    attempt: entry.id,
    at: entry.startedAt,
    ...stallRow(entry),
    ...(entry.count !== undefined && { count: entry.count }),
  });
  if (acknowledged) markCopied(entry.id);
}

function markCopied(id: string): void {
  const entries = readStallJournal();
  const entry = entries.find((saved) => saved.id === id);
  if (entry === undefined) return;
  entry.copied = true;
  save(entries);
}

/** One ring row for a journal entry. */
export function stallRow(entry: StallJournalEntry) {
  const { doc, op, stores, mode, startedAt, abortAt, settledAt, result } = entry;
  return diagnosticFields({
    doc,
    op,
    mode: mode === "readwrite" ? "readwrite" : "readonly",
    stores: stores.join("+"),
    ...(abortAt !== undefined && { abortMs: abortAt - startedAt }),
    ...(settledAt !== undefined && { durationMs: settledAt - startedAt }),
    result: result ?? "timeout",
  });
}

/**
 * Journal this document's unsettled transactions, and copy the entries of earlier documents into the ring
 * (once each). `stalled` is told of each unsettled transaction (t511: it records who holds the database). Returns the
 * stop function.
 */
export function startStallJournal(
  doc: string,
  diagnostics: WorkerDiagnostics,
  stalled?: () => void,
): () => void {
  const entries = readStallJournal();
  const earlier = entries.filter((entry) => entry.doc !== doc && entry.copied !== true);
  // The entry's ID is the row's `attempt`: a retried import replaces its row instead of adding one. An entry is
  // marked copied only after the ring acknowledged its row, so a start during a stall retries next time.
  for (const entry of earlier) void importEntry(diagnostics, entry);
  watchStalls({
    unsettled(record) {
      journalUnsettled({ ...record, doc });
      stalled?.();
    },
    settled(record) {
      journalSettled({ ...record, doc });
    },
  });
  return () => {
    watchStalls();
  };
}
