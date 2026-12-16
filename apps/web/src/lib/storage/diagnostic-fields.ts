import { STORES } from "./schema.ts";
import { STALL_OPS } from "./stall.ts";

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
  /** B1: transactions of this SW global still open in the main database when the row was written. */
  pending?: number;
}

function nonNegativeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** Rebuild the stored row from the allowlist, including when called from plain JS. */
// oxlint-disable-next-line eslint/complexity -- one allowlist check per stored field
export function diagnosticFields(fields: DiagnosticFields): DiagnosticFields {
  const { source, route, notice, result, http, durationMs, controlled, uncontrolled } = fields;
  const { run, doc, fence, trigger, state, surface, op, mode, stores, abortMs } = fields;
  const { errorName, swEvent, pending } = fields;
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
    ...(nonNegativeInteger(pending) && { pending }),
  };
}
