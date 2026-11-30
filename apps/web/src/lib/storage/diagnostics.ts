// oxlint-disable eslint/max-lines -- validation and persistence share one fixed diagnostic schema
import { PUSH_PROBE_VARIANTS, type PushProbeVariant } from "@rime/api-types";
import { onSuccess, transact, write } from "./db.ts";
import { connectionState } from "./connection-state.ts";
import type { Connection } from "./connection.ts";
import { STORES } from "./schema.ts";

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
const localEvents = [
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
  "notice-push-pending",
  "notice-shown-late",
  "notice-r2d-late",
  "notice-overlap",
  "notice-legacy-overlap",
  "notice-overwritten",
  "notice-general",
  "notice-temporary",
  "notice-approval",
  "notice-automatic",
  "ask-stored",
  "pending-cleared",
  "choice-accepted",
  "job-fence-rejected",
  "job-failed",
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
  "probe-landed",
] as const;
export type DiagnosticProbeVariant = PushProbeVariant | "v6a";
type ProbeEvent = (typeof probeEvents)[number];
export type LocalEvent = (typeof localEvents)[number] | ProbeEvent;
const pageEvents = [
  "approval-message-received",
  "approval-message-ignored",
  "approval-broadcast-received",
  "approval-broadcast-ignored",
  "click-page-received",
  "click-page-ignored",
  "outbound-reconcile-failed",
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
  "probe-landed",
] as const satisfies readonly ProbeEvent[];
type PageEvent = (typeof pageEvents)[number] | (typeof pageProbeEvents)[number];
/** The events a diagnostics instance of this mode may write. */
export type DiagnosticEventFor<Mode extends "page" | "worker"> = Mode extends "worker"
  ? Diagnostic["event"]
  : PageEvent;
export type Diagnostic = {
  at: number;
  event: WorkerEvent | LocalEvent;
  attempt: string;
  job?: string;
  count?: number;
  instance?: string;
  request?: string;
  reason?: string;
  overlapStart?: number;
  probeVariant?: DiagnosticProbeVariant;
  probeLanding?: "load" | "hashchange";
};
export const DIAGNOSTIC_LIMIT = 128;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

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

export class WorkerDiagnostics<Mode extends "page" | "worker" = "page"> {
  private readonly writes = new Set<Promise<void>>();

  constructor(
    private readonly db: Connection,
    private readonly mode?: Mode,
  ) {
    connectionState(db);
  }

  record(event: Mode extends "worker" ? WorkerEvent : never, attempt: string): void {
    if (!events.includes(event) || typeof attempt !== "string" || !uuid.test(attempt)) return;
    this.enqueue({ at: Date.now(), event, attempt });
  }

  /** Local only. Never copy arbitrary data, URLs or exception text into the ring. */
  // oxlint-disable-next-line eslint/max-lines-per-function -- validate each optional local field before writing
  local(
    event: DiagnosticEventFor<Mode>,
    details: {
      attempt?: string;
      job?: string;
      count?: number;
      at?: number;
      instance?: string;
      request?: string;
      reason?: string;
      overlapStart?: number;
      probeVariant?: DiagnosticProbeVariant;
      probeLanding?: "load" | "hashchange";
    } = {},
  ): void {
    const { attempt = crypto.randomUUID(), at = Date.now(), job, count } = details;
    const probeEvent = RIME_NOTIFICATION_PROBE && probeEvents.some((allowed) => allowed === event);
    if (
      (!knownEvents.has(event) && !probeEvent) ||
      !Number.isSafeInteger(at) ||
      at < 0 ||
      typeof attempt !== "string" ||
      !uuid.test(attempt)
    )
      return;
    this.enqueue({
      at,
      event,
      attempt,
      ...(job !== undefined && /^[0-9a-f]{64}$/u.test(job) && { job }),
      ...(count !== undefined && Number.isSafeInteger(count) && { count }),
      ...(details.instance !== undefined &&
        uuid.test(details.instance) && {
          instance: details.instance,
        }),
      ...(details.request !== undefined &&
        details.request.startsWith(attempt + ":") &&
        /^[TU]:[1-3]$/u.test(details.request.slice(attempt.length + 1)) && {
          request: details.request,
        }),
      ...(details.reason !== undefined &&
        [
          "T",
          "U",
          "legacy",
          "legacy-exception",
          "legacy-excess",
          "replacement",
          "general",
          "approval",
          "automatic",
          "update",
          "common",
          "storage-unavailable",
          "prior-pending",
          "lookup-unavailable",
          "no-slot",
          "intent",
          "unknown",
          "blocked",
          "slow",
          "lease-expired",
          "unsafe",
          "rejected",
          "overlap",
        ].includes(details.reason) && {
          reason: details.reason,
        }),
      ...(details.overlapStart !== undefined &&
        Number.isSafeInteger(details.overlapStart) && {
          overlapStart: details.overlapStart,
        }),
      ...(RIME_NOTIFICATION_PROBE &&
        details.probeVariant !== undefined &&
        (details.probeVariant === "v6a" || PUSH_PROBE_VARIANTS.includes(details.probeVariant)) && {
          probeVariant: details.probeVariant,
        }),
      ...(RIME_NOTIFICATION_PROBE &&
        event === "probe-landed" &&
        details.probeVariant === "v6a" &&
        (details.probeLanding === "load" || details.probeLanding === "hashchange") && {
          probeLanding: details.probeLanding,
        }),
    });
  }

  private enqueue(entry: Diagnostic): void {
    // Inline like `probeEvents` so the default build drops both lists.
    const pageProbe =
      RIME_NOTIFICATION_PROBE && pageProbeEvents.some((allowed) => allowed === entry.event);
    const workerAllowed = this.mode === "worker" && workerRealm();
    if (!workerAllowed && !allowedPageEvents.has(entry.event) && !pageProbe) return;
    const pending = this.write(entry);
    this.writes.add(pending);
    void pending
      .catch(() => {})
      .finally(() => {
        this.writes.delete(pending);
      });
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.writes);
  }

  read(): Promise<Diagnostic[]> {
    return transact<Diagnostic[]>(
      this.db,
      [STORES.workerDiagnostics],
      "readonly",
      [],
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(STORES.workerDiagnostics).get("events"), (value) => {
          done(eventsFromStore(value));
        });
      },
      AbortSignal.timeout(2000),
    );
  }

  private write(entry: Diagnostic): Promise<void> {
    return write(
      this.db,
      "diagnostics",
      undefined,
      (tx) => {
        const store = tx.objectStore(STORES.workerDiagnostics);
        onSuccess<unknown>(store.get("events"), (value) => {
          const rows = eventsFromStore(value);
          if (entry.event === "lease-renew") {
            const renew = rows.find(
              ({ event, attempt }) => event === entry.event && attempt === entry.attempt,
            );
            if (renew !== undefined) {
              renew.count = (renew.count ?? 1) + 1;
              store.put(rows, "events");
              return;
            }
            entry.count = 1;
          }
          store.put([...rows.slice(1 - DIAGNOSTIC_LIMIT), entry], "events");
        });
      },
      AbortSignal.timeout(2000),
    );
  }
}

function eventsFromStore(value: unknown): Diagnostic[] {
  // Only WorkerDiagnostics.write updates the events key.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- local diagnostic row schema
  return Array.isArray(value) ? (value as Diagnostic[]) : [];
}
