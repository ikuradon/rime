/**
 * Page rows that time how an approval is found and offered (docs/r1d2-plan.md 4, R1d-2 diagnostics).
 *
 * - One random ID per document (`doc`) tells documents apart in the shared ring. A page restored from the
 *   BFCache is the same document.
 * - `approval-page-visibility`: the document's first state, each visible/hidden change and `pageshow(persisted)`.
 * - `approval-surface-shown` / `approval-surface-hidden`: an operable banner (`banner`) or sheet band (`sheet`)
 *   was painted in the foreground with a new count or first job/fence, or went away.
 * - `approval-worker-run`: the controller's SW run ID (`lib/worker/worker-run.ts`).
 *
 * Rows are written only on a change, never for a repeated read or render. The time is taken when the change is
 * handled; nothing waits for the write. No URL, query, title or key is copied into a row.
 */
import type { DiagnosticFields, WorkerDiagnostics } from "../worker/diagnostics.ts";
import { WORKER_RUN_QUERY, workerRunFromReply } from "../worker/worker-run.ts";

export const pageDocument = crypto.randomUUID();

type Surface = NonNullable<DiagnosticFields["surface"]>;
/** What the surface shows: the ready count and the first job and fence. */
export interface SurfaceHead {
  count: number;
  job?: string | undefined;
  fence?: number | undefined;
}

let sink: WorkerDiagnostics | undefined;
const desired = new Map<Surface, SurfaceHead>();
const shown = new Map<Surface, string>();
const painting = new Map<Surface, number>();

/** The diagnostics the root layout started, for parts (the sheet band) that have none of their own. */
export function approvalPageDiagnostics(): WorkerDiagnostics | undefined {
  return sink;
}

const state = (): "visible" | "hidden" =>
  document.visibilityState === "visible" ? "visible" : "hidden";

/**
 * Start the document's rows (once per document; a second start returns a no-op stop). The root layout starts
 * it for API 2; the sheet harness starts it for its own watcher.
 */
export function startApprovalPageDiagnostics(diagnostics: WorkerDiagnostics): () => void {
  if (sink !== undefined) return () => {};
  sink = diagnostics;
  diagnostics.local("approval-page-visibility", {
    doc: pageDocument,
    trigger: "load",
    state: state(),
    // How long after the document started this page code ran.
    durationMs: Math.max(0, Math.round(performance.now())),
  });
  const changed = (): void => {
    const now = state();
    sink?.local("approval-page-visibility", {
      doc: pageDocument,
      trigger: "visibilitychange",
      state: now,
    });
    if (now === "hidden") shown.clear();
    else for (const surface of desired.keys()) paint(surface);
  };
  const restored = (event: PageTransitionEvent): void => {
    if (!event.persisted) return;
    sink?.local("approval-page-visibility", {
      doc: pageDocument,
      trigger: "pageshow",
      state: state(),
    });
    shown.clear();
    for (const surface of desired.keys()) paint(surface);
  };
  document.addEventListener("visibilitychange", changed);
  globalThis.addEventListener("pageshow", restored);
  return () => {
    document.removeEventListener("visibilitychange", changed);
    globalThis.removeEventListener("pageshow", restored);
    for (const frame of painting.values()) cancelAnimationFrame(frame);
    // The surfaces go away with the rows' owner: end what is still shown.
    for (const surface of shown.keys())
      diagnostics.local("approval-surface-hidden", { doc: pageDocument, surface });
    painting.clear();
    desired.clear();
    shown.clear();
    if (sink === diagnostics) sink = undefined;
  };
}

function headKey({ count, job, fence }: SurfaceHead): string {
  return `${count}:${job ?? ""}:${fence ?? ""}`;
}

function paint(surface: Surface): void {
  if (painting.has(surface)) return;
  // The frame after the DOM update is the first one the surface can be seen in. Hidden documents wait.
  painting.set(
    surface,
    requestAnimationFrame(() => {
      painting.delete(surface);
      const head = desired.get(surface);
      if (sink === undefined || head === undefined || state() !== "visible") return;
      const key = headKey(head);
      if (shown.get(surface) === key) return;
      shown.set(surface, key);
      sink.local("approval-surface-shown", {
        doc: pageDocument,
        surface,
        count: head.count,
        ...(head.job !== undefined && { job: head.job }),
        ...(head.fence !== undefined && { fence: head.fence }),
      });
    }),
  );
}

/**
 * Tell the diagnostics what an approval surface can be used for now: a head while it is drawn and operable
 * (not covered by a sheet or a confirm window), or `undefined`. Call it after the DOM update, e.g. from `$effect`.
 */
export function reportApprovalSurface(surface: Surface, head?: SurfaceHead): void {
  if (head === undefined || head.count === 0) {
    desired.delete(surface);
    const frame = painting.get(surface);
    if (frame !== undefined) cancelAnimationFrame(frame);
    painting.delete(surface);
    if (shown.delete(surface))
      sink?.local("approval-surface-hidden", { doc: pageDocument, surface });
    return;
  }
  desired.set(surface, head);
  paint(surface);
}

export interface WorkerRunDetails {
  trigger: NonNullable<DiagnosticFields["trigger"]>;
  /** Set when the query rides on the first wake after a new job and fence were found. */
  job?: string;
  fence?: number;
}

/**
 * Ask the page's current controller for its run ID over a MessageChannel and record the answer. Only call it
 * where the page already wakes the worker, so the query never starts the worker by itself. A missing answer,
 * a replaced controller or a missing controller is recorded and changes nothing else.
 */
export function queryWorkerRun(
  diagnostics: Pick<WorkerDiagnostics, "local">,
  details: WorkerRunDetails,
  timeoutMs = 5000,
): void {
  const container = navigator.serviceWorker;
  const worker = container?.controller ?? null;
  const fields = { ...details, doc: pageDocument };
  if (worker === null || worker.scriptURL !== `${location.origin}/service-worker.js`) {
    diagnostics.local("approval-worker-run", { ...fields, result: "uncontrolled" });
    return;
  }
  const nonce = crypto.randomUUID();
  const started = performance.now();
  const { port1, port2 } = new MessageChannel();
  let settled = false;
  const finish = (result: { result: "ok" | "replaced" | "timeout" | "failed"; run?: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    port1.close();
    diagnostics.local("approval-worker-run", {
      ...fields,
      ...result,
      durationMs: Math.round(performance.now() - started),
    });
  };
  const timer = setTimeout(() => {
    finish({ result: "timeout" });
  }, timeoutMs);
  port1.addEventListener("message", (event: MessageEvent<unknown>) => {
    const run = workerRunFromReply(event.data, nonce);
    if (run === undefined) return;
    finish({ run, result: container?.controller === worker ? "ok" : "replaced" });
  });
  port1.start();
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's own controller
    worker.postMessage({ type: WORKER_RUN_QUERY, nonce }, [port2]);
  } catch {
    finish({ result: "failed" });
  }
}
