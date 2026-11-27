import type { SyncHead } from "@rime/api-types";
import type { ClientRecord, Decision, Permissions } from "../policy/index.ts";

export interface RequestIdentity {
  client: string;
  requestId: string;
  requestHash: string;
  jobId: string;
}

export type Widening =
  | { kind: "connect"; permissions: Permissions }
  | { kind: "grant"; permissions: Permissions };

export type Narrowing = { kind: "logout" } | { kind: "block" } | { kind: "revoke" };

/** Correlates a settings approval with StartSessionRequest.op_id. */
export interface SessionApproval {
  kind: "approve_session";
  client: string;
  operationId: string;
  expectedGeneration: number;
  effect: { kind: "unblock" | "reauthorize"; permissions: Permissions };
}

export type LogDecision =
  | ({
      kind: "decision";
      decision: Exclude<Decision, { kind: "ask" }>;
      effect?: Widening | Narrowing;
      consumeSecret?: string;
    } & RequestIdentity)
  | ({ kind: "retry"; previousJobId: string } & RequestIdentity)
  | { kind: "confirm" | "cancel"; jobId: string }
  | { kind: "restrict"; client: string; effect: Narrowing; operationId: string }
  | SessionApproval
  | { kind: "confirm_session" | "cancel_session"; operationId: string };

export type LogRecord = LogDecision | { kind: "issue_secret"; secret: string };

export interface CurrentRequest {
  /** The original decision (which an inherited job must honor). */
  readonly original: Extract<LogDecision, { kind: "decision" }>;
  readonly currentJobId: string;
  readonly previousJobIds: readonly string[];
}

export interface PermissionSnapshot {
  readonly head: SyncHead;
  /** Verified starting point to pass to pairing or kit creation. */
  readonly anchor: Uint8Array;
  readonly clients: ReadonlyMap<string, ClientRecord>;
  readonly pending: ReadonlyMap<
    string,
    { readonly originSeq: number; readonly record: LogDecision }
  >;
  readonly secrets: ReadonlySet<string>;
  /** The verified request and its current job at this snapshot's head. */
  currentRequest(
    client: string,
    requestId: string,
  ): (CurrentRequest & { readonly narrowed: boolean }) | undefined;
}

export type SyncUnavailable = {
  result: "unavailable";
  reason:
    | "verification"
    | "transport"
    | "storage"
    | "no_epoch_keys"
    | "update_required"
    | "revoked";
};

export type InvalidRequest = {
  result: "invalid_request";
  reason: "snapshot" | "decision" | "size" | "minimum_seq" | "member_version" | "recovery_grant";
};

export type CatchUpResult =
  | { result: "current"; snapshot: PermissionSnapshot }
  | InvalidRequest
  | SyncUnavailable;

export type Collision =
  | { kind: "record"; record: LogRecord; matchedTags: readonly string[] }
  | { kind: "checkpoint"; requests: readonly CurrentRequest[]; matchedTags: readonly string[] };

export type AppendResult =
  | { result: "appended"; seq: number }
  | { result: "behind"; head: number }
  | { result: "tag_taken"; seq: number; collision: Collision }
  | { result: "rotation_required"; member_version: number }
  | { result: "invalid_secret" }
  | InvalidRequest
  | SyncUnavailable;

export type IssueSecretResult =
  | { result: "appended"; seq: number; secret: string }
  | Exclude<AppendResult, { result: "appended" }>;

export type RotateResult =
  | { result: "published"; head: SyncHead }
  | {
      result: "conflict";
      reason: "already_current" | "server_conflict" | "local_candidate_changed" | "staging_reset";
    }
  | InvalidRequest
  | SyncUnavailable;

/** An append must use the exact head at which its decision was made. */
export interface PermissionLog {
  catchUp(minimumSeq?: number): Promise<CatchUpResult>;
  appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult>;
  issueBunkerSecret(after: PermissionSnapshot): Promise<IssueSecretResult>;
  rotateEpoch(memberVersion: number, recoveryGrant?: Uint8Array): Promise<RotateResult>;
}
