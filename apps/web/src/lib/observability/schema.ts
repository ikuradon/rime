// 送ってよいものの許可リスト。イベント名・フィールド名・値の型はすべてここで固定し、
// 任意の文字列（メッセージ・URL・ID・内容）は通さない。数値は時間（ミリ秒）と件数だけ。

export type Context = "page" | "sw";
export type Level = "info" | "warning" | "error";

export const PUSH_KINDS = [
  "job",
  "sync",
  "devices_changed",
  "revoked",
  "enrollment",
  "unknown",
] as const;
export const WHERES = [
  "push",
  "approval",
  "approval.tick",
  "approval.job",
  "notification",
  "job",
  "devices",
  "account-channel",
  "sync",
  "devices_changed",
  "revoked",
  "enrollment",
  "shared",
  "window",
  "rejection",
  "other",
] as const;
export const ERROR_TYPES = [
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AbortError",
  "NotAllowedError",
  "NetworkError",
  "QuotaExceededError",
  "InvalidStateError",
  "TimeoutError",
  "DataError",
  "ConstraintError",
  "TransactionInactiveError",
  "NotFoundError",
  "SecurityError",
  "VersionError",
  "UnknownError",
  "ReadOnlyError",
  "InvalidAccessError",
  "NotSupportedError",
  "ApiFailure",
  "other",
] as const;
/** `ApiFailure.code` の取りうる値（lib/api/error.ts と @rime/api-types のエラーコード）。 */
export const ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "registration_closed",
  "invite_invalid",
  "enrollment_closed",
  "key_in_use",
  "check_failed",
  "lease_lost",
  "job_closed",
  "rate_limited",
  "unavailable",
  "internal",
  "network",
  "invalid_response",
  "invalid_request",
  "body_too_large",
  "signing_failed",
  "storage_failed",
] as const;
export const CLICK_STEPS = [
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
export const ROUTES = [
  "/",
  "/clients",
  "/confirm",
  "/connect",
  "/devices",
  "/diagnostics",
  "/join",
  "/recover",
  "/register",
  "other",
] as const;

export type Spec =
  | { readonly type: "enum"; readonly values: readonly string[] }
  | { readonly type: "bool" }
  | { readonly type: "uuid" }
  | { readonly type: "steps" }
  | { readonly type: "ms" }
  | { readonly type: "count" };

const OUTCOME = [
  "decided",
  "expired",
  "released",
  "held",
  "deferred",
  "duplicate",
  "failed",
  "ok",
] as const;
const STAGES = [
  "claimed",
  "resumed",
  "approval_requested",
  "deferred",
  "signing",
  "signed",
  "completed",
  "released",
  "failed",
] as const;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const MAX_MS = 86_400_000;
export const MAX_COUNT = 1000;

export const FIELDS = {
  kind: { type: "enum", values: PUSH_KINDS },
  mode: { type: "enum", values: ["automatic", "approval", "unknown"] },
  outcome: { type: "enum", values: OUTCOME },
  where: { type: "enum", values: WHERES },
  error_type: { type: "enum", values: ERROR_TYPES },
  code: { type: "enum", values: ERROR_CODES },
  route: { type: "enum", values: ROUTES },
  display: { type: "enum", values: ["standalone", "browser"] },
  claim: { type: "enum", values: ["ok", "failed", "none"] },
  stage: { type: "enum", values: STAGES },
  trigger: { type: "enum", values: ["push", "resume"] },
  path: { type: "enum", values: ["legacy", "shared"] },
  cold: { type: "bool" },
  controlled: { type: "bool" },
  notification_failed: { type: "bool" },
  mailbox_failed: { type: "bool" },
  via_message: { type: "bool" },
  failed: { type: "bool" },
  attempt: { type: "uuid" },
  steps: { type: "steps" },
  push_to_claim_ms: { type: "ms" },
  push_to_ask_ms: { type: "ms" },
  push_to_stage_ms: { type: "ms" },
  claim_to_end_ms: { type: "ms" },
  sign_ms: { type: "ms" },
  complete_ms: { type: "ms" },
  push_to_end_ms: { type: "ms" },
  approval_wait_ms: { type: "ms" },
  since_boot_ms: { type: "ms" },
  since_message_ms: { type: "ms" },
  duration_ms: { type: "ms" },
  ready_ms: { type: "ms" },
  lease_renews: { type: "count" },
  dropped: { type: "count" },
} as const satisfies Record<string, Spec>;

export type FieldName = keyof typeof FIELDS;
export type FieldValue = string | number | boolean;
export type Fields = Partial<Record<FieldName, FieldValue>>;

const COMMON: readonly FieldName[] = ["dropped"];
const EVENTS = {
  "sw.boot": { level: "info", fields: ["ready_ms"] },
  "push.received": { level: "info", fields: ["kind", "cold", "since_boot_ms", "attempt"] },
  "job.claimed": { level: "info", fields: ["attempt", "cold", "push_to_claim_ms"] },
  "job.approval_requested": { level: "info", fields: ["attempt", "cold", "push_to_ask_ms"] },
  "job.progress": {
    level: "info",
    fields: ["attempt", "cold", "path", "trigger", "stage", "push_to_stage_ms"],
  },
  "job.timeline": {
    level: "info",
    fields: [
      "attempt",
      "cold",
      "path",
      "trigger",
      "failed",
      "sign_ms",
      "complete_ms",
      "mode",
      "outcome",
      "claim",
      "push_to_claim_ms",
      "claim_to_end_ms",
      "push_to_end_ms",
      "approval_wait_ms",
      "lease_renews",
      "notification_failed",
      "mailbox_failed",
    ],
  },
  "shared.push": { level: "info", fields: ["kind", "cold", "outcome", "duration_ms"] },
  "click.received": { level: "info", fields: ["attempt", "cold", "since_boot_ms"] },
  "click.timeline": {
    level: "info",
    fields: ["attempt", "cold", "outcome", "steps", "duration_ms"],
  },
  "sw.error": { level: "error", fields: ["where", "error_type", "code"] },
  "page.start": { level: "info", fields: ["display", "controlled", "ready_ms"] },
  "page.confirm_shown": { level: "info", fields: ["route", "via_message", "since_message_ms"] },
  "page.error": { level: "error", fields: ["where", "error_type", "code"] },
} as const satisfies Record<string, { level: Level; fields: readonly FieldName[] }>;

export type EventName = keyof typeof EVENTS;
export const ERROR_EVENTS: ReadonlySet<EventName> = new Set(["sw.error", "page.error"]);

export function isEventName(value: unknown): value is EventName {
  return typeof value === "string" && Object.hasOwn(EVENTS, value);
}

export function isFieldName(value: unknown): value is FieldName {
  return typeof value === "string" && Object.hasOwn(FIELDS, value);
}

export function levelOf(name: EventName): Level {
  return EVENTS[name].level;
}

/** イベントに許すフィールド名か（共通の `dropped` を含む）。 */
export function allowed(name: EventName, field: string): field is FieldName {
  const fields: readonly string[] = [...EVENTS[name].fields, ...COMMON];
  return fields.includes(field);
}
