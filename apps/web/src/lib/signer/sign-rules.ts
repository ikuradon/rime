import type { UnsignedNostrEvent } from "@rime/api-types";
import {
  normalizeHttpUrl,
  normalizeRelayUrl,
  relayHttpUrl,
  httpHost,
  validAppData,
} from "../sync/scope.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import type { PolicyScope, SignDetail } from "../sync/shared-types.ts";
import { isHttpMethod, isZapAmount } from "../sync/policy-display.ts";

export type SignRule =
  | { mode: "deny"; reason: string }
  | { mode: "wait" }
  | {
      mode: "ordinary" | "once" | "auto" | "scoped";
      detail?: SignDetail;
      scope?: PolicyScope;
    };

export const alwaysConfirm = new Set([
  0, 3, 5, 13, 62, 1059, 7375, 7376, 10000, 10002, 10050, 17375,
]);
export const scopedOrConditional = new Set([22242, 27235, 24242, 9734, 30078]);
const invalid: SignRule = { mode: "deny", reason: "invalid_request" };
const waitForTime: SignRule = { mode: "wait" };
const expired: SignRule = { mode: "deny", reason: "request_expired" };

function tags(event: UnsignedNostrEvent, name: string): string[][] {
  return event.tags.filter(([tag]) => tag === name);
}

/** null is malformed or duplicated, undefined is absent. */
function single(event: UnsignedNostrEvent, name: string): string | null | undefined {
  const entries = tags(event, name);
  if (entries.length === 0) return undefined;
  return entries.length === 1 ? (entries[0]?.[1] ?? null) : null;
}

export function signRule(
  event: UnsignedNostrEvent,
  now: number,
  userKey: string,
  knownRelays: readonly string[],
): SignRule {
  switch (event.kind) {
    case 24133:
      return { mode: "deny", reason: "reserved_kind" };
    case 62:
      return vanish(event);
    case 22242:
      return relayAuth(event);
    case 27235:
      return httpAuth(event, now, knownRelays);
    case 24242:
      return blossom(event, now);
    case 9734:
      return zap(event);
    case 30078:
      return appData(event, userKey);
    default:
      return { mode: alwaysConfirm.has(event.kind) ? "once" : "ordinary" };
  }
}

function vanish(event: UnsignedNostrEvent): SignRule {
  const relays: string[] = [];
  for (const [, value] of tags(event, "relay")) {
    const relay = value === "ALL_RELAYS" ? value : normalizeRelayUrl(value);
    if (relay === null) return invalid;
    relays.push(relay);
  }
  return relays.length === 0 ? invalid : { mode: "once", detail: { type: "vanish", relays } };
}

function relayAuth(event: UnsignedNostrEvent): SignRule {
  const url = normalizeRelayUrl(single(event, "relay"));
  const challenge = single(event, "challenge");
  if (event.content !== "" || url === null || challenge === "" || typeof challenge !== "string")
    return invalid;
  return { mode: "scoped", detail: { type: "relay", url }, scope: { relayUrl: url } };
}

function httpAuth(
  event: UnsignedNostrEvent,
  now: number,
  knownRelays: readonly string[],
): SignRule {
  const url = normalizeHttpUrl(single(event, "u"));
  const method = single(event, "method");
  const payload = single(event, "payload");
  if (
    url === null ||
    !isHttpMethod(method) ||
    (payload !== undefined && !hex(payload)) ||
    event.content !== ""
  )
    return invalid;
  if (!u64(now)) return waitForTime;
  if (now - event.created_at > 60) return expired;
  if (event.created_at - now > 60) return invalid;
  const detail = { type: "http", url: url.href, method } as const;
  const safe =
    url.protocol === "https:" &&
    ["GET", "HEAD", "OPTIONS"].includes(method) &&
    payload === undefined &&
    !knownRelays.some((relay) => relayHttpUrl(relay, url.protocol) === relayPath(url));
  return safe
    ? { mode: "scoped", detail, scope: { httpHost: httpHost(url) } }
    : { mode: "once", detail };
}

function relayPath(url: URL): string {
  const path = url.pathname.replace(/\/+$/u, "");
  return url.origin + path + (url.search || (url.href.includes("?") ? "?" : ""));
}

function blossom(event: UnsignedNostrEvent, now: number): SignRule {
  const operation = single(event, "t");
  const raw = single(event, "expiration");
  if (
    typeof operation !== "string" ||
    operation === "" ||
    typeof raw !== "string" ||
    !/^[0-9]+$/u.test(raw)
  )
    return invalid;
  const expiration = Number(raw);
  if (!u64(expiration)) return invalid;
  if (!u64(now)) return waitForTime;
  if (expiration <= now) return expired;
  const servers = tags(event, "server").flatMap(([, server]) =>
    server === undefined ? [] : [server],
  );
  const auto =
    ["get", "upload", "list"].includes(operation) &&
    expiration >= event.created_at &&
    expiration - event.created_at <= 300 &&
    expiration - now <= 300;
  return {
    mode: auto ? "auto" : "once",
    detail: { type: "blossom", operation, expiration, servers },
  };
}

function zap(event: UnsignedNostrEvent): SignRule {
  const peer = single(event, "p");
  const amount = single(event, "amount");
  if (!hex(peer) || (amount !== undefined && !isZapAmount(amount))) return invalid;
  const detail = { type: "zap", amount: amount ?? null, peer } as const;
  return amount === undefined
    ? { mode: "once", detail }
    : { mode: "scoped", detail, scope: { zap: true } };
}

function appData(event: UnsignedNostrEvent, userKey: string): SignRule {
  const d = single(event, "d");
  if (typeof d !== "string") return invalid;
  const detail = { type: "appData", d } as const;
  if (d === "") return { mode: "once", detail };
  return validAppData(d) ? { mode: "scoped", detail, scope: { appData: { userKey, d } } } : invalid;
}
