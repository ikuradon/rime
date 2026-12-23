// oxlint-disable eslint/max-lines -- wire schema validation lives alongside its canonical hash
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isRecord } from "../api/error.ts";
import type {
  ApprovalChoice,
  ApprovalDisplay,
  ApprovalRecord,
  ApprovalSource,
  ClientMetadata,
  SessionBinding,
  SessionTarget,
} from "./shared-types.ts";
import type { CryptoMethod, PermissionsV2, RequestIdentity } from "./types.ts";
import { displayScopeMatches, matchesSignDetail, sameScope } from "./policy-display.ts";
import { isScope } from "./scope.ts";
import { isClaimedMeta } from "../ui/client-meta.ts";

const encoder = new TextEncoder();
const cryptoMethods = new Set(["nip04_decrypt", "nip04_encrypt", "nip44_decrypt", "nip44_encrypt"]);

export function hex(x: unknown): x is string {
  return typeof x === "string" && /^[0-9a-f]{64}$/u.test(x);
}

export function u64(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}

export function isCryptoMethod(value: unknown): value is CryptoMethod {
  return typeof value === "string" && cryptoMethods.has(value);
}

export function isDecryption(method: unknown): boolean {
  return method === "nip04_decrypt" || method === "nip44_decrypt";
}

export function kind(x: unknown): x is number {
  return u64(x) && x <= 65535;
}

export function only(record: Record<string, unknown>, keys: string): boolean {
  const allowed = new Set(keys.split(" "));
  return Object.keys(record).every((key) => allowed.has(key));
}

/** `decryptAll` is refused unless the caller names it: only a reauthorization and a checkpoint may carry it. */
export function isPermissionsV2(
  value: unknown,
  allow?: { decryptAll: boolean },
): value is PermissionsV2 {
  if (!isRecord(value) || !only(value, "signKinds legacyKindRanges crypto decryptAll"))
    return false;
  const { signKinds, legacyKindRanges, crypto, decryptAll } = value;
  return (
    (decryptAll === undefined || (allow?.decryptAll === true && decryptAll === true)) &&
    Array.isArray(signKinds) &&
    signKinds.every((x: unknown, i) => kind(x) && (i === 0 || signKinds[i - 1] < x)) &&
    (legacyKindRanges === undefined ||
      (Array.isArray(legacyKindRanges) &&
        legacyKindRanges.every(
          (x: unknown) =>
            isRecord(x) &&
            only(x, "from to") &&
            kind(x["from"]) &&
            kind(x["to"]) &&
            x["from"] <= x["to"],
        ))) &&
    Array.isArray(crypto) &&
    orderedCrypto(crypto)
  );
}

function orderedCrypto(rows: unknown[]): boolean {
  let previous = "";
  for (const x of rows) {
    if (!isRecord(x) || !only(x, "method peer") || !isCryptoMethod(x["method"]) || !hex(x["peer"]))
      return false;
    const key = x["method"] + ":" + x["peer"];
    if (key <= previous) return false;
    previous = key;
  }
  return true;
}

export function isSessionBinding(value: unknown): value is SessionBinding {
  if (!isRecord(value) || !hex(value["signerKey"]) || !hex(value["client"])) return false;
  return value["kind"] === "begin"
    ? only(value, "kind signerKey client baseGeneration") && u64(value["baseGeneration"])
    : value["kind"] === "active" &&
        only(value, "kind signerKey client sessionGeneration activationId") &&
        u64(value["sessionGeneration"]) &&
        value["sessionGeneration"] > 0 &&
        hex(value["activationId"]);
}

export function isSessionTarget(value: unknown): value is SessionTarget {
  if (!isRecord(value) || !hex(value["signerKey"]) || !u64(value["sessionGeneration"]))
    return false;
  return value["kind"] === "legacy_row"
    ? only(value, "kind signerKey sessionGeneration")
    : value["kind"] === "active" &&
        only(value, "kind signerKey sessionGeneration activationId") &&
        value["sessionGeneration"] > 0 &&
        hex(value["activationId"]);
}

export function isApprovalSource(x: unknown): x is ApprovalSource {
  return (
    isRecord(x) &&
    hex(x["jobId"]) &&
    u64(x["approvalFence"]) &&
    u64(x["pendingSeq"]) &&
    x["pendingSeq"] > 0 &&
    hex(x["pendingAuthor"]) &&
    u64(x["choiceSeq"]) &&
    x["choiceSeq"] > x["pendingSeq"] &&
    hex(x["choiceAuthor"])
  );
}

export function isOnceSource(x: unknown): x is ApprovalSource & { expiresAt: number } {
  return isRecord(x) && isApprovalSource(x) && u64(x["expiresAt"]);
}

export function matchingSession(
  left: SessionBinding | undefined,
  right: SessionBinding | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.client !== right.client || left.signerKey !== right.signerKey) return false;
  return left.kind === "active"
    ? right.kind === "active" &&
        left.sessionGeneration === right.sessionGeneration &&
        left.activationId === right.activationId
    : right.kind === "begin" && left.baseGeneration === right.baseGeneration;
}

function safeText(x: unknown): x is string {
  return typeof x === "string" && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(x);
}

export function isClientMetadata(value: unknown): value is ClientMetadata | null {
  return (
    value === null ||
    (isRecord(value) &&
      only(value, "name host") &&
      (value["name"] === null || safeText(value["name"])) &&
      (value["host"] === null || safeText(value["host"])))
  );
}

export function isDisplay(x: unknown, version: number): x is ApprovalDisplay {
  if (!isRecord(x) || !safeText(x["appName"]) || !safeText(x["method"])) return false;
  if (
    !only(
      x,
      version < 3
        ? "appName method eventKind summary peer recipient requestedPermissions clientMetadata"
        : "appName method eventKind summary peer recipient requestedPermissions clientMetadata signDetail signingEventId burst scope",
    )
  )
    return false;
  const { method, eventKind, summary, peer, recipient, requestedPermissions, clientMetadata } = x;
  if (!validSigningDisplay(x)) return false;
  if (
    method === "sign_event"
      ? !kind(eventKind) || !safeText(summary)
      : eventKind !== undefined || summary !== undefined
  )
    return false;
  if (
    isCryptoMethod(method)
      ? !hex(peer) || (recipient !== "self" && recipient !== "other")
      : peer !== undefined || recipient !== undefined
  )
    return false;
  if (
    requestedPermissions !== undefined &&
    (method !== "connect" || !safeText(requestedPermissions))
  )
    return false;
  if (clientMetadata !== undefined && !validClientMetadata(clientMetadata, method, version))
    return false;
  return encoder.encode(canonicalDisplay(x)).length <= 4096;
}

/**
 * L50: the v2 plaintext carries only the sanitized connect claim in its one canonical form
 * (`claimedMeta`). The field is omitted when both values are empty, so an empty claim keeps the
 * display and digest of a build that predates the field. Version 3 keeps its existing rule.
 */
function validClientMetadata(value: unknown, method: unknown, version: number): boolean {
  return version < 3 ? method === "connect" && isClaimedMeta(value) : isClientMetadata(value);
}

function validSigningDisplay(x: Record<string, unknown>): boolean {
  const { method, eventKind, signDetail, signingEventId, burst, scope } = x;
  if (
    signDetail === undefined &&
    signingEventId === undefined &&
    burst === undefined &&
    scope === undefined
  )
    return true;
  return (
    method === "sign_event" &&
    hex(signingEventId) &&
    (signDetail === undefined || matchesSignDetail(signDetail, eventKind)) &&
    (burst === undefined || burst === true) &&
    (scope === undefined ||
      (matchesSignDetail(signDetail, eventKind) &&
        displayScopeMatches(scope, { signDetail, ...(burst === true ? { burst } : {}) })))
  );
}

function canonicalDisplay(record: Record<string, unknown>): string {
  return `{${Object.keys(record)
    .toSorted()
    .map((key) => {
      const value = record[key];
      return `${JSON.stringify(key)}:${isRecord(value) ? canonicalDisplay(value) : JSON.stringify(value)}`;
    })
    .join(",")}}`;
}

export function displayHash(display: ApprovalDisplay): string {
  return bytesToHex(sha256(encoder.encode(canonicalDisplay({ ...display }))));
}

export function isRequestIdentity(
  x: Record<string, unknown>,
): x is Record<string, unknown> & RequestIdentity {
  const id = x["requestId"];
  return (
    hex(x["client"]) &&
    hex(x["jobId"]) &&
    hex(x["requestHash"]) &&
    typeof id === "string" &&
    id.length > 0 &&
    // Rust str::trim uses Unicode White_Space. U+200B and U+FEFF are valid
    // format characters in this opaque identifier.
    !/^\p{White_Space}|\p{White_Space}$/u.test(id) &&
    !/[\p{Cc}\p{Cs}]/u.test(id) &&
    encoder.encode(id).length <= 256
  );
}

function binding(x: Record<string, unknown>, version: number): boolean {
  const value = x["sessionBinding"];
  return version < 3
    ? value === undefined
    : isSessionBinding(value) && value.client === x["client"];
}

// oxlint-disable-next-line eslint/max-lines-per-function -- validates the four shared wire variants together
export function isApprovalRecord(
  x: Record<string, unknown>,
  version: number,
): x is Record<string, unknown> & ApprovalRecord {
  const { jobId, approvalFence, display, validUntilMax, expiryResponseEventId, sessionBinding } = x;
  if (version < 2 || !hex(jobId) || !hex(x["client"])) return false;
  switch (x["kind"]) {
    case "approval_pending":
      return (
        u64(approvalFence) &&
        isRequestIdentity(x) &&
        isDisplay(display, version) &&
        displayHash(display) === x["displayHash"] &&
        hex(expiryResponseEventId) &&
        u64(validUntilMax) &&
        binding(x, version) &&
        only(
          x,
          "kind jobId approvalFence client requestId requestHash display displayHash expiryResponseEventId validUntilMax sessionBinding",
        )
      );
    case "approval_choice":
      return (
        u64(approvalFence) &&
        isRequestIdentity(x) &&
        hex(x["displayHash"]) &&
        u64(x["pendingSeq"]) &&
        x["pendingSeq"] > 0 &&
        hex(x["pendingAuthor"]) &&
        validChoice(x) &&
        binding(x, version) &&
        only(
          x,
          version === 2
            ? "kind jobId approvalFence client requestId requestHash displayHash pendingSeq pendingAuthor action template peerWarningAccepted sessionBinding"
            : "kind jobId approvalFence client requestId requestHash displayHash pendingSeq pendingAuthor action template peerWarningAccepted sessionBinding scope",
        )
      );
    case "approval_once": {
      const authorized = x["authorizedSession"];
      return (
        isOnceSource(x) &&
        hex(x["signerKey"]) &&
        hex(x["userKey"]) &&
        hex(x["paramsHash"]) &&
        typeof x["method"] === "string" &&
        u64(x["clientGenerationAtClaim"]) &&
        (version < 3
          ? sessionBinding === undefined && authorized === undefined
          : binding(x, version) &&
            isSessionBinding(authorized) &&
            authorized.kind === "active" &&
            authorized.client === x["client"] &&
            authorized.signerKey === x["signerKey"]) &&
        only(
          x,
          "kind jobId approvalFence pendingSeq pendingAuthor choiceSeq choiceAuthor client signerKey userKey method paramsHash expiresAt clientGenerationAtClaim sessionBinding authorizedSession",
        )
      );
    }
    case "job_history":
      return (
        u64(x["executionFence"]) &&
        hex(x["responseEventId"]) &&
        u64(x["jobDeadline"]) &&
        isDisplay(display, version) &&
        ["automatic", "manual", "replay"].includes(String(x["mode"])) &&
        ["ok", "denied", "error"].includes(String(x["result"])) &&
        only(x, "kind jobId executionFence responseEventId jobDeadline client display mode result")
      );
    default:
      return false;
  }
}

function validChoice(x: Record<string, unknown>): boolean {
  const { action, template, peerWarningAccepted, scope } = x;
  return (
    (action === "once" || action === "always" || action === "deny") &&
    (template === undefined ||
      (action !== "deny" &&
        (template === "minimal" || template === "basic" || template === "broad"))) &&
    (peerWarningAccepted === undefined || (action === "always" && peerWarningAccepted === true)) &&
    (scope === undefined || (action === "always" && isScope(scope)))
  );
}

export function choiceMatchesDisplay(choice: ApprovalChoice, display: ApprovalDisplay): boolean {
  return (
    (choice.template === undefined || display.method === "connect") &&
    (choice.action !== "always" ||
      (display.burst !== true && sameScope(choice.scope, display.scope))) &&
    (display.recipient !== "other" ||
      choice.action !== "always" ||
      choice.peerWarningAccepted === true)
  );
}
