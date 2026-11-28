import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { isRecord } from "../api/error.ts";
import type {
  ActiveSession,
  LogPosition,
  PolicyRecord,
  PolicyState,
  SessionTarget,
} from "./shared-types.ts";
import { hex, only, u64 } from "./shared-wire.ts";
import type { EpochKeys } from "./wasm.ts";
import { invariant } from "./wire.ts";

export function emptyPolicyState(): PolicyState {
  return {
    active: new Map(),
    ended: new Map(),
    logout: new Map(),
    autoSign: new Map(),
    autoSignHighWater: 0,
    scopes: new Map(),
    appData: new Map(),
    audit: new Map(),
    gaps: [],
    cursor: 0,
  };
}

export function isPolicyRecord(
  x: Record<string, unknown>,
): x is Record<string, unknown> & PolicyRecord {
  switch (x["kind"]) {
    case "logout_settled":
      return (
        only(x, "kind operationId result") &&
        hex(x["operationId"]) &&
        (x["result"] === "ended" || x["result"] === "superseded")
      );
    case "security_cursor":
      return only(x, "kind throughCursor") && u64(x["throughCursor"]);
    case "security_gap":
      return (
        only(x, "kind fromCursor throughCursor reason") &&
        u64(x["fromCursor"]) &&
        x["fromCursor"] > 0 &&
        u64(x["throughCursor"]) &&
        x["throughCursor"] >= x["fromCursor"] &&
        (x["reason"] === "retention" || x["reason"] === "unresolved_restore")
      );
    case "security_event": {
      const { source, event, occurredAt } = x;
      return (
        only(x, "kind source event occurredAt") &&
        u64(occurredAt) &&
        isRecord(source) &&
        only(source, "sourceId cursor") &&
        hex(source["sourceId"]) &&
        u64(source["cursor"]) &&
        source["cursor"] > 0 &&
        isRecord(event) &&
        only(event, "kind actor target") &&
        (event["actor"] === null || hex(event["actor"])) &&
        hex(event["target"]) &&
        typeof event["kind"] === "string" &&
        ["device_added", "device_revoked", "key_imported", "transfer_in", "transfer_out"].includes(
          event["kind"],
        )
      );
    }
    default:
      return false;
  }
}

export function applyPolicyRecord(
  state: PolicyState,
  record: PolicyRecord,
  position: LogPosition,
): void {
  switch (record.kind) {
    case "logout_settled":
      invariant(state.logout.delete(record.operationId));
      break;
    case "security_cursor":
      state.cursor = Math.max(state.cursor, record.throughCursor);
      break;
    case "security_gap":
      invariant(
        !state.gaps.some(
          (gap) =>
            gap.fromCursor === record.fromCursor && gap.throughCursor === record.throughCursor,
        ),
      );
      state.gaps.push(record);
      break;
    case "security_event":
      invariant(!state.audit.has(record.source.sourceId));
      state.audit.set(record.source.sourceId, { record, ...position });
      break;
  }
}

export function targetMatches(active: ActiveSession, target: SessionTarget): boolean {
  return (
    active.signerKey === target.signerKey &&
    active.sessionGeneration === target.sessionGeneration &&
    (target.kind === "legacy_row" || active.activationId === target.activationId)
  );
}

export function sessionKey(signerKey: string, client: string): string {
  return `${signerKey}:${client}`;
}

export function endSession(
  policy: PolicyState,
  client: string,
  target: SessionTarget,
  originSeq: number,
): boolean {
  const key = sessionKey(target.signerKey, client);
  const ended =
    policy.ended.get(key) ?? new Map<number, { target: SessionTarget; originSeq: number }>();
  const earlier = ended.get(target.sessionGeneration);
  if (earlier === undefined || originSeq > earlier.originSeq)
    ended.set(target.sessionGeneration, { target, originSeq });
  policy.ended.set(key, ended);
  const active = policy.active.get(key);
  if (active === undefined) return target.kind === "legacy_row";
  if (!targetMatches(active, target)) return false;
  policy.active.delete(key);
  return true;
}

export function securitySourceId(
  account: string,
  kind: Extract<PolicyRecord, { kind: "security_event" }>["event"]["kind"],
  operation: string,
): string {
  const identity =
    kind === "transfer_in"
      ? [operation, "in"]
      : kind === "transfer_out"
        ? [operation, "out"]
        : operation;
  return bytesToHex(
    sha256(
      new TextEncoder().encode(JSON.stringify(["rime/security-event/v1", account, kind, identity])),
    ),
  );
}

export function counterBytes(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

export function policyTags(keys: EpochKeys, record: PolicyRecord): string[] {
  switch (record.kind) {
    case "logout_settled":
      return [keys.uniqueTag("client-logout-settled", [hexToBytes(record.operationId)])];
    case "security_event":
      return [keys.uniqueTag("security-event", [hexToBytes(record.source.sourceId)])];
    case "security_gap":
      return [
        keys.uniqueTag("security-gap", [
          counterBytes(record.fromCursor),
          counterBytes(record.throughCursor),
        ]),
      ];
    case "security_cursor":
      return [keys.uniqueTag("security-cursor", [counterBytes(record.throughCursor)])];
    default:
      throw new Error("unknown policy record");
  }
}
