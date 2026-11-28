import { isRecord } from "../api/error.ts";
import type { AppDataBinding, PolicyScope, PolicyState } from "./shared-types.ts";
import { hex, only } from "./shared-wire.ts";
import type { DecisionRecord, PendingDecision } from "./state.ts";
import type { LogDecision, Narrowing, SessionApproval, Widening } from "./types.ts";
import { invariant } from "./wire.ts";

function strictUrl(raw: unknown, schemes: RegExp): URL | null {
  if (typeof raw !== "string" || /[\p{Cc}\p{Cf}\p{Cs}\s#\\]/u.test(raw)) return null;
  const authority = schemes.exec(raw)?.[1];
  if (authority === undefined || authority.includes("@")) return null;
  const url = URL.parse(raw);
  return url === null || !url.hostname || url.port === "0" ? null : url;
}

export function normalizeRelayUrl(raw: unknown): string | null {
  const url = strictUrl(raw, /^wss:\/\/([^/?#]+)/iu);
  if (url === null) return null;
  url.hostname = url.hostname.replace(/\.$/u, "");
  return url.origin + url.pathname.replace(/\/+$/u, "") + query(url);
}

export function normalizeHttpUrl(raw: unknown): URL | null {
  const url = strictUrl(raw, /^https?:\/\/([^/?#]+)/iu);
  if (url !== null) url.hostname = url.hostname.replace(/\.$/u, "");
  return url;
}

export function query(url: URL): string {
  return url.search || (url.href.includes("?") ? "?" : "");
}

export function httpHost(url: URL): string {
  return `${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;
}

export function relayHttpUrl(raw: string, protocol: string): string | null {
  const relay = normalizeRelayUrl(raw);
  return relay === null ? null : relay.replace(/^wss:/u, protocol);
}

export function validAppData(d: unknown): d is string {
  return (
    typeof d === "string" &&
    d !== "" &&
    d.isWellFormed() &&
    new TextEncoder().encode(d).length <= 256
  );
}

export function isScope(value: unknown): value is PolicyScope {
  if (!isRecord(value)) return false;
  const { relayUrl, httpHost: host, zap, appData } = value;
  if (typeof relayUrl === "string")
    return only(value, "relayUrl") && normalizeRelayUrl(relayUrl) === relayUrl;
  if (typeof host === "string") {
    const parsed = normalizeHttpUrl(`https://${host}`);
    return only(value, "httpHost") && parsed !== null && httpHost(parsed) === host;
  }
  if (zap === true) return only(value, "zap");
  return (
    only(value, "appData") &&
    isRecord(appData) &&
    only(appData, "userKey d") &&
    hex(appData["userKey"]) &&
    validAppData(appData["d"])
  );
}

export function isAppDataBinding(value: unknown): value is AppDataBinding {
  return (
    isRecord(value) &&
    only(value, "userKey d eventId") &&
    hex(value["userKey"]) &&
    validAppData(value["d"]) &&
    hex(value["eventId"])
  );
}

export function scopeKey(scope: PolicyScope): string {
  if ("relayUrl" in scope) return JSON.stringify(["relayUrl", scope.relayUrl]);
  if ("httpHost" in scope) return JSON.stringify(["httpHost", scope.httpHost]);
  if ("appData" in scope) return appDataKey(scope.appData);
  return '["zap"]';
}

export function appDataKey({ userKey, d }: { userKey: string; d: string }): string {
  return JSON.stringify(["appData", userKey, d]);
}

export const maxScopes = 64;
export const maxAppData = 1024;
export const scopeCheckpointBudget = 1024 * 1024;

export function scopeCheckpoint(policy: PolicyState) {
  return {
    scopes: [...policy.scopes]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([client, entries]) => [
        client,
        [...entries.keys()].toSorted().map((key) => entries.get(key)),
      ]),
    appData: [...policy.appData]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([, binding]) => binding),
  };
}

export function isWithinScopeBudget(policy: PolicyState): boolean {
  return (
    new TextEncoder().encode(JSON.stringify(scopeCheckpoint(policy))).length <=
    scopeCheckpointBudget
  );
}

export function policyScopeOf(
  effect: Narrowing | Widening | SessionApproval["effect"] | undefined,
): string | undefined {
  return effect !== undefined && "scope" in effect && isScope(effect.scope)
    ? scopeKey(effect.scope)
    : undefined;
}

export function isProvisional(record: DecisionRecord): boolean {
  return (
    record.effect?.kind === "connect" ||
    record.effect?.kind === "grant" ||
    record.appDataBinding !== undefined
  );
}

function grantScope(policy: PolicyState, client: string, scope: PolicyScope) {
  const scopes = policy.scopes.get(client) ?? new Map<string, PolicyScope>();
  scopes.set(scopeKey(scope), scope);
  policy.scopes.set(client, scopes);
  return scopes.size <= maxScopes;
}

function decisionScope(record: DecisionRecord): PolicyScope | undefined {
  const effect = record.effect;
  return effect?.kind === "grant" && "scope" in effect ? effect.scope : undefined;
}

/** Includes outstanding grants so two concurrent requests cannot commit beyond the limit. */
export function availableScopeDecision(
  policy: PolicyState,
  pending: Iterable<{ readonly record: LogDecision }>,
  client: string,
  scope: PolicyScope | undefined,
  binding: AppDataBinding | undefined,
  job: string,
): boolean {
  const draft = structuredClone(policy);
  if (binding !== undefined) {
    const key = appDataKey(binding);
    if (draft.appData.has(key) || draft.appData.size >= maxAppData) return false;
    draft.appData.set(key, { ...binding, client, pendingJob: job });
  }
  for (const { record } of pending) {
    if (record.kind !== "decision") continue;
    const grant = decisionScope(record);
    if (grant !== undefined && !grantScope(draft, record.client, grant)) return false;
  }
  return (scope === undefined || grantScope(draft, client, scope)) && isWithinScopeBudget(draft);
}

export function applyScopeDecision(
  policy: PolicyState,
  pending: Iterable<PendingDecision>,
  record: DecisionRecord,
): void {
  const scope = decisionScope(record);
  const binding = record.appDataBinding;
  if (scope !== undefined && "appData" in scope && binding === undefined) {
    const owner = policy.appData.get(appDataKey(scope.appData));
    invariant(owner?.client === record.client && owner.pendingJob === undefined);
  }
  invariant(availableScopeDecision(policy, pending, record.client, scope, binding, record.jobId));
  if (binding !== undefined)
    policy.appData.set(appDataKey(binding), {
      ...binding,
      client: record.client,
      pendingJob: record.jobId,
    });
}

export function finishScopeDecision(
  policy: PolicyState,
  record: DecisionRecord,
  success: boolean,
  applies: boolean,
): void {
  const binding = record.appDataBinding;
  if (binding !== undefined) {
    const key = appDataKey(binding);
    invariant(policy.appData.get(key)?.pendingJob === record.jobId);
    if (success) policy.appData.set(key, { ...binding, client: record.client });
    else policy.appData.delete(key);
  }
  const scope = decisionScope(record);
  if (applies && scope !== undefined) invariant(grantScope(policy, record.client, scope));
}

export function assertScopeReservations(
  policy: PolicyState | undefined,
  pending: ReadonlyMap<string, PendingDecision>,
): void {
  for (const [id, { record }] of pending) {
    if (record.kind !== "decision" || record.appDataBinding === undefined) continue;
    const row = policy?.appData.get(appDataKey(record.appDataBinding));
    invariant(
      row?.pendingJob === id &&
        row.client === record.client &&
        row.eventId === record.appDataBinding.eventId,
    );
  }
  for (const row of policy?.appData.values() ?? []) {
    if (row.pendingJob === undefined) continue;
    const record = pending.get(row.pendingJob)?.record;
    invariant(
      record?.kind === "decision" &&
        record.appDataBinding !== undefined &&
        appDataKey(record.appDataBinding) === appDataKey(row),
    );
  }
}
