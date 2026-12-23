// oxlint-disable eslint/max-lines -- validates versioned decision variants together
import { isRecord } from "../api/error.ts";
import type { Nip46Method, Permissions } from "../policy/index.ts";
import type { LogDecision, Narrowing, Widening } from "./types.ts";
import type { LogVersion } from "./wire.ts";
import { isAppDataBinding, isScope, scopeKey } from "./scope.ts";
import {
  hex,
  isApprovalSource,
  isClientMetadata,
  isCryptoMethod,
  isOnceSource,
  isPermissionsV2,
  isRequestIdentity,
  isSessionBinding,
  isSessionTarget,
  kind,
  matchingSession,
  only,
  u64,
} from "./shared-wire.ts";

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

function isNarrowing(
  x: unknown,
  version: LogVersion,
  allow?: { decryptAll: boolean },
): x is Narrowing {
  if (!isRecord(x)) return false;
  switch (x["kind"]) {
    case "logout":
      return (
        only(x, "kind target") &&
        (version < 3 ? x["target"] === undefined : isSessionTarget(x["target"]))
      );
    case "block":
    case "revoke":
      return only(x, "kind");
    case "revoke_scope": {
      const scope = x["scope"];
      return (
        version >= 2 &&
        only(x, "kind scope") &&
        isRecord(scope) &&
        ((only(scope, "signKind") && kind(scope["signKind"])) ||
          (only(scope, "method peer") && isCryptoMethod(scope["method"]) && hex(scope["peer"])) ||
          (allow?.decryptAll === true &&
            only(scope, "decryptAll") &&
            scope["decryptAll"] === true) ||
          (version === 3 && isScope(scope)))
      );
    }
    default:
      return false;
  }
}

function encodedPermissions(
  x: Record<string, unknown>,
  version: LogVersion,
  allow?: { decryptAll: boolean },
): boolean {
  if (!only(x, "kind permissions permissionsV2")) return false;
  return version === 1
    ? isPermissions(x["permissions"]) && x["permissionsV2"] === undefined
    : x["permissions"] === undefined && isPermissionsV2(x["permissionsV2"], allow);
}

function isWidening(x: unknown, version: LogVersion): x is Widening {
  return (
    isRecord(x) &&
    (x["kind"] === "connect" || x["kind"] === "grant") &&
    (encodedPermissions(x, version) ||
      (version === 3 && x["kind"] === "grant" && only(x, "kind scope") && isScope(x["scope"])))
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- exhaustive validation of versioned decision variants
export function isDecision(x: unknown, version: LogVersion = 1): x is LogDecision {
  if (!isRecord(x)) return false;
  switch (x["kind"]) {
    case "decision":
      return isRequestDecision(x, version);
    case "retry":
      // The legacy inherited-request writer spreads its decision into retry.
      // Only the retry identity and predecessor participate in the fold.
      return (
        version === 1 &&
        isRequestIdentity(x) &&
        hex(x["previousJobId"]) &&
        x["previousJobId"] !== x.jobId
      );
    case "confirm":
      return (
        hex(x["jobId"]) &&
        (version < 3
          ? only(x, "kind jobId")
          : only(x, "kind jobId sessionGeneration activationId") &&
            ((x["sessionGeneration"] === undefined && x["activationId"] === undefined) ||
              (u64(x["sessionGeneration"]) &&
                x["sessionGeneration"] > 0 &&
                x["activationId"] === x["jobId"])))
      );
    case "cancel":
      return hex(x["jobId"]) && only(x, "kind jobId");
    case "approve_session": {
      const effect = x["effect"];
      return (
        hex(x["client"]) &&
        hex(x["operationId"]) &&
        u64(x["expectedGeneration"]) &&
        isRecord(effect) &&
        (effect["kind"] === "unblock" || effect["kind"] === "reauthorize") &&
        encodedPermissions(effect, version, { decryptAll: effect["kind"] === "reauthorize" }) &&
        only(x, "kind client operationId expectedGeneration effect clientMetadata signerKey") &&
        (version === 3 ? hex(x["signerKey"]) : x["signerKey"] === undefined) &&
        (x["clientMetadata"] === undefined ||
          (version === 3 && isClientMetadata(x["clientMetadata"])))
      );
    }
    case "confirm_session":
      return (
        hex(x["operationId"]) &&
        (version < 3
          ? only(x, "kind operationId")
          : only(x, "kind operationId sessionGeneration activationId") &&
            u64(x["sessionGeneration"]) &&
            x["sessionGeneration"] > 0 &&
            x["activationId"] === x["operationId"])
      );
    case "cancel_session":
      return hex(x["operationId"]) && only(x, "kind operationId");
    case "restrict":
      return (
        hex(x["client"]) &&
        hex(x["operationId"]) &&
        isNarrowing(x["effect"], version, { decryptAll: true }) &&
        only(x, "kind client operationId effect")
      );
    default:
      return false;
  }
}

function validDecisionPolicy(x: Record<string, unknown>, version: LogVersion): boolean {
  const { autoSign, appDataBinding, clientMetadata, decision, effect } = x;
  if (version < 3)
    return autoSign === undefined && clientMetadata === undefined && appDataBinding === undefined;
  return (
    validScopeDecision(x) &&
    (clientMetadata === undefined ||
      (isRecord(effect) && effect["kind"] === "connect" && isClientMetadata(clientMetadata))) &&
    (autoSign === undefined ||
      (isRecord(autoSign) &&
        only(autoSign, "kind reservedAt") &&
        kind(autoSign["kind"]) &&
        u64(autoSign["reservedAt"]) &&
        isRecord(decision) &&
        decision["kind"] === "allow" &&
        effect === undefined &&
        x["approvalSource"] === undefined &&
        x["onceSource"] === undefined))
  );
}

function validScopeDecision(x: Record<string, unknown>): boolean {
  const { appDataBinding, decision, effect } = x;
  const scope =
    isRecord(effect) && effect["kind"] === "grant" && isScope(effect["scope"])
      ? effect["scope"]
      : undefined;
  if (appDataBinding === undefined && scope === undefined) return true;
  if (
    !isRecord(decision) ||
    decision["kind"] !== "allow" ||
    x["approvalSource"] === undefined ||
    x["onceSource"] !== undefined ||
    x["autoSign"] !== undefined
  )
    return false;
  return (
    appDataBinding === undefined ||
    (isAppDataBinding(appDataBinding) &&
      (effect === undefined ||
        (scope !== undefined && scopeKey(scope) === scopeKey({ appData: appDataBinding }))))
  );
}

function validSources(x: Record<string, unknown>, version: LogVersion): boolean {
  const { approvalSource, onceSource, sessionBinding } = x;
  if (version === 1)
    return approvalSource === undefined && onceSource === undefined && sessionBinding === undefined;
  if (
    version === 2
      ? sessionBinding !== undefined
      : sessionBinding !== undefined &&
        (!isSessionBinding(sessionBinding) || sessionBinding.client !== x["client"])
  )
    return false;
  const common = "jobId approvalFence pendingSeq pendingAuthor choiceSeq choiceAuthor";
  if (approvalSource !== undefined) {
    return (
      onceSource === undefined &&
      isRecord(approvalSource) &&
      isApprovalSource(approvalSource) &&
      approvalSource.jobId === x["jobId"] &&
      only(approvalSource, version === 2 ? common : common + " sessionBinding") &&
      (version === 2 ||
        (isSessionBinding(approvalSource.sessionBinding) &&
          isSessionBinding(sessionBinding) &&
          matchingSession(approvalSource.sessionBinding, sessionBinding)))
    );
  }
  if (onceSource !== undefined) {
    return (
      isRecord(onceSource) &&
      isOnceSource(onceSource) &&
      onceSource.jobId !== x["jobId"] &&
      only(
        onceSource,
        common + (version === 2 ? " expiresAt" : " expiresAt sessionBinding authorizedSession"),
      ) &&
      (version === 2 ||
        (isSessionBinding(onceSource.sessionBinding) &&
          isSessionBinding(onceSource["authorizedSession"]) &&
          onceSource["authorizedSession"].kind === "active" &&
          isSessionBinding(sessionBinding) &&
          matchingSession(onceSource["authorizedSession"], sessionBinding)))
    );
  }
  return true;
}

function isRequestDecision(x: Record<string, unknown>, version: LogVersion): boolean {
  if (!isRequestIdentity(x)) return false;
  const decision = x["decision"];
  const effect = x["effect"];
  const secret = x["consumeSecret"];
  if (
    !isRecord(decision) ||
    !only(
      x,
      "kind client requestId requestHash jobId decision effect consumeSecret approvalSource onceSource sessionBinding autoSign appDataBinding clientMetadata outbound",
    ) ||
    !validSources(x, version) ||
    !validDecisionPolicy(x, version) ||
    !validOutbound(x, version)
  )
    return false;
  if (decision["kind"] === "deny") {
    return (
      only(decision, "kind reason") &&
      typeof decision["reason"] === "string" &&
      effect === undefined &&
      secret === undefined &&
      x["onceSource"] === undefined
    );
  }
  return (
    decision["kind"] === "allow" &&
    only(decision, "kind") &&
    (version < 3 || x["sessionBinding"] !== undefined) &&
    (effect === undefined || isNarrowing(effect, version) || isWidening(effect, version)) &&
    (secret === undefined || (isRecord(effect) && effect["kind"] === "connect" && hex(secret)))
  );
}

function validOutbound(x: RequestIdentityRecord, version: LogVersion): boolean {
  const { outbound, decision, effect, sessionBinding } = x;
  if (outbound === undefined) return true;
  return (
    version >= 2 &&
    x.requestId === x.jobId &&
    isRecord(decision) &&
    decision["kind"] === "allow" &&
    isRecord(effect) &&
    effect["kind"] === "connect" &&
    isPermissionsV2(effect["permissionsV2"]) &&
    x["consumeSecret"] === undefined &&
    x["approvalSource"] === undefined &&
    x["onceSource"] === undefined &&
    (version === 2 || (isSessionBinding(sessionBinding) && sessionBinding.kind === "begin")) &&
    isRecord(outbound) &&
    only(outbound, "executionFence jobDeadline") &&
    u64(outbound["executionFence"]) &&
    outbound["executionFence"] > 0 &&
    u64(outbound["jobDeadline"]) &&
    outbound["jobDeadline"] > 0
  );
}

type RequestIdentityRecord = Record<string, unknown> & { requestId: string; jobId: string };
