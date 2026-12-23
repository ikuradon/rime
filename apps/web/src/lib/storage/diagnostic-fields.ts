import { STORES } from "./schema.ts";
import { STALL_OPS } from "./stall.ts";
import { PENDING_LIST_LIMIT } from "./transaction-census.ts";

export const diagnosticUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const sources = [
  "load",
  "hashchange",
  "pageshow",
  "native",
  "worker",
  "banner",
  "automatic",
  /** t541: Rime came to the front, no address came, and the page opened the announced request itself. */
  "return",
] as const;
const routes = ["home", "connect", "other"] as const;
const notices = [
  "general",
  "temporary",
  "approval",
  "automatic",
  "update",
  "probe",
  "unknown",
] as const;
const results = [
  "ok",
  "failed",
  "timeout",
  "origin",
  "path",
  "search",
  "query",
  "open",
  "awaiting_approval",
  "completed",
  "expired_with_response",
  "closed",
  "checking",
  "ready",
  "submitted",
  "accepted",
  "signature_expired",
  "replaced",
  "uncontrolled",
] as const;
const httpClasses = ["2xx", "3xx", "4xx", "5xx", "unknown"] as const;
/** What made the approval watcher read, or what changed the page's visibility (R1d-2). */
const triggers = [
  "start",
  "timer",
  "visible",
  "pageshow",
  "focus",
  "resume",
  "signal",
  "controllerchange",
  "release",
  "load",
  "visibilitychange",
] as const;
const states = ["visible", "hidden"] as const;
/** The DOMException name of a lost storage connection (never its message). */
const errorNames = ["UnknownError", "InvalidStateError"] as const;
const surfaces = ["banner", "sheet"] as const;
/** B1: the interactive storage call that did not settle in time. */
const ops = STALL_OPS;
const modes = ["readonly", "readwrite"] as const;
const storeNames: ReadonlySet<string> = new Set(Object.values(STORES));
/** t511: the page's notification permission and push subscription (never the endpoint or a key). */
const permissions = ["default", "denied", "granted", "unsupported"] as const;
const subscriptions = ["present", "absent", "unsupported"] as const;
/** t511: whose write mark. */
const holders = ["page", "sw"] as const;
/** B1: the SW event an `sw-event-start`/`sw-event-end` row belongs to. */
const swEvents = ["push", "notificationclick", "message", "activate"] as const;

export interface DiagnosticFields {
  source?: (typeof sources)[number];
  route?: (typeof routes)[number];
  notice?: (typeof notices)[number];
  result?: (typeof results)[number];
  http?: (typeof httpClasses)[number];
  durationMs?: number;
  controlled?: number;
  uncontrolled?: number;
  /** Random ID of one Service Worker global (its run), never a URL or script name. */
  run?: string;
  /** Random ID of one page document (lives until the document is discarded). */
  doc?: string;
  /** The approval fence counter of the job. */
  fence?: number;
  trigger?: (typeof triggers)[number];
  state?: (typeof states)[number];
  surface?: (typeof surfaces)[number];
  op?: (typeof ops)[number];
  mode?: (typeof modes)[number];
  /** Store names of the transaction, joined with `+`. */
  stores?: string;
  /** Milliseconds from the start of the transaction to the abort its signal asked for. */
  abortMs?: number;
  errorName?: (typeof errorNames)[number];
  swEvent?: (typeof swEvents)[number];
  /** t534: a page was hidden, and the browser may keep it in its back/forward cache (`event.persisted`). */
  persisted?: boolean;
  /**
   * B1: transactions of this SW global still open in the main database when the row was written. t534: in `page-hidden`,
   * those of the page in the main and the diagnostics database.
   */
  pending?: number;
  /**
   * t480: the open main-database transactions behind `pending`, oldest first (`describePending`): the operation's code
   * name (`-` if none), `rw|ro`, the store names joined with `+`, the age in ms, and `rest=<n>` for those not listed.
   * Code names and numbers only.
   */
  txs?: string;
  /** t511: the ID of the build: the page's (`app-state`), or the holder's (`write-started`, `write-queued`). */
  build?: string;
  /** t511: the context of a write mark, its document or SW run, and the lock manager's client ID. */
  holder?: (typeof holders)[number];
  holderId?: string;
  clientId?: string;
  /** t511: the storage operation's code name of a write mark. */
  label?: string;
  /** t511: since when the mark's write had started, or had been waiting. */
  since?: number;
  /** t556: how much of `durationMs` the context did not run (`write-waited`). */
  asleepMs?: number;
  permission?: (typeof permissions)[number];
  subscription?: (typeof subscriptions)[number];
}

/**
 * `job-fence:rw:meta+approval_mailbox:792870,-:ro:approval_mailbox:3100,rest=2` (at most the listed entries, then the
 * rest). The first part is a storage operation's code name (lower-case words joined by `-`), or `-` for none.
 */
function pendingList(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1280) return false;
  const parts = value.split(",");
  const last = parts.at(-1);
  if (last?.startsWith("rest=") === true) {
    if (!/^rest=[1-9][0-9]{0,8}$/u.test(last)) return false;
    parts.pop();
  }
  return (
    parts.length > 0 &&
    parts.length <= PENDING_LIST_LIMIT &&
    parts.every((entry) => {
      const [label, mode, stores, age, ...extra] = entry.split(":");
      return (
        extra.length === 0 &&
        label !== undefined &&
        /^(?:-|[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5})$/u.test(label) &&
        label.length <= 40 &&
        (mode === "rw" || mode === "ro") &&
        stores !== undefined &&
        (stores === "-" || stores.split("+").every((name) => storeNames.has(name))) &&
        age !== undefined &&
        /^[0-9]{1,15}$/u.test(age)
      );
    })
  );
}

function nonNegativeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

type MarkFields = Pick<
  DiagnosticFields,
  "holder" | "holderId" | "clientId" | "label" | "since" | "asleepMs"
>;

/** t511: the fields of a write mark, and of the wait that recorded it. */
function markFields(fields: MarkFields): MarkFields {
  const { holder, holderId, clientId, label, since, asleepMs } = fields;
  return {
    ...(holder !== undefined && holders.includes(holder) && { holder }),
    ...(typeof holderId === "string" && diagnosticUuid.test(holderId) && { holderId }),
    ...(typeof clientId === "string" && /^[0-9A-Za-z-]{1,64}$/u.test(clientId) && { clientId }),
    ...(typeof label === "string" && /^[a-z][a-z0-9-]{0,39}$/u.test(label) && { label }),
    ...(nonNegativeInteger(since) && { since }),
    ...(nonNegativeInteger(asleepMs) && { asleepMs }),
  };
}

/** Rebuild the stored row from the allowlist, including when called from plain JS. */
// oxlint-disable-next-line eslint/complexity -- one allowlist check per stored field
export function diagnosticFields(fields: DiagnosticFields): DiagnosticFields {
  const { source, route, notice, result, http, durationMs, controlled, uncontrolled } = fields;
  const { run, doc, fence, trigger, state, surface, op, mode, stores, abortMs } = fields;
  const { errorName, swEvent, persisted, pending, txs, build, permission, subscription } = fields;
  return {
    ...(source !== undefined && sources.includes(source) && { source }),
    ...(route !== undefined && routes.includes(route) && { route }),
    ...(notice !== undefined && notices.includes(notice) && { notice }),
    ...(result !== undefined && results.includes(result) && { result }),
    ...(http !== undefined && httpClasses.includes(http) && { http }),
    ...(nonNegativeInteger(durationMs) && { durationMs }),
    ...(nonNegativeInteger(controlled) && { controlled }),
    ...(nonNegativeInteger(uncontrolled) && { uncontrolled }),
    ...(typeof run === "string" && diagnosticUuid.test(run) && { run }),
    ...(typeof doc === "string" && diagnosticUuid.test(doc) && { doc }),
    ...(nonNegativeInteger(fence) && fence > 0 && { fence }),
    ...(trigger !== undefined && triggers.includes(trigger) && { trigger }),
    ...(state !== undefined && states.includes(state) && { state }),
    ...(surface !== undefined && surfaces.includes(surface) && { surface }),
    ...(op !== undefined && ops.includes(op) && { op }),
    ...(mode !== undefined && modes.includes(mode) && { mode }),
    ...(typeof stores === "string" &&
      stores.split("+").every((name) => storeNames.has(name)) && { stores }),
    ...(nonNegativeInteger(abortMs) && { abortMs }),
    ...(errorName !== undefined && errorNames.includes(errorName) && { errorName }),
    ...(swEvent !== undefined && swEvents.includes(swEvent) && { swEvent }),
    ...(typeof persisted === "boolean" && { persisted }),
    ...(nonNegativeInteger(pending) && { pending }),
    ...(pendingList(txs) && { txs }),
    ...(typeof build === "string" && /^[0-9A-Za-z._-]{1,40}$/u.test(build) && { build }),
    ...(permission !== undefined && permissions.includes(permission) && { permission }),
    ...(subscription !== undefined && subscriptions.includes(subscription) && { subscription }),
    ...markFields(fields),
  };
}
