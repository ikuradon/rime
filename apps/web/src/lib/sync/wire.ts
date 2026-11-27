import { isRecord } from "../api/error.ts";
import type { Nip46Method, Permissions } from "../policy/index.ts";
import type { LogDecision, LogRecord, Narrowing, RequestIdentity, Widening } from "./types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class InvalidLog extends Error {
  constructor() {
    super("invalid permission log");
  }
}

export function invariant(condition: boolean): asserts condition {
  if (!condition) throw new InvalidLog();
}

export function encode(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export function decode(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } finally {
    bytes.fill(0);
  }
}

export function u64(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}

export function hex(x: unknown): x is string {
  return typeof x === "string" && /^[0-9a-f]{64}$/u.test(x);
}

const methods = {
  connect: true,
  get_public_key: true,
  ping: true,
  sign_event: true,
  nip44_encrypt: true,
  nip44_decrypt: true,
  nip04_encrypt: true,
  nip04_decrypt: true,
  switch_relays: true,
  logout: true,
} satisfies Record<Nip46Method, true>;

export function isPermissions(x: unknown): x is Permissions {
  return (
    isRecord(x) &&
    Array.isArray(x["methods"]) &&
    x["methods"].every(
      (method: unknown) => typeof method === "string" && Object.hasOwn(methods, method),
    ) &&
    Array.isArray(x["kinds"]) &&
    x["kinds"].every(
      (range: unknown) =>
        isRecord(range) &&
        u64(range["from"]) &&
        u64(range["to"]) &&
        range["from"] <= range["to"] &&
        range["to"] <= 65535,
    )
  );
}

function isNarrowing(x: unknown): x is Narrowing {
  return isRecord(x) && (x["kind"] === "logout" || x["kind"] === "block" || x["kind"] === "revoke");
}

function isWidening(x: unknown): x is Widening {
  return (
    isRecord(x) &&
    (x["kind"] === "connect" || x["kind"] === "grant") &&
    isPermissions(x["permissions"])
  );
}

function isRequest(x: Record<string, unknown>): x is Record<string, unknown> & RequestIdentity {
  const id = x["requestId"];
  return (
    hex(x["client"]) &&
    hex(x["jobId"]) &&
    hex(x["requestHash"]) &&
    typeof id === "string" &&
    encoder.encode(id).length <= 256 &&
    id.length > 0
  );
}

const version = 1;

export const updateRequired = new Error("permission log update required");

export function encodeLogRecord(record: LogRecord): Uint8Array {
  return encode({ ...record, v: version });
}

export function readLogRecord(bytes: Uint8Array): LogRecord {
  const value = decode(bytes);
  invariant(isRecord(value));
  const { v, ...record } = value;
  if (v !== undefined) {
    invariant(u64(v) && v > 0);
    if (v !== version) throw updateRequired;
  }
  if (typeof record["kind"] === "string" && !Object.hasOwn(recordKinds, record["kind"]))
    throw updateRequired;
  invariant(isLogRecord(record));
  return record;
}

const recordKinds = {
  decision: true,
  retry: true,
  confirm: true,
  cancel: true,
  restrict: true,
  issue_secret: true,
  approve_session: true,
  confirm_session: true,
  cancel_session: true,
} satisfies Record<LogRecord["kind"], true>;

export function isDecision(x: unknown): x is LogDecision {
  if (!isRecord(x)) return false;
  switch (x["kind"]) {
    case "decision": {
      if (!isRequest(x)) return false;
      const decision = x["decision"];
      const effect = x["effect"];
      const secret = x["consumeSecret"];
      if (!isRecord(decision)) return false;
      if (decision["kind"] === "deny") {
        return (
          typeof decision["reason"] === "string" && effect === undefined && secret === undefined
        );
      }
      return (
        decision["kind"] === "allow" &&
        (effect === undefined || isNarrowing(effect) || isWidening(effect)) &&
        (secret === undefined || (isRecord(effect) && effect["kind"] === "connect" && hex(secret)))
      );
    }
    case "retry":
      return isRequest(x) && hex(x["previousJobId"]) && x["previousJobId"] !== x.jobId;
    case "confirm":
    case "cancel":
      return hex(x["jobId"]);
    case "approve_session": {
      const effect = x["effect"];
      return (
        hex(x["client"]) &&
        hex(x["operationId"]) &&
        u64(x["expectedGeneration"]) &&
        isRecord(effect) &&
        (effect["kind"] === "unblock" || effect["kind"] === "reauthorize") &&
        isPermissions(effect["permissions"])
      );
    }
    case "confirm_session":
    case "cancel_session":
      return hex(x["operationId"]);
    case "restrict":
      return hex(x["client"]) && hex(x["operationId"]) && isNarrowing(x["effect"]);
    default:
      return false;
  }
}

export function isLogRecord(x: unknown): x is LogRecord {
  return isDecision(x) || (isRecord(x) && x["kind"] === "issue_secret" && hex(x["secret"]));
}
