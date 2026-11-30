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
] as const;
const httpClasses = ["2xx", "3xx", "4xx", "5xx", "unknown"] as const;

export interface DiagnosticFields {
  source?: (typeof sources)[number];
  route?: (typeof routes)[number];
  notice?: (typeof notices)[number];
  result?: (typeof results)[number];
  http?: (typeof httpClasses)[number];
  durationMs?: number;
  controlled?: number;
  uncontrolled?: number;
}

function nonNegativeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** Rebuild the stored row from the allowlist, including when called from plain JS. */
export function diagnosticFields(fields: DiagnosticFields): DiagnosticFields {
  const { source, route, notice, result, http, durationMs, controlled, uncontrolled } = fields;
  return {
    ...(source !== undefined && sources.includes(source) && { source }),
    ...(route !== undefined && routes.includes(route) && { route }),
    ...(notice !== undefined && notices.includes(notice) && { notice }),
    ...(result !== undefined && results.includes(result) && { result }),
    ...(http !== undefined && httpClasses.includes(http) && { http }),
    ...(nonNegativeInteger(durationMs) && { durationMs }),
    ...(nonNegativeInteger(controlled) && { controlled }),
    ...(nonNegativeInteger(uncontrolled) && { uncontrolled }),
  };
}
