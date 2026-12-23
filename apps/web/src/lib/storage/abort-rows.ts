/**
 * t544: rows for the writes and reads of the main database that the browser ended by itself (`runTransaction`), so that
 * a device check can count them: `storage-aborted` for each one, and `storage-resumed` for each step it hit, or that was
 * stopped with it: `ok` once the step has gone on on a new connection, `failed` when its repeats were used up. Code
 * names, store names, counts and times only. Outside the sync-rules validation closure.
 */
import type { WorkerDiagnostics } from "./diagnostics.ts";
import type { DiagnosticFields } from "./diagnostic-fields.ts";
import { DIAGNOSTICS_DB_NAME } from "./diagnostic-ring.ts";
import { watchBrowserAborts } from "./transaction.ts";

/** `place` names the context like its other rows: the page and its document, or the SW and its run. */
export function startAbortRows(
  diagnostics: Pick<WorkerDiagnostics, "local">,
  place: Pick<DiagnosticFields, "holder" | "doc" | "run">,
): () => void {
  watchBrowserAborts(({ event, database, label, mode, stores, durationMs, tries }) => {
    // The rows are written there themselves. Without a name no open has succeeded, and it may be that database.
    if (database === DIAGNOSTICS_DB_NAME || database === "") return;
    diagnostics.local(event === "aborted" ? "storage-aborted" : "storage-resumed", {
      ...place,
      ...(label !== undefined && { label }),
      ...(event !== "aborted" && { result: event === "resumed" ? "ok" : "failed" }),
      mode: mode === "readwrite" ? "readwrite" : "readonly",
      stores: stores.join("+"),
      durationMs: Math.max(0, durationMs),
      count: tries,
    });
  });
  return () => {
    watchBrowserAborts();
  };
}
