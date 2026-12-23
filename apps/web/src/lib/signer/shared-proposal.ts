import { shortKey } from "../ui/client-meta.ts";
import type { Decision, Nip46Request } from "../policy/index.ts";
import { appDataKey, availableScopeDecision, scopeKey } from "../sync/scope.ts";
import type {
  ApprovalDisplay,
  PolicyScope,
  PolicyState,
  SignDetail,
} from "../sync/shared-types.ts";
import { connecting, type DecisionRecord } from "../sync/state.ts";
import type { PermissionSnapshot, PermissionsV2 } from "../sync/types.ts";
import { isDecryption, u64 } from "../sync/shared-wire.ts";
import { alwaysConfirm, scopedOrConditional, signRule } from "./sign-rules.ts";
import {
  canonicalPermissionClaims,
  isTemplate,
  knownKinds,
  narrowScope,
  type PermissionTemplate,
} from "./templates.ts";
import { canReserveSignature } from "../sync/sign-window.ts";
import { toMeta } from "../ui/client-meta.ts";

export type SharedSelection =
  | { action: "deny" }
  | { action: "once"; template?: PermissionTemplate }
  | { action: "always"; peerWarningAccepted?: true; scope?: PolicyScope };

export const burstWarning = "短時間に同じ種類の署名が続いています";
export const requestExpiredNotice =
  "依頼の有効期限が切れたため署名できませんでした。依頼元のアプリから送り直してください。";

export function canGrantKind(kind: number): boolean {
  return !alwaysConfirm.has(kind) && !scopedOrConditional.has(kind) && kind !== 24133;
}

function detailsText(detail: SignDetail): string {
  switch (detail.type) {
    case "vanish":
      return detail.relays.includes("ALL_RELAYS") ? "すべての Relay" : detail.relays.join("、");
    case "relay":
      return detail.url;
    case "http":
      return `${detail.method} ${detail.url}`;
    case "blossom":
      return `${visibleValue(detail.operation)} · 期限 ${detail.expiration} · ${detail.servers.length === 0 ? "すべてのサーバー" : detail.servers.map(visibleValue).join("、")}`;
    case "zap":
      return `${detail.amount === null ? "金額の申告なし" : `${detail.amount} msat`} · 相手 ${detail.peer}`;
    case "appData":
      return `d = ${visibleValue(detail.d)}${detail.conflict ? " · 別のアプリがこの d を使用しています" : ""}`;
    default:
      throw new Error("unknown signature detail");
  }
}

function visibleValue(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\p{Cf}\u2028\u2029]/gu,
    (char) => "\\u" + (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"),
  );
}

export function displayFor(
  client: string,
  userKey: string,
  request?: Nip46Request,
  eventId?: string,
  detail?: SignDetail,
  v3?: { scope?: PolicyScope; burst?: true },
): ApprovalDisplay {
  const base = { appName: shortKey(client), method: request?.method ?? "invalid_request" };
  if (request?.method === "sign_event")
    return {
      ...base,
      eventKind: request.event.kind,
      summary: signSummary(request.event.kind, eventId, detail),
      ...(v3 === undefined || eventId === undefined
        ? {}
        : {
            signingEventId: eventId,
            ...(detail === undefined ? {} : { signDetail: detail }),
            ...v3,
          }),
    };
  if (request?.method === "connect") {
    const requestedPermissions = canonicalPermissionClaims(request.requestedPermissions);
    // The v3 shape is unchanged (it keeps `{ name: null, host: null }`); only the new v2 writer
    // omits an empty claim (`withClaimedClient`).
    return {
      ...base,
      ...(requestedPermissions === undefined ? {} : { requestedPermissions }),
      ...(v3 === undefined
        ? {}
        : { clientMetadata: toMeta(request.metadata?.name, request.metadata?.url) }),
    };
  }
  if (request !== undefined && "peer" in request)
    return { ...base, peer: request.peer, recipient: request.peer === userKey ? "self" : "other" };
  return base;
}

function signSummary(kind: number, eventId: string | undefined, detail?: SignDetail): string {
  const label = knownKinds.has(kind) ? `kind ${kind}` : `未登録の種類 (kind ${kind})`;
  const summary = `${label}${eventId === undefined ? "" : ` · イベント ID ${eventId}`}`;
  if (kind === 1059) return `${summary} · ユーザー鍵で署名すると送信元を隠せません`;
  if (kind === 10050) return `${summary} · DM の受信先を変更します`;
  if (kind === 13) return `${summary} · DM の暗号化`;
  return detail === undefined ? summary : `${summary} · ${detailsText(detail)}`;
}

export interface ProposalContext {
  /** For `connect`, the later of the server's and this device's clock (`bunkerNow`). */
  now: number;
  userKey: string;
  relays: readonly string[];
  /** Present only for callers authorized to evaluate version 3 policy. */
  policy?: PolicyState;
}

export type SharedProposal = (Decision | { kind: "wait" }) & {
  detail?: SignDetail;
  scope?: PolicyScope;
  pendingBinding?: string;
  burst?: true;
  autoSign?: { kind: number; reservedAt: number };
  /** What a `connect` with the live bunker secret is granted. */
  pairing?: PermissionsV2;
};

function automaticSignature(
  context: ProposalContext,
  client: string,
  kind: number,
  proposal: SharedProposal,
): SharedProposal {
  const { policy, now } = context;
  if (policy === undefined || proposal.kind !== "allow") return proposal;
  if (canReserveSignature(policy.autoSign.values(), client, kind, now, policy.autoSignHighWater))
    return { ...proposal, autoSign: { kind, reservedAt: now } };
  return {
    kind: "ask",
    burst: true,
    ...(proposal.detail === undefined ? {} : { detail: proposal.detail }),
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- enforce the policy order in one pass
export function sharedProposal(
  snapshot: PermissionSnapshot,
  client: string,
  request: Nip46Request,
  context: ProposalContext,
): SharedProposal {
  const row = snapshot.clients.get(client);
  if (row?.blocked === true) return { kind: "deny", reason: "blocked" };
  if (request.method === "unsupported") return { kind: "deny", reason: "unsupported" };
  if (request.method === "connect") {
    if (request.secret === null) return { kind: "deny", reason: "secret_required" };
    if (!u64(context.now)) return { kind: "wait" };
    const { bunker } = snapshot;
    // Used, expired, cancelled, replaced and unknown secrets are told apart nowhere in the log.
    if (
      bunker?.secret !== request.secret ||
      context.now >= bunker.expiresAt ||
      snapshot.members?.includes(bunker.author) !== true
    )
      return { kind: "deny", reason: "secret_invalid" };
    return {
      kind: "allow",
      pairing: narrowScope(bunker.permissions, request.requestedPermissions),
    };
  }
  if (row?.connected !== true) return { kind: "deny", reason: "not_connected" };
  // A new connection with its own scope is being made: what the old one allowed is asked again until that is settled.
  const replacing = connecting(snapshot, client, context.now);
  const permissions = replacing ? undefined : snapshot.permissionsV2?.(client);
  if (request.method === "sign_event") {
    const { kind } = request.event;
    const scopes = replacing ? undefined : context.policy?.scopes.get(client);
    const knownRelays = [...(context.policy?.scopes.values() ?? [])].flatMap((entries) =>
      [...entries.values()].flatMap((scope) => ("relayUrl" in scope ? [scope.relayUrl] : [])),
    );
    const rule = signRule(request.event, context.now, context.userKey, [
      ...knownRelays,
      ...context.relays,
    ]);
    if (rule.mode === "deny") return { kind: "deny", reason: rule.reason };
    if (rule.mode === "wait") return { kind: "wait" };
    const display = rule.detail === undefined ? {} : { detail: rule.detail };
    if (rule.mode === "auto")
      return automaticSignature(context, client, kind, { kind: "allow", ...display });
    if (rule.mode === "scoped" && rule.scope !== undefined) {
      if ("appData" in rule.scope) {
        const binding = context.policy?.appData.get(appDataKey(rule.scope.appData));
        if (binding?.pendingJob !== undefined)
          return { kind: "ask", ...display, pendingBinding: binding.pendingJob };
        if (binding !== undefined && binding.client !== client)
          return {
            kind: "ask",
            detail: { type: "appData", d: rule.scope.appData.d, conflict: true },
          };
        if (binding === undefined)
          return {
            kind: "ask",
            ...display,
            ...(context.policy === undefined ? {} : { scope: rule.scope }),
          };
      }
      return automaticSignature(context, client, kind, {
        kind: scopes?.has(scopeKey(rule.scope)) === true ? "allow" : "ask",
        ...display,
        ...(context.policy === undefined ? {} : { scope: rule.scope }),
      });
    }
    const granted =
      rule.mode === "ordinary" &&
      (permissions?.signKinds.includes(kind) === true ||
        permissions?.legacyKindRanges?.some(({ from, to }) => from <= kind && kind <= to) === true);
    return automaticSignature(context, client, kind, {
      kind: granted ? "allow" : "ask",
      ...display,
    });
  }
  if ("peer" in request)
    return {
      kind:
        // DM reading covers every peer (each NIP-17 message comes from a new key), and decryption only.
        (permissions?.decryptAll === true && isDecryption(request.method)) ||
        permissions?.crypto.some(
          ({ method, peer }) => method === request.method && peer === request.peer,
        ) === true
          ? "allow"
          : "ask",
    };
  return { kind: "allow" };
}

/** Build the provisional portion of an approval against one verified v3 head. */
export function scopedApproval(
  snapshot: PermissionSnapshot,
  request: Pick<DecisionRecord, "client" | "jobId">,
  scope: PolicyScope,
  eventId: string,
  action: "once" | "always",
): Pick<DecisionRecord, "effect" | "appDataBinding"> | undefined {
  const policy = snapshot.shared?.policy;
  if (policy === undefined) return undefined;
  const existing = "appData" in scope ? policy.appData.get(appDataKey(scope.appData)) : undefined;
  if (
    existing?.pendingJob !== undefined ||
    (existing !== undefined && existing.client !== request.client)
  )
    return undefined;
  const binding =
    "appData" in scope && existing === undefined ? { ...scope.appData, eventId } : undefined;
  const grant = action === "always" ? scope : undefined;
  if (
    !availableScopeDecision(
      policy,
      snapshot.pending.values(),
      request.client,
      grant,
      binding,
      request.jobId,
    )
  )
    return undefined;
  return {
    ...(grant === undefined ? {} : { effect: { kind: "grant", scope: grant } }),
    ...(binding === undefined ? {} : { appDataBinding: binding }),
  };
}

export function validSelection(display: ApprovalDisplay, choice: SharedSelection): boolean {
  if (choice.action === "deny") return true;
  if (display.method === "connect") return choice.action === "once" && isTemplate(choice.template);
  if ("template" in choice) return false;
  if (display.method === "sign_event" && display.eventKind === 24133) return false;
  if (choice.action === "once") return true;
  if (display.burst === true) return false;
  if (choice.scope !== undefined || display.scope !== undefined)
    return (
      choice.scope !== undefined &&
      display.scope !== undefined &&
      scopeKey(choice.scope) === scopeKey(display.scope)
    );
  if (display.method === "sign_event")
    return (
      display.eventKind !== undefined &&
      canGrantKind(display.eventKind) &&
      display.summary?.endsWith(` · ${burstWarning}`) !== true
    );
  return (
    display.peer !== undefined &&
    (display.recipient === "self" || choice.peerWarningAccepted === true)
  );
}
