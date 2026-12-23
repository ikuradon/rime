// oxlint-disable eslint/max-lines -- one allowlist of event names per writer (SW, page, probe build) and the ring
import { PUSH_PROBE_VARIANTS, type PushProbeVariant } from "@rime/api-types";
import { connectionState } from "./connection-state.ts";
import type { Connection } from "./connection.ts";
import {
  readDiagnosticFailureDetails,
  readDiagnosticFailures,
  type DiagnosticFailureDetails,
} from "./diagnostic-failures.ts";
import {
  diagnosticsDatabase,
  readRing,
  ringQueue,
  type QueuedResult,
  type RingQueue,
} from "./diagnostic-ring.ts";
import { settleOnStall, type StallOp } from "./stall.ts";
import { diagnosticFields, diagnosticUuid, type DiagnosticFields } from "./diagnostic-fields.ts";
import { isF2ProbeVariant, type F2ProbeVariant } from "./notification-probe.ts";

declare const RIME_NOTIFICATION_PROBE: boolean;
const events = [
  "push",
  "resume",
  "replayed",
  "claim",
  "claim-failed",
  "session-current-rejected",
  "ask",
  "pending",
  "decide",
  "lease-renew",
  "decided",
  "expired",
  "released",
  "held",
  "notification-failed",
  "mailbox-failed",
  "click",
  "click-invalid",
  "click-open",
  "click-focus",
  "click-focus-failed",
  "click-navigate",
  "click-navigate-failed",
  "click-message",
  "click-done",
  "click-failed",
] as const;
export type WorkerEvent = (typeof events)[number];
const confirmationEvents = [
  "approval-anchor-accepted",
  "approval-anchor-rejected",
  "approval-landed",
  "confirmation-route-requested",
  "confirmation-route-committed",
  "confirmation-route-failed",
  "confirmation-outcome-started",
  "confirmation-outcome",
  "confirmation-mailbox-started",
  "confirmation-mailbox",
  "confirmation-ledger-started",
  "confirmation-ledger",
  "confirmation-refresh-suppressed",
  "confirmation-stage",
] as const;
/** Page rows that time the discovery of an approval and its surface (R1d-2). Written only on a change. */
const watchEvents = [
  "approval-watch-started",
  "approval-page-visibility",
  "approval-found",
  "approval-surface-shown",
  "approval-surface-hidden",
  "approval-worker-run",
] as const;
const localEvents = [
  ...confirmationEvents,
  ...watchEvents,
  "push-windows",
  "click-windows",
  "notification-issued",
  "notification-tapped",
  "push-received",
  "push-unrecognized",
  "notice-lookup-ok",
  "notice-lookup-timeout",
  "notice-lookup-failed",
  "notice-storage-timeout",
  "notice-storage-failed",
  "notice-close-pending",
  "notice-cleanup-close",
  "notice-display-timeout",
  "notice-push-unshown",
  "notice-general",
  "notice-temporary",
  "notice-approval",
  "notice-automatic",
  "ask-stored",
  "pending-cleared",
  "choice-accepted",
  "job-fence-rejected",
  "job-failed",
  "rules-mismatch",
  "click-dismiss-failed",
  "click-clients",
  "click-clients-failed",
  "click-focus-ok",
  "click-navigate-ok",
  "click-message-ok",
  "click-message-failed",
  "click-open-ok",
  "click-open-empty",
  "click-open-failed",
  "click-resume-failed",
  "approval-message-clients",
  "approval-message-ok",
  "approval-message-failed",
  "approval-message-received",
  "approval-message-ignored",
  "approval-broadcast-ok",
  "approval-broadcast-failed",
  "approval-broadcast-received",
  "approval-broadcast-ignored",
  "click-page-received",
  "click-page-ignored",
  "outbound-reconcile-failed",
  // B1: a page transaction still unsettled after 3 s (copied from the localStorage journal), and the end of a
  // push in the SW with its count of open transactions.
  "storage-stalled",
  "push-done",
  "storage-lost",
  // t544: the browser ended a transaction of the main database, and how the step went on (`abort-rows.ts`).
  "storage-aborted",
  "storage-resumed",
  // t534: what a hidden or replaced page had open in its databases (copied from localStorage).
  "page-hidden",
  // t511: the page's build, notification permission or push subscription changed.
  "app-state",
  // t511: the write marks as a context saw them on a stall (`write-snapshot.ts`).
  "write-snapshot",
  "write-started",
  "write-queued",
  "write-waited",
  // B1 (t442 options 2, 5, 6 and the section 8 device check): each SW event's start and end (with its settled and
  // still-open transactions), a job whose lock another SW global holds, a job whose fence release did not settle in
  // time, and the page's probe of the main database on the confirmation page.
  "sw-event-start",
  "sw-event-end",
  "sw-event-released",
  "sw-event-held",
  "job-lock-busy",
  "job-release-pending",
  "main-db-probe",
] as const;
const probeEvents = [
  "probe-reserved",
  "probe-received",
  "probe-declarative-native",
  "probe-declarative-json",
  "probe-declarative-fallback",
  "probe-showing",
  "probe-shown",
  "probe-show-failed",
  "probe-close",
  "probe-close-missing",
  "probe-close-failed",
  "probe-count-shown",
  "probe-count-closed",
  "probe-count-end",
  "probe-landed",
] as const;
export type DiagnosticProbeVariant = PushProbeVariant | "v6a" | F2ProbeVariant;
type ProbeEvent = (typeof probeEvents)[number];
export type LocalEvent = (typeof localEvents)[number] | ProbeEvent;
const pageEvents = [
  ...confirmationEvents,
  ...watchEvents,
  "approval-message-received",
  "approval-message-ignored",
  "approval-broadcast-received",
  "approval-broadcast-ignored",
  "click-page-received",
  "click-page-ignored",
  "outbound-reconcile-failed",
  "rules-mismatch",
  "storage-stalled",
  "storage-lost",
  "storage-aborted",
  "storage-resumed",
  "page-hidden",
  "main-db-probe",
  "app-state",
  "write-snapshot",
  "write-started",
  "write-queued",
  "write-waited",
] as const satisfies readonly LocalEvent[];
/** Written by the diagnostics page, and only in the probe build. The SW alone writes the other probe events. */
const pageProbeEvents = [
  "probe-reserved",
  "probe-showing",
  "probe-shown",
  "probe-show-failed",
  "probe-close",
  "probe-close-missing",
  "probe-close-failed",
  "probe-count-shown",
  "probe-count-closed",
  "probe-count-end",
  "probe-landed",
] as const satisfies readonly ProbeEvent[];
type PageEvent = (typeof pageEvents)[number] | (typeof pageProbeEvents)[number];
/** The events a diagnostics instance of this mode may write. */
export type DiagnosticEventFor<Mode extends "page" | "worker"> = Mode extends "worker"
  ? Diagnostic["event"]
  : PageEvent;
export type Diagnostic = DiagnosticFields & {
  at: number;
  lastAt?: number;
  event: WorkerEvent | LocalEvent;
  attempt: string;
  instance?: string;
  job?: string;
  count?: number;
  probeVariant?: DiagnosticProbeVariant;
  probeLanding?: "load" | "hashchange";
};
export { DIAGNOSTIC_LIMIT, isKept, KEPT_LIMIT } from "./diagnostic-rows.ts";

const knownEvents: ReadonlySet<Diagnostic["event"]> = new Set([...events, ...localEvents]);
const allowedPageEvents: ReadonlySet<Diagnostic["event"]> = new Set(pageEvents);
function workerRealm(): boolean {
  const realm: unknown = globalThis;
  if (typeof realm !== "object" || realm === null || "document" in realm) return false;
  return (
    "ServiceWorkerGlobalScope" in realm &&
    typeof realm.ServiceWorkerGlobalScope === "function" &&
    realm instanceof realm.ServiceWorkerGlobalScope
  );
}

type LocalDetails = DiagnosticFields & {
  attempt?: string;
  instance?: string;
  job?: string;
  count?: number;
  at?: number;
  probeVariant?: DiagnosticProbeVariant;
  probeLanding?: "load" | "hashchange";
};

/**
 * The diagnostics ring (B1: in its own database, `diagnostic-ring.ts`). `db` is the main connection; the ring is read
 * and written through the diagnostics database next to it, never through `db`.
 */
export class WorkerDiagnostics<Mode extends "page" | "worker" = "page"> {
  private readonly ring: Connection;
  private readonly queue: RingQueue;
  private keeps: ((row: Diagnostic) => boolean) | undefined;
  constructor(
    db: Connection,
    private readonly mode?: Mode,
  ) {
    connectionState(db);
    this.ring = diagnosticsDatabase(db);
    this.queue = ringQueue(this.ring, mode === "worker" ? "worker" : "page", (work) =>
      this.bounded("diagnostics-write", work),
    );
  }

  /** SW: only the rows `keeps` accepts are buffered (the event scope leaves repeats out during a hold). */
  keepWhen(keeps: (row: Diagnostic) => boolean): void {
    this.keeps = keeps;
  }

  /** `run` is the random ID of the SW global that writes the row (R1d-2). */
  record(event: Mode extends "worker" ? WorkerEvent : never, attempt: string, run?: string): void {
    if (!events.includes(event) || typeof attempt !== "string" || !diagnosticUuid.test(attempt))
      return;
    void this.enqueue({
      at: Date.now(),
      event,
      attempt,
      ...(run !== undefined && diagnosticFields({ run })),
    });
  }

  /** Local only. Never copy arbitrary data, URLs or exception text into the ring. */
  local(event: DiagnosticEventFor<Mode>, details: LocalDetails = {}): void {
    const entry = this.entryFor(event, details);
    if (entry !== undefined) void this.enqueue(entry);
  }

  /**
   * Like `local`, and resolves `true` once the ring acknowledged the row (B1: the journal import marks an entry
   * copied only then). `false` when the row was refused, failed or timed out.
   */
  async localAcknowledged(
    event: DiagnosticEventFor<Mode>,
    details: LocalDetails = {},
  ): Promise<boolean> {
    const entry = this.entryFor(event, details);
    return entry !== undefined && (await this.enqueue(entry)) === "ok";
  }

  private entryFor(event: DiagnosticEventFor<Mode>, details: LocalDetails): Diagnostic | undefined {
    const { attempt = crypto.randomUUID(), at = Date.now(), instance, job, count } = details;
    const probeEvent = RIME_NOTIFICATION_PROBE && probeEvents.some((allowed) => allowed === event);
    if (
      (!knownEvents.has(event) && !probeEvent) ||
      !Number.isSafeInteger(at) ||
      at < 0 ||
      typeof attempt !== "string" ||
      !diagnosticUuid.test(attempt)
    )
      return undefined;
    return {
      ...diagnosticFields(details),
      at,
      event,
      attempt,
      ...(typeof instance === "string" && diagnosticUuid.test(instance) && { instance }),
      ...(typeof job === "string" && /^[0-9a-f]{64}$/u.test(job) && { job }),
      ...(count !== undefined && Number.isSafeInteger(count) && { count }),
      ...(RIME_NOTIFICATION_PROBE &&
        details.probeVariant !== undefined &&
        (details.probeVariant === "v6a" ||
          isF2ProbeVariant(details.probeVariant) ||
          PUSH_PROBE_VARIANTS.includes(details.probeVariant)) && {
          probeVariant: details.probeVariant,
        }),
      ...(RIME_NOTIFICATION_PROBE &&
        event === "probe-landed" &&
        details.probeVariant === "v6a" &&
        (details.probeLanding === "load" || details.probeLanding === "hashchange") && {
          probeLanding: details.probeLanding,
        }),
    };
  }

  private enqueue(entry: Diagnostic): Promise<QueuedResult | "refused"> {
    // Inline like `probeEvents` so the default build drops both lists.
    const pageProbe =
      RIME_NOTIFICATION_PROBE && pageProbeEvents.some((allowed) => allowed === entry.event);
    const workerAllowed = this.mode === "worker" && workerRealm();
    if (!workerAllowed && !allowedPageEvents.has(entry.event) && !pageProbe)
      return Promise.resolve("refused");
    if (this.keeps?.(entry) === false) return Promise.resolve("refused");
    return this.queue.add(entry);
  }

  /**
   * Page: write the buffered rows now (unless the document is hidden or being hidden) and wait for them.
   * SW: wait only for the ring writes already started. A SW writes its rows at the end of each event
   * (`persist`, called by the event scope), never in between.
   */
  async flush(): Promise<void> {
    await (this.mode === "worker" ? this.queue.settled() : this.queue.persist());
  }

  /** Write the buffered rows now, in one transaction, and wait for it (the SW's event scope calls it last). */
  async persist(): Promise<void> {
    await this.queue.persist();
  }

  /** The ring. A page writes its own buffered rows first (it reads what it wrote). */
  async read(): Promise<Diagnostic[]> {
    if (this.mode !== "worker") await this.queue.persist();
    return this.bounded("diagnostics-read", (signal) => readRing(this.ring, signal));
  }

  readFailures(): Promise<number> {
    return readDiagnosticFailures(this.ring);
  }

  /** The failed ring writes with their first and last time and the last event and error (B1). */
  readFailureDetails(): Promise<DiagnosticFailureDetails> {
    return readDiagnosticFailureDetails(this.ring, (work) =>
      this.bounded("diagnostics-read", work),
    );
  }

  /** Rows buffered or being written. */
  pendingWrites(): number {
    return this.queue.pending();
  }

  /**
   * B1: the page's diagnostics settle on their 2 s timeout even when IndexedDB never answers
   * (`settleOnStall`). The SW's keep the plain timeout and settle only on their transaction, as before.
   */
  private bounded<T>(op: StallOp, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.mode === "worker" ? work(AbortSignal.timeout(2000)) : settleOnStall(op, work);
  }
}
