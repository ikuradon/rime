/**
 * t511 (M1): marks vanish with their context, so whoever sees a stall records what the lock manager shows, as kept rows
 * of the diagnostics ring: one `write-snapshot` row with the counts, then one row per mark, all with the same
 * `attempt`. Nothing is recorded when no context runs to see the stall. Outside the sync-rules validation closure.
 */
import type { Connection } from "./connection.ts";
import type { DiagnosticFields } from "./diagnostic-fields.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { loadWriteMarks, sortWriteMarks, type WriteMark } from "./write-mark-records.ts";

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

/**
 * Called with how the write that saw the stall left the queue: started, or given up, after how long, and how much of
 * that the context slept.
 */
export type Waited = (started: boolean, durationMs: number, asleepMs: number) => void;
/** Records a stall. The returned function adds how long the write that saw it had waited, if it was recorded. */
export type Stalled = () => Waited;

/** The rows one context writes: what it sees on a stall, and how long the write that saw it waited. */
function snapshotRows(main: Connection, context: WriteMark["context"], instance: string) {
  const mode = context === "sw" ? "worker" : "page";
  const origin = context === "sw" ? { run: instance } : { doc: instance };
  let diagnostics: WorkerDiagnostics<"page" | "worker"> | undefined;
  let last: { holders: string; at: number } | undefined;

  /** A SW writes its rows at the end of an event, which a stalled one may never reach. A page writes them when idle. */
  const persist = async (): Promise<void> => {
    if (context === "sw") await diagnostics?.persist();
  };

  /** The `attempt` of the rows written, if this stall was recorded. */
  const record = async (): Promise<string | undefined> => {
    const marks = await loadWriteMarks();
    const started = marks.filter((mark) => mark.state === "started");
    const { waiting } = sortWriteMarks(marks, Date.now());
    const holders = started.map((mark) => `${mark.instance}:${mark.since}`).join();
    if (last?.holders === holders && Date.now() - last.at < REPEAT_MS) return undefined;
    last = { holders, at: Date.now() };
    diagnostics ??= new WorkerDiagnostics<"page" | "worker">(main, mode);
    const attempt = crypto.randomUUID();
    const counts = { count: started.length, pending: waiting.length };
    diagnostics.local("write-snapshot", { ...origin, attempt, ...counts });
    for (const mark of started.slice(0, ROWS))
      diagnostics.local("write-started", { ...origin, attempt, ...markFields(mark) });
    for (const mark of waiting.slice(0, ROWS))
      diagnostics.local("write-queued", { ...origin, attempt, ...markFields(mark) });
    await persist();
    return attempt;
  };

  const waitedFor = async (
    recorded: Promise<string | null | undefined>,
    wait: Pick<DiagnosticFields, "result" | "durationMs" | "asleepMs">,
  ): Promise<void> => {
    const attempt = await recorded;
    if (typeof attempt !== "string") return;
    diagnostics?.local("write-waited", { ...origin, attempt, ...wait });
    await persist();
  };

  return { record, waitedFor };
}

/** The function to call on a stall. It makes no caller wait and swallows its own failures. */
export function writeSnapshot(
  main: Connection,
  context: WriteMark["context"],
  instance: string,
): Stalled {
  const { record, waitedFor } = snapshotRows(main, context, instance);
  let busy = false;
  return () => {
    if (busy) return () => {};
    busy = true;
    const recorded = record()
      .catch(() => null)
      .finally(() => {
        busy = false;
      });
    return (started, durationMs, asleepMs) => {
      const result = started ? "ok" : "failed";
      const wait = { result, durationMs, ...(asleepMs > 0 && { asleepMs }) } as const;
      void waitedFor(recorded, wait).catch(() => {});
    };
  };
}
