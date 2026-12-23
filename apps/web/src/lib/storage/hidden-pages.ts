/**
 * t534 (M1): what a page still had open in Rime's databases when it was closed or replaced. WebKit can keep a replaced
 * page in its back/forward cache, where an open transaction (a read too) does not end and blocks later writes to the
 * same stores. That page can say nothing any more, and its write marks are gone (`write-marks.ts`; reads and the
 * diagnostics database have none), so it leaves one entry in localStorage at `pagehide`; the next start copies it into
 * the diagnostics ring as `page-hidden`. The ring itself can be what is blocked: an entry stays, and the diagnosis shows
 * it from here, until the ring has it.
 *
 * An entry has the time, `event.persisted`, the random ID of the document, and the open transactions with their mode,
 * store names and age (reads included; no operation or database names). An open transaction is a suspect, not a proof:
 * it may have ended right after. The write is synchronous and small, and its failure never reaches the page.
 */
import { isRecord } from "../api/error.ts";
import { diagnosticFields, type DiagnosticFields } from "./diagnostic-fields.ts";
import { DIAGNOSTICS_DB_NAME } from "./diagnostic-ring.ts";
import type { Diagnostic, WorkerDiagnostics } from "./diagnostics.ts";
import { DB_NAME } from "./schema.ts";
import { pendingField, transactionCensus, type TransactionCensus } from "./transaction-census.ts";

export const HIDDEN_PAGES_KEY = "rime.hidden-pages";
/** The newest entries kept until the ring has them. Each lists at most `PENDING_LIST_LIMIT` transactions. */
export const HIDDEN_PAGES_LIMIT = 32;
const EVENT = "page-hidden" as const;

/** `attempt` is the random ID of the entry, so a repeated copy replaces its row. */
type HiddenPage = Pick<Diagnostic, "attempt" | "at" | "doc" | "persisted" | "pending" | "txs">;

/** The entries, oldest first. Unreadable storage or entries read as none. */
function read(): HiddenPage[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(HIDDEN_PAGES_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value: unknown) => {
      if (!isRecord(value)) return [];
      const { attempt, at, doc, persisted, pending, txs } = value;
      if (typeof attempt !== "string" || typeof at !== "number") return [];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `diagnosticFields` checks every field
      const fields = diagnosticFields({ doc, persisted, pending, txs } as DiagnosticFields);
      return [{ attempt, at, ...fields }];
    });
  } catch {
    return [];
  }
}

function save(pages: readonly HiddenPage[]): void {
  try {
    globalThis.localStorage?.setItem(
      HIDDEN_PAGES_KEY,
      JSON.stringify(pages.slice(-HIDDEN_PAGES_LIMIT)),
    );
  } catch {
    // Diagnostics only.
  }
}

/** The rows the ring does not have yet, as it would hold them. */
export function hiddenPageRows(): Diagnostic[] {
  return read().map((page) => Object.assign(page, { event: EVENT }));
}

/** What the page has open in both of its databases, without the operation names. */
function openTransactions(census: TransactionCensus): Pick<HiddenPage, "pending" | "txs"> {
  const databases = [DB_NAME, DIAGNOSTICS_DB_NAME];
  const pending = census.open(DB_NAME) + census.open(DIAGNOSTICS_DB_NAME);
  const both: TransactionCensus = {
    ...census,
    pending(_name, limit) {
      const transactions = databases
        .flatMap((name) => census.pending(name, limit).transactions)
        .map(({ mode, stores, ageMs }) => ({ mode, stores, ageMs }))
        .toSorted((a, b) => b.ageMs - a.ageMs)
        .slice(0, limit);
      return { transactions, rest: pending - transactions.length };
    },
  };
  return { pending, ...pendingField(both, DB_NAME, pending) };
}

async function copy(diagnostics: WorkerDiagnostics, page: HiddenPage): Promise<void> {
  // Removed only once the ring has the row: a start that cannot write it leaves it to the next one.
  if (await diagnostics.localAcknowledged(EVENT, page))
    save(read().filter(({ attempt }) => attempt !== page.attempt));
}

/** Leave an entry whenever this document is hidden, and copy the entries of earlier pages. Returns the stop function. */
export function startHiddenPages(doc: string, diagnostics: WorkerDiagnostics): () => void {
  const census = transactionCensus();
  for (const page of read()) void copy(diagnostics, page);
  const hidden = (event: Event): void => {
    try {
      const fields = diagnosticFields({
        doc,
        persisted: "persisted" in event && event.persisted === true,
        ...(census !== undefined && openTransactions(census)),
      });
      save([...read(), { attempt: crypto.randomUUID(), at: Date.now(), ...fields }]);
    } catch {
      // Diagnostics only.
    }
  };
  globalThis.addEventListener("pagehide", hidden);
  return () => {
    globalThis.removeEventListener("pagehide", hidden);
  };
}
