// Hand-written checks for the few request bodies the server accepts.

import type { ProbeResult, ReportBody } from "../src/shared/types.ts";

export interface SubscribeBody {
  readonly subscription: {
    readonly endpoint: string;
    readonly keys: { readonly p256dh: string; readonly auth: string };
  };
  readonly userAgent: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function parseSubscribe(v: unknown): SubscribeBody | null {
  if (!isRecord(v) || !isRecord(v["subscription"])) {
    return null;
  }
  const sub = v["subscription"];
  const keys = sub["keys"];
  if (
    typeof sub["endpoint"] !== "string" ||
    !sub["endpoint"].startsWith("https://") ||
    !isRecord(keys) ||
    typeof keys["p256dh"] !== "string" ||
    typeof keys["auth"] !== "string"
  ) {
    return null;
  }
  return {
    subscription: {
      endpoint: sub["endpoint"],
      keys: { p256dh: keys["p256dh"], auth: keys["auth"] },
    },
    userAgent: typeof v["userAgent"] === "string" ? v["userAgent"].slice(0, 300) : "",
  };
}

function isResult(v: unknown): v is ProbeResult {
  return (
    isRecord(v) &&
    typeof v["pushId"] === "string" &&
    (v["source"] === "sw" || v["source"] === "page") &&
    typeof v["totalMs"] === "number" &&
    Array.isArray(v["stages"])
  );
}

export function parseReport(v: unknown): ReportBody | null {
  if (!isRecord(v)) {
    return null;
  }
  if (v["event"] === "received" && typeof v["pushId"] === "string") {
    return {
      event: "received",
      pushId: v["pushId"],
      sentAt: typeof v["sentAt"] === "number" ? v["sentAt"] : null,
    };
  }
  if (v["event"] === "result" && isResult(v["result"])) {
    return { event: "result", result: v["result"], late: v["late"] === true };
  }
  return null;
}
