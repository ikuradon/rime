import { isRecord } from "../api/error.ts";
import {
  httpHost,
  isScope,
  normalizeHttpUrl,
  normalizeRelayUrl,
  scopeKey,
  validAppData,
} from "./scope.ts";
import type { ApprovalDisplay, PolicyScope, SignDetail } from "./shared-types.ts";
import { hex, only, u64 } from "./shared-wire.ts";

export function isHttpMethod(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[^A-Z0-9!#$%&'*+.^_`|~-]/u.test(value);
}

export function isZapAmount(value: unknown): value is string {
  return typeof value === "string" && !/[^0-9]/u.test(value) && /[1-9]/u.test(value);
}

function isStrings(value: unknown, test: (value: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every((entry: unknown) => test(entry));
}

// oxlint-disable-next-line eslint/max-lines-per-function -- all typed signature display variants
export function matchesSignDetail(detail: unknown, kind: unknown): detail is SignDetail {
  if (!isRecord(detail)) return false;
  switch (detail["type"]) {
    case "vanish":
      return (
        kind === 62 &&
        only(detail, "type relays") &&
        Array.isArray(detail["relays"]) &&
        detail["relays"].length > 0 &&
        isStrings(detail["relays"], (url) => url === "ALL_RELAYS" || normalizeRelayUrl(url) === url)
      );
    case "relay":
      return (
        kind === 22242 &&
        only(detail, "type url") &&
        typeof detail["url"] === "string" &&
        normalizeRelayUrl(detail["url"]) === detail["url"]
      );
    case "http": {
      const url = normalizeHttpUrl(detail["url"]);
      return (
        kind === 27235 &&
        only(detail, "type method url") &&
        url !== null &&
        url.href === detail["url"] &&
        isHttpMethod(detail["method"])
      );
    }
    case "blossom":
      return (
        kind === 24242 &&
        only(detail, "type operation expiration servers") &&
        typeof detail["operation"] === "string" &&
        detail["operation"] !== "" &&
        u64(detail["expiration"]) &&
        isStrings(detail["servers"], (value) => typeof value === "string")
      );
    case "zap":
      return (
        kind === 9734 &&
        only(detail, "type amount peer") &&
        (detail["amount"] === null || isZapAmount(detail["amount"])) &&
        hex(detail["peer"])
      );
    case "appData":
      return (
        kind === 30078 &&
        only(detail, "type d conflict") &&
        (detail["d"] === "" || validAppData(detail["d"])) &&
        (detail["conflict"] === undefined ||
          (detail["conflict"] === true && validAppData(detail["d"])))
      );
    default:
      return false;
  }
}

export function displayScopeMatches(
  scope: unknown,
  display: Pick<ApprovalDisplay, "signDetail" | "burst">,
): scope is PolicyScope {
  const { signDetail: detail, burst } = display;
  if (!isScope(scope) || detail === undefined || burst === true) return false;
  if ("relayUrl" in scope) return detail.type === "relay" && detail.url === scope.relayUrl;
  if ("httpHost" in scope) {
    if (detail.type !== "http" || !["GET", "HEAD", "OPTIONS"].includes(detail.method)) return false;
    const url = normalizeHttpUrl(detail.url);
    return url?.protocol === "https:" && httpHost(url) === scope.httpHost;
  }
  if ("appData" in scope)
    return detail.type === "appData" && detail.d === scope.appData.d && detail.conflict !== true;
  return detail.type === "zap" && detail.amount !== null;
}

export function sameScope(left: PolicyScope | undefined, right: PolicyScope | undefined): boolean {
  return left === undefined || right === undefined
    ? left === right
    : scopeKey(left) === scopeKey(right);
}
