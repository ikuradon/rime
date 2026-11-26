// Hand-written checks for the few request bodies the server accepts.

import { isRecord } from "../src/shared/guards.ts";
import { STAGE_NAMES } from "../src/shared/types.ts";
import type { ProbeResult, ReportBody, StageName, StageResult } from "../src/shared/types.ts";
import { isAllowedEndpoint } from "./endpoint.ts";

export interface SubscribeBody {
  readonly subscription: {
    readonly endpoint: string;
    readonly keys: { readonly p256dh: string; readonly auth: string };
  };
  readonly userAgent: string;
}

const MAX_TEXT = 300;
const MAX_KEY = 200;

function shortString(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max;
}

export function parseSubscribe(v: unknown): SubscribeBody | null {
  if (!isRecord(v) || !isRecord(v["subscription"])) {
    return null;
  }
  const sub = v["subscription"];
  const keys = sub["keys"];
  if (
    !shortString(sub["endpoint"], 1000) ||
    !isAllowedEndpoint(sub["endpoint"]) ||
    !isRecord(keys) ||
    !shortString(keys["p256dh"], MAX_KEY) ||
    !shortString(keys["auth"], MAX_KEY)
  ) {
    return null;
  }
  return {
    subscription: {
      endpoint: sub["endpoint"],
      keys: { p256dh: keys["p256dh"], auth: keys["auth"] },
    },
    userAgent: typeof v["userAgent"] === "string" ? v["userAgent"].slice(0, MAX_TEXT) : "",
  };
}

function isStageName(v: unknown): v is StageName {
  return STAGE_NAMES.some((n) => n === v);
}

function parseStage(v: unknown): StageResult | null {
  if (
    !isRecord(v) ||
    !isStageName(v["name"]) ||
    (v["status"] !== "ok" && v["status"] !== "fail" && v["status"] !== "skip") ||
    typeof v["ms"] !== "number" ||
    !Number.isFinite(v["ms"]) ||
    !(v["error"] === null || shortString(v["error"], MAX_TEXT)) ||
    !(v["detail"] === null || shortString(v["detail"], MAX_TEXT))
  ) {
    return null;
  }
  return {
    name: v["name"],
    status: v["status"],
    ms: v["ms"],
    error: v["error"],
    detail: v["detail"],
  };
}

function parseResult(v: unknown): ProbeResult | null {
  if (
    !isRecord(v) ||
    !shortString(v["pushId"], 64) ||
    (v["source"] !== "sw" && v["source"] !== "page") ||
    !(v["sentAt"] === null || typeof v["sentAt"] === "number") ||
    typeof v["startedAt"] !== "number" ||
    typeof v["totalMs"] !== "number" ||
    !Number.isFinite(v["totalMs"]) ||
    !shortString(v["visibility"], MAX_TEXT) ||
    !Array.isArray(v["stages"]) ||
    v["stages"].length > STAGE_NAMES.length
  ) {
    return null;
  }
  const raw: unknown[] = v["stages"];
  const stages = raw.map((s) => parseStage(s));
  const clean = stages.filter((s): s is StageResult => s !== null);
  const failed = v["failedStage"];
  if (clean.length !== stages.length || !(failed === null || isStageName(failed))) {
    return null;
  }
  return {
    pushId: v["pushId"],
    source: v["source"],
    sentAt: v["sentAt"],
    startedAt: v["startedAt"],
    totalMs: v["totalMs"],
    visibility: v["visibility"],
    stages: clean,
    failedStage: failed,
  };
}

export function parseReport(v: unknown): ReportBody | null {
  if (!isRecord(v)) {
    return null;
  }
  if (v["event"] === "received" && shortString(v["pushId"], 64)) {
    return {
      event: "received",
      pushId: v["pushId"],
      sentAt: typeof v["sentAt"] === "number" ? v["sentAt"] : null,
    };
  }
  if (v["event"] === "stage" && shortString(v["pushId"], 64) && isStageName(v["stage"])) {
    return { event: "stage", pushId: v["pushId"], stage: v["stage"] };
  }
  if (v["event"] === "result") {
    const result = parseResult(v["result"]);
    return result === null ? null : { event: "result", result, late: v["late"] === true };
  }
  return null;
}
