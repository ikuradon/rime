import type { SyncHead } from "@rime/api-types";
import type { ClientRecord, Decision, Permissions } from "../policy/index.ts";
import type { BunkerGrant } from "./bunker.ts";
import type {
  ApprovalDisplay,
  ApprovalRecord,
  ApprovalSource,
  AppDataBinding,
  ClientMetadata,
  OnceSource,
  PolicyRecord,
  PolicyScope,
  SessionBinding,
  SessionTarget,
  SharedState,
} from "./shared-types.ts";

export interface RequestIdentity {
  client: string;
  requestId: string;
  requestHash: string;
  jobId: string;
}

export type CryptoMethod = "nip44_encrypt" | "nip44_decrypt" | "nip04_encrypt" | "nip04_decrypt";
export interface PermissionsV2 {
  signKinds: number[];
  legacyKindRanges?: Permissions["kinds"];
  crypto: { method: CryptoMethod; peer: string }[];
  /** DM の読み取り: どの相手とのやりとりも復号できる（暗号化と署名は含まない）。アプリの詳細の承認し直しだけが付ける。 */
  decryptAll?: true;
}

type EncodedPermissions = { permissions: Permissions } | { permissionsV2: PermissionsV2 };
export type Widening =
  | (({ kind: "connect" } | { kind: "grant" }) & EncodedPermissions)
  | { kind: "grant"; scope: PolicyScope };

export type Narrowing =
  | { kind: "logout"; target?: SessionTarget }
  | { kind: "block" }
  | { kind: "revoke" }
  | {
      kind: "revoke_scope";
      scope:
        | { signKind: number }
        | { method: CryptoMethod; peer: string }
        | { decryptAll: true }
        | PolicyScope;
    };

/** Correlates a settings approval with StartSessionRequest.op_id. */
export interface SessionApproval {
  kind: "approve_session";
  client: string;
  operationId: string;
  expectedGeneration: number;
  signerKey?: string;
  clientMetadata?: ClientMetadata | null;
  effect: { kind: "unblock" | "reauthorize" } & EncodedPermissions;
}

export type LogDecision =
  | ({
      kind: "decision";
      decision: Exclude<Decision, { kind: "ask" }>;
      effect?: Widening | Narrowing;
      consumeSecret?: string;
      approvalSource?: ApprovalSource;
      onceSource?: OnceSource;
      outbound?: { executionFence: number; jobDeadline: number };
      sessionBinding?: SessionBinding;
      autoSign?: { kind: number; reservedAt: number };
      appDataBinding?: AppDataBinding;
      clientMetadata?: SessionApproval["clientMetadata"];
    } & RequestIdentity)
  | ({ kind: "retry"; previousJobId: string } & RequestIdentity)
  | { kind: "confirm"; jobId: string; sessionGeneration?: number; activationId?: string }
  | { kind: "cancel"; jobId: string }
  | { kind: "restrict"; client: string; effect: Narrowing; operationId: string }
  | SessionApproval
  | {
      kind: "confirm_session";
      operationId: string;
      sessionGeneration?: number;
      activationId?: string;
    }
  | { kind: "cancel_session"; operationId: string };

export type LogRecord =
  | LogDecision
  | ApprovalRecord
  | PolicyRecord
  | { kind: "issue_secret"; secret: string; permissionsV2?: PermissionsV2; expiresAt?: number }
  | { kind: "cancel_secret"; secret: string };

export interface CurrentRequest {
  /** The original decision (which an inherited job must honor). */
  readonly original: Extract<LogDecision, { kind: "decision" }>;
  readonly currentJobId: string;
  readonly previousJobIds: readonly string[];
  readonly consumedSecret?: boolean;
}

export interface PermissionSnapshot {
  readonly head: SyncHead;
  readonly writeBlocked?: "update_required";
  /** Verified starting point to pass to pairing or kit creation. */
  readonly anchor: Uint8Array;
  readonly clients: ReadonlyMap<string, ClientRecord>;
  permissionsV2?(client: string): PermissionsV2 | undefined;
  readonly pending: ReadonlyMap<
    string,
    { readonly originSeq: number; readonly record: LogDecision; readonly version?: number }
  >;
  /** Unspent secrets of the legacy format (API 1), which carry no scope. API 2 refuses them. */
  readonly secrets: ReadonlySet<string>;
  /** The one bunker URI that can still be used, with the scope chosen before it was issued. */
  readonly bunker?: BunkerGrant;
  /** The connection that used this bunker secret, or that this job made, while the log still holds the evidence. */
  pairing?(by: { secret: string } | { jobId: string }): Pairing | undefined;
  readonly shared?: SharedState;
  readonly memberVersion?: number;
  readonly members?: readonly string[];
  /**
   * The latest published repair's H+1 this log crossed (R-c), as the latest repair ID that settings copies are bound
   * to (docs/i6-log-repair.md, 権限と一回性). Absent when this log has crossed no repair.
   */
  readonly repair?: SyncHead;
  /**
   * The anchor at `repair` (its head equals `repair`). A device seals it into new devices and kits when `repair` is after
   * its pairing anchor (docs/i6-log-repair.md). Absent when this log has crossed no repair, or crossed it before this
   * field was stored.
   */
  readonly repairAnchor?: Uint8Array;
  lastNarrowing?(client: string): number;
  /** Position of the last connection, logout or block in the verified log. */
  connectionSeq?(client: string): number;
  /** When each new connection of this app was approved that the log has not settled and that can still take effect. */
  waitingConnects?(client: string): readonly number[];
  /**
   * The verified entry at `head.seq + 1`, only when this log verified it as the strict successor of `head`
   * (the same position and hash as its parent). A conditional append made after `head` can land nowhere else.
   * Undefined when that entry is not held (pruned before the last checkpoint, read before parents were kept)
   * or when its parent is not `head`.
   */
  successorOf?(head: SyncHead): VerifiedSuccessor | undefined;
  /** The verified request and its current job at this snapshot's head. */
  currentRequest(
    client: string,
    requestId: string,
  ): (CurrentRequest & { readonly narrowed: boolean }) | undefined;
}

/** One use of a bunker URI, from the verified log. */
export interface Pairing {
  readonly client: string;
  readonly jobId: string;
  /** What the client was granted: the scope of the URI, narrowed by its own request. */
  readonly permissions: PermissionsV2;
  /** What the client says about itself. */
  readonly display?: ApprovalDisplay;
  readonly state: "pending" | "connected" | "ended";
}

export type VerifiedSuccessor =
  | { readonly kind: "record"; readonly seq: number; readonly record: LogRecord }
  | { readonly kind: "checkpoint"; readonly seq: number };

export type SyncUnavailable = {
  result: "unavailable";
  reason:
    | "verification"
    | "transport"
    | "storage"
    | "no_epoch_keys"
    | "update_required"
    | "revoked"
    /** 公開済みの復旧の範囲を正当と読んだ端末（登録し直す）。 */
    | "reregister";
};

export interface PermissionLogDiagnostic {
  readonly origin: string;
  readonly accountId: string;
  readonly protocol: 1 | 2;
  readonly reason: SyncUnavailable["reason"] | "protocol_mismatch";
  readonly at: number;
  readonly verifiedHead?: SyncHead;
}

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
  | {
      kind: "checkpoint";
      requests: readonly CurrentRequest[];
      records?: readonly LogRecord[];
      matchedTags: readonly string[];
    };

export type AppendResult =
  /**
   * `snapshot`: the log as it was read back to confirm the record. Only for the log of a worker's job (API 2), which can
   * judge its next step from it. Absent when this build may not write to that log.
   */
  | { result: "appended"; seq: number; snapshot?: PermissionSnapshot }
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
  /**
   * Whether this device still holds the log of `snapshot` as its newest verified one, and the job may still write. Asks
   * only the storage of this device, where the page or another worker may have saved a newer log. False also when that
   * cannot be told: a `catchUp` then gives the reason. Without this method no snapshot is used again.
   */
  holds?(snapshot: PermissionSnapshot): Promise<boolean>;
  diagnostic?(): PermissionLogDiagnostic | undefined;
  reconcileOutbound?(): Promise<void>;
  appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult>;
  appendApproval?(after: PermissionSnapshot, record: ApprovalRecord): Promise<AppendResult>;
  /** API 2 needs the scope, which makes every earlier secret invalid. The legacy API 1 record has none. */
  issueBunkerSecret(after: PermissionSnapshot, scope?: PermissionsV2): Promise<IssueSecretResult>;
  /** Shares its unique tag with the use of the secret, so only one of the two can be recorded. */
  cancelBunkerSecret?(after: PermissionSnapshot, secret: string): Promise<AppendResult>;
  rotateEpoch(memberVersion: number, recoveryGrant?: Uint8Array): Promise<RotateResult>;
}
