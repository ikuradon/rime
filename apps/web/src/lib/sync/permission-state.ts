import type { Permissions } from "../policy/index.ts";
import type { Narrowing, PermissionsV2, SessionApproval, Widening } from "./types.ts";
import type { State } from "./state.ts";

const emptyPermissions: Permissions = { methods: [], kinds: [] };

export interface ClientState {
  connected: boolean;
  connectionSeq: number;
  blocked: boolean;
  blockSeq: number;
  permissions: Permissions;
  permissionSeq: number;
  narrowingSeq?: number;
  targetedLogoutSeq?: number;
  untargetedNarrowingSeq?: number;
  permissionsV2?: PermissionsV2;
  clientMetadata?: SessionApproval["clientMetadata"];
}

export function lastNarrowing(client: ClientState): number {
  // Older checkpoints did not distinguish narrowing from other policy changes.
  return (
    client.narrowingSeq ??
    Math.max(client.connectionSeq, client.permissionSeq, client.blockSeq ?? 0)
  );
}

function clientOf(state: State, key: string): ClientState {
  let entry = state.clients.get(key);
  if (!entry) {
    entry = {
      connected: false,
      connectionSeq: 0,
      blocked: false,
      blockSeq: 0,
      permissions: emptyPermissions,
      permissionSeq: 0,
      narrowingSeq: 0,
    };
    state.clients.set(key, entry);
  }
  return entry;
}

/** `replaces`: a new connection takes the place of the old authority even when a later grant settled first. */
export function applyEffect(
  state: State,
  key: string,
  effect: Narrowing | Widening | SessionApproval["effect"],
  seq: number,
  replaces = false,
): void {
  const client = clientOf(state, key);
  client.narrowingSeq = lastNarrowing(client);
  if (
    effect.kind === "block" ||
    effect.kind === "logout" ||
    effect.kind === "revoke" ||
    effect.kind === "revoke_scope"
  ) {
    if (effect.kind === "logout" && effect.target !== undefined) {
      client.untargetedNarrowingSeq ??= client.narrowingSeq;
      client.targetedLogoutSeq = Math.max(client.targetedLogoutSeq ?? 0, seq);
    } else if (client.untargetedNarrowingSeq !== undefined) {
      client.untargetedNarrowingSeq = Math.max(client.untargetedNarrowingSeq, seq);
    }
    client.narrowingSeq = Math.max(client.narrowingSeq, seq);
  }
  const fresh = replaces && effect.kind === "connect" && seq > client.connectionSeq;
  const connect =
    effect.kind === "connect" || effect.kind === "reauthorize" || effect.kind === "unblock";
  if ((effect.kind === "block" || effect.kind === "unblock") && seq > (client.blockSeq ?? 0)) {
    client.blocked = effect.kind === "block";
    client.blockSeq = seq;
  }
  if (
    (connect || effect.kind === "logout" || effect.kind === "block") &&
    seq > client.connectionSeq
  ) {
    client.connectionSeq = seq;
    client.connected = connect;
  }
  if (
    seq > client.permissionSeq ||
    fresh ||
    (effect.kind === "grant" && "permissionsV2" in effect && seq > client.connectionSeq)
  ) {
    client.permissionSeq = Math.max(seq, client.permissionSeq);
    applyPermissions(client, effect);
  }
}

/**
 * A new connection that a later restriction overtook. The restriction stands, and the old authority does not
 * outlive the scope chosen for the new connection: only what both of them allow is left.
 */
export function keepCommon(client: ClientState, chosen: PermissionsV2, seq: number): void {
  if (!client.connected || seq <= client.connectionSeq) return;
  const { signKinds, crypto, legacyKindRanges = [] } = permissionsForShared(client);
  client.connectionSeq = seq;
  client.permissionsV2 = {
    signKinds: chosen.signKinds.filter(
      (kind) =>
        signKinds.includes(kind) ||
        legacyKindRanges.some(({ from, to }) => from <= kind && kind <= to),
    ),
    crypto: chosen.crypto.filter(({ method, peer }) =>
      crypto.some((item) => item.method === method && item.peer === peer),
    ),
  };
  client.permissions = legacyProjection(client.permissionsV2);
}

export function legacyProjection(permissions: PermissionsV2): Permissions {
  const kinds = [
    ...(permissions.legacyKindRanges ?? []),
    ...permissions.signKinds.map((kind) => ({ from: kind, to: kind })),
  ];
  return { methods: kinds.length === 0 ? [] : ["sign_event"], kinds };
}

export function permissionsForShared(client: ClientState): PermissionsV2 {
  return (
    client.permissionsV2 ?? {
      signKinds: [],
      crypto: [],
      ...(client.permissions.methods.includes("sign_event")
        ? { legacyKindRanges: client.permissions.kinds }
        : {}),
    }
  );
}

function mergePermissions(before: PermissionsV2, grant: PermissionsV2): PermissionsV2 {
  const crypto = new Map(
    [...before.crypto, ...grant.crypto].map((item) => [`${item.method}:${item.peer}`, item]),
  );
  return {
    ...before,
    signKinds: [...new Set([...before.signKinds, ...grant.signKinds])].toSorted((a, b) => a - b),
    crypto: [...crypto.keys()].toSorted().flatMap((key) => crypto.get(key) ?? []),
  };
}

function removeScope(
  current: PermissionsV2,
  scope: Extract<Narrowing, { kind: "revoke_scope" }>["scope"],
): PermissionsV2 {
  if ("method" in scope)
    return {
      ...current,
      crypto: current.crypto.filter(
        ({ method, peer }) => method !== scope.method || peer !== scope.peer,
      ),
    };
  if ("decryptAll" in scope) {
    const { decryptAll: _, ...rest } = current;
    return rest;
  }
  if (!("signKind" in scope)) return current;
  const { signKind } = scope;
  const ranges = current.legacyKindRanges?.flatMap(({ from, to }) => {
    if (signKind < from || signKind > to) return [{ from, to }];
    return [
      ...(from < signKind ? [{ from, to: signKind - 1 }] : []),
      ...(signKind < to ? [{ from: signKind + 1, to }] : []),
    ];
  });
  return {
    ...current,
    signKinds: current.signKinds.filter((kind) => kind !== signKind),
    ...(ranges === undefined ? {} : { legacyKindRanges: ranges }),
  };
}
function applyPermissions(
  client: ClientState,
  effect: Narrowing | Widening | SessionApproval["effect"],
): void {
  if ("permissions" in effect) {
    client.permissions = effect.permissions;
    delete client.permissionsV2;
  } else if ("permissionsV2" in effect) {
    const previous = permissionsForShared(client);
    client.permissionsV2 =
      effect.kind === "grant"
        ? mergePermissions(previous, effect.permissionsV2)
        : effect.permissionsV2;
    client.permissions = legacyProjection(client.permissionsV2);
  } else if (effect.kind === "revoke_scope") {
    const current = permissionsForShared(client);
    client.permissionsV2 = removeScope(current, effect.scope);
    client.permissions = legacyProjection(client.permissionsV2);
  } else if (effect.kind !== "grant") {
    client.permissions = emptyPermissions;
    delete client.permissionsV2;
  }
}
