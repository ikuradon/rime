import { shortKey } from "../ui/client-meta.ts";
import type { Decision, Nip46Request } from "../policy/index.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import type { PermissionSnapshot } from "../sync/types.ts";

export type SharedSelection =
  | { action: "deny" }
  | { action: "once"; template?: "minimal" }
  | { action: "always"; peerWarningAccepted?: true };

const onceOnly = new Set([
  0, 3, 5, 13, 62, 1059, 7375, 7376, 10000, 10002, 10050, 17375, 22242, 24242, 27235, 30078,
]);
const specificDisplay = new Set([62, 22242, 24242, 27235, 9734, 30078]);

export function canGrantKind(kind: number): boolean {
  return !onceOnly.has(kind) && !specificDisplay.has(kind) && kind !== 24133;
}

export function displayFor(
  client: string,
  userKey: string,
  request?: Nip46Request,
  eventId?: string,
): ApprovalDisplay {
  const base = { appName: shortKey(client), method: request?.method ?? "invalid_request" };
  if (request?.method === "sign_event")
    return {
      ...base,
      eventKind: request.event.kind,
      summary: signSummary(request.event.kind, eventId),
    };
  if (request !== undefined && "peer" in request)
    return { ...base, peer: request.peer, recipient: request.peer === userKey ? "self" : "other" };
  return base;
}

function signSummary(kind: number, eventId: string | undefined): string {
  const summary = `kind ${kind}${eventId === undefined ? "" : ` · イベント ID ${eventId}`}`;
  if (kind === 1059) return `${summary} · ユーザー鍵で署名すると送信元を隠せません`;
  if (kind === 10050) return `${summary} · DM の受信先を変更します`;
  return summary;
}

export function sharedProposal(
  snapshot: PermissionSnapshot,
  client: string,
  signerKey: string,
  request: Nip46Request,
): Decision {
  const row = snapshot.clients.get(client);
  if (row?.blocked === true) return { kind: "deny", reason: "blocked" };
  if (request.method === "unsupported") return { kind: "deny", reason: "unsupported" };
  if (request.method === "connect") {
    if (request.signer !== signerKey) return { kind: "deny", reason: "wrong_signer" };
    if (request.secret !== null && !snapshot.secrets.has(request.secret))
      return { kind: "deny", reason: "secret_used" };
    return { kind: "ask" };
  }
  if (row?.connected !== true) return { kind: "deny", reason: "not_connected" };
  const permissions = snapshot.permissionsV2?.(client);
  if (request.method === "sign_event") {
    const { kind } = request.event;
    if (kind === 24133) return { kind: "deny", reason: "reserved_kind" };
    // A request that requires a kind-specific display is unavailable until I2b.
    if (specificDisplay.has(kind)) return { kind: "deny", reason: "unsupported" };
    const granted =
      canGrantKind(kind) &&
      (permissions?.signKinds.includes(kind) === true ||
        permissions?.legacyKindRanges?.some(({ from, to }) => from <= kind && kind <= to) === true);
    return { kind: granted ? "allow" : "ask" };
  }
  if ("peer" in request)
    return {
      kind:
        permissions?.crypto.some(
          ({ method, peer }) => method === request.method && peer === request.peer,
        ) === true
          ? "allow"
          : "ask",
    };
  return { kind: "allow" };
}

export function validSelection(display: ApprovalDisplay, choice: SharedSelection): boolean {
  if (choice.action === "deny") return true;
  if (display.method === "connect")
    return choice.action === "once" && choice.template === "minimal";
  if ("template" in choice) return false;
  if (choice.action === "once") return true;
  if (display.method === "sign_event")
    return display.eventKind !== undefined && canGrantKind(display.eventKind);
  return (
    display.peer !== undefined &&
    (display.recipient === "self" || choice.peerWarningAccepted === true)
  );
}
