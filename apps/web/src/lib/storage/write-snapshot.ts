/**
 * t511 (M1): marks vanish with their context, so whoever sees a stall records what the lock manager shows, as kept rows
 * of the diagnostics ring: one `write-snapshot` row with the counts, then one row per mark, all with the same
 * `attempt`. Nothing is recorded when no context runs to see the stall. Outside the sync-rules validation closure.
 */
import type { Connection } from "./connection.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { loadWriteMarks, type WriteMark } from "./write-mark-records.ts";

/** The same holders are recorded again only after this long. */
const REPEAT_MS = 60_000;
/** Mark rows of each state in one snapshot. */
const ROWS = 8;

function markFields(mark: WriteMark) {
  const { context, instance, clientId, label, stores, since, build } = mark;
  return {
    holder: context,
    holderId: instance,
    stores,
    since,
    ...(clientId !== undefined && { clientId }),
    ...(label !== undefined && { label }),
    ...(build !== undefined && { build }),
  };
}

/** The function to call on a stall. It makes no caller wait and swallows its own failures. */
export function writeSnapshot(
  main: Connection,
  context: WriteMark["context"],
  instance: string,
): () => void {
  const mode = context === "sw" ? "worker" : "page";
  const origin = context === "sw" ? { run: instance } : { doc: instance };
  let diagnostics: WorkerDiagnostics<"page" | "worker"> | undefined;
  let last: { holders: string; at: number } | undefined;
  let busy = false;

  const record = async (): Promise<void> => {
    const marks = await loadWriteMarks();
    const started = marks.filter((mark) => mark.state === "started");
    const waiting = marks.filter((mark) => mark.state === "waiting");
    const holders = started.map((mark) => `${mark.instance}:${mark.since}`).join();
    if (last?.holders === holders && Date.now() - last.at < REPEAT_MS) return;
    last = { holders, at: Date.now() };
    diagnostics ??= new WorkerDiagnostics<"page" | "worker">(main, mode);
    const attempt = crypto.randomUUID();
    const counts = { count: started.length, pending: waiting.length };
    diagnostics.local("write-snapshot", { ...origin, attempt, ...counts });
    for (const mark of started.slice(0, ROWS))
      diagnostics.local("write-started", { ...origin, attempt, ...markFields(mark) });
    for (const mark of waiting.slice(0, ROWS))
      diagnostics.local("write-queued", { ...origin, attempt, ...markFields(mark) });
    // A SW writes its rows at the end of an event, which a stalled one may never reach. A page writes them when idle.
    if (context === "sw") await diagnostics.persist();
  };

  return () => {
    if (busy) return;
    busy = true;
    void record()
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  };
}
