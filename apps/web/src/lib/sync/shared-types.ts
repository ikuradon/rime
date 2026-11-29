import type { RequestIdentity } from "./types.ts";

export type ActiveSession = {
  kind: "active";
  signerKey: string;
  client: string;
  sessionGeneration: number;
  activationId: string;
};

export type SessionBinding =
  | ActiveSession
  | { kind: "begin"; signerKey: string; client: string; baseGeneration: number };

export interface ApprovalSource {
  jobId: string;
  approvalFence: number;
  pendingSeq: number;
  pendingAuthor: string;
  choiceSeq: number;
  choiceAuthor: string;
  sessionBinding?: SessionBinding;
}

export interface OnceSource extends ApprovalSource {
  expiresAt: number;
  authorizedSession?: ActiveSession;
}

export interface ClientMetadata {
  name: string | null;
  host: string | null;
}

export type PolicyScope =
  | { relayUrl: string }
  | { httpHost: string }
  | { zap: true }
  | { appData: { userKey: string; d: string } };

export interface AppDataBinding {
  userKey: string;
  d: string;
  eventId: string;
}

export type SignDetail =
  | { type: "vanish"; relays: string[] }
  | { type: "relay"; url: string }
  | { type: "http"; url: string; method: string }
  | { type: "blossom"; operation: string; expiration: number; servers: string[] }
  | { type: "zap"; amount: string | null; peer: string }
  | { type: "appData"; d: string; conflict?: true };

export interface ApprovalDisplay {
  appName: string;
  method: string;
  eventKind?: number;
  summary?: string;
  peer?: string;
  recipient?: "self" | "other";
  requestedPermissions?: string;
  clientMetadata?: ClientMetadata | null;
  signDetail?: SignDetail;
  signingEventId?: string;
  burst?: true;
  scope?: PolicyScope;
}

export type ApprovalPending = RequestIdentity & {
  kind: "approval_pending";
  approvalFence: number;
  display: ApprovalDisplay;
  displayHash: string;
  expiryResponseEventId: string;
  validUntilMax: number;
  sessionBinding?: SessionBinding;
};

export type ApprovalChoice = RequestIdentity & {
  kind: "approval_choice";
  approvalFence: number;
  displayHash: string;
  pendingSeq: number;
  pendingAuthor: string;
  action: "once" | "always" | "deny";
  template?: "minimal" | "basic" | "broad";
  peerWarningAccepted?: true;
  scope?: PolicyScope;
  sessionBinding?: SessionBinding;
};

export interface ApprovalOnce extends OnceSource {
  kind: "approval_once";
  client: string;
  signerKey: string;
  userKey: string;
  method: string;
  paramsHash: string;
  clientGenerationAtClaim: number;
}

export interface HistoryCandidate {
  kind: "job_history";
  jobId: string;
  executionFence: number;
  responseEventId: string;
  jobDeadline: number;
  client: string;
  display: ApprovalDisplay;
  mode: "automatic" | "manual" | "replay";
  result: "ok" | "denied" | "error";
}

export type SessionTarget =
  | Omit<ActiveSession, "client">
  | { kind: "legacy_row"; signerKey: string; sessionGeneration: number };

export type ApprovalRecord = ApprovalPending | ApprovalChoice | ApprovalOnce | HistoryCandidate;

export type SecurityEventKind =
  | "device_added"
  | "device_revoked"
  | "key_imported"
  | "transfer_in"
  | "transfer_out";
export type PolicyRecord =
  | { kind: "logout_settled"; operationId: string; result: "ended" | "superseded" }
  | {
      kind: "security_event";
      source: { sourceId: string; cursor: number };
      event: { kind: SecurityEventKind; actor: string | null; target: string };
      occurredAt: number;
    }
  | {
      kind: "security_gap";
      fromCursor: number;
      throughCursor: number;
      reason: "retention" | "unresolved_restore";
    }
  | { kind: "security_cursor"; throughCursor: number };

export interface LogPosition {
  originSeq: number;
  author: string;
  createdAt: number;
}

export type Positioned<T> = LogPosition & { record: T };

export interface ConfirmedHistory extends Positioned<HistoryCandidate | ApprovalPending> {
  sessionApplied: boolean;
  occurredAt: number;
}

export interface SharedState {
  pendingApprovals: Map<string, Positioned<ApprovalPending>>;
  choices: Map<string, Positioned<ApprovalChoice>>;
  once: Map<string, Positioned<ApprovalOnce>>;
  historyCandidates: Map<string, Positioned<HistoryCandidate>>;
  history: Map<string, ConfirmedHistory>;
  unreconciled?: Set<string>;
  policy?: PolicyState;
}

export interface PendingLogout {
  client: string;
  target: SessionTarget;
  originSeq: number;
}

export interface PolicyState {
  active: Map<string, ActiveSession>;
  ended: Map<string, Map<number, { target: SessionTarget; originSeq: number }>>;
  logout: Map<string, PendingLogout>;
  autoSign: Map<string, { client: string; eventKind: number; reservedAt: number }>;
  autoSignHighWater: number;
  scopes: Map<string, Map<string, PolicyScope>>;
  appData: Map<string, AppDataBinding & { client: string; pendingJob?: string }>;
  audit: Map<string, Positioned<Extract<PolicyRecord, { kind: "security_event" }>>>;
  gaps: Extract<PolicyRecord, { kind: "security_gap" }>[];
  cursor: number;
}
