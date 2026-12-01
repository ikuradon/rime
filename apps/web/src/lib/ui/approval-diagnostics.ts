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
import { workerRunFromReply } from "../worker/worker-run.ts";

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

/** A run ID question that rides on a tick the page sends anyway (`wakeApproval`). */
export interface WorkerRunQuestion {
  /** The nonce and the answer port to put on the tick, or undefined when the question cannot be made. */
  attach(worker: ServiceWorker): { nonce: string; port: MessagePort } | undefined;
  /** The tick carrying the question could not be sent. */
  failed(): void;
  /** No tick was sent (no expected worker), so no question was asked. */
  unsent(): void;
}

/** Who answered, judged when the answer arrives: the asked worker is still the controller, or not. */
function answeredBy(worker: ServiceWorker): "ok" | "uncontrolled" | "replaced" {
  const controller = navigator.serviceWorker?.controller ?? null;
  if (controller === worker) return "ok";
  return controller === null ? "uncontrolled" : "replaced";
}

/**
 * Prepare one question for the controller's run ID, answered over a MessageChannel and recorded once. It is only
 * asked on a tick the page sends anyway, so it never starts the worker by itself. Nothing here throws: a failure
 * of the channel or the port is recorded, and the tick and the rest of the watcher's read go on without it.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- one question's channel, timer and single record share a lifetime
export function workerRunQuestion(
  diagnostics: Pick<WorkerDiagnostics, "local">,
  details: WorkerRunDetails,
  timeoutMs = 5000,
): WorkerRunQuestion {
  const fields = { ...details, doc: pageDocument };
  const started = performance.now();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let port: MessagePort | undefined;
  const finish = (result: {
    result: "ok" | "replaced" | "timeout" | "failed" | "uncontrolled";
    run?: string;
  }): void => {
    if (settled) return;
    settled = true;
    try {
      clearTimeout(timer);
      port?.close();
      diagnostics.local("approval-worker-run", {
        ...fields,
        ...result,
        durationMs: Math.round(performance.now() - started),
      });
    } catch {
      // Diagnostics never stop the watcher.
    }
  };
  return {
    attach(worker) {
      let attached: { nonce: string; port: MessagePort } | undefined;
      try {
        const nonce = crypto.randomUUID();
        const channel = new MessageChannel();
        port = channel.port1;
        port.addEventListener("message", (event: MessageEvent<unknown>) => {
          const run = workerRunFromReply(event.data, nonce);
          if (run !== undefined) finish({ run, result: answeredBy(worker) });
        });
        port.start();
        timer = setTimeout(() => {
          finish({ result: "timeout" });
        }, timeoutMs);
        attached = { nonce, port: channel.port2 };
      } catch {
        finish({ result: "failed" });
      }
      return attached;
    },
    failed() {
      finish({ result: "failed" });
    },
    unsent() {
      finish({ result: "uncontrolled" });
    },
  };
}
