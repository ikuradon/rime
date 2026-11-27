// Jobs (NIP-46 requests) (see `crates/rime-api/src/job.rs`).

import type { B64, Hex32, Hex64 } from "./encoding.ts";
import type { NostrEvent, UnsignedNostrEvent } from "./event.ts";
import type { SyncHead } from "./sync.ts";
/** Most relays one `prepare_relays` step may name (after normalization). */
export const MAX_PREPARE_RELAYS = 8;

/** `POST /v1/jobs/{job_id}/claim`. */
export interface JobClaimRequest {
  /** Replace this device's matching live lease and advance its fence. */
  restart?: LeaseRef;
  /** Fence of the shared approval wait to resume. Excludes `restart`. */
  approval_fence?: number;
}

export interface Lease {
  lease_id: Hex32;
  /** Increases with every lease on the job; only the current one is accepted. */
  fence: number;
  expires_at: number;
}

export interface LeaseRef {
  lease_id: Hex32;
  fence: number;
}

export interface Nip46Request {
  event: NostrEvent;
  relays: string[];
}

/** Answer to `JobClaimRequest`. */
export interface JobClaim {
  job_id: Hex32;
  lease: Lease;
  deadline: number;
  request: Nip46Request;
  signer_pair: Hex32;
  /** Server's ECDH partial (B) for the client's key. */
  signer_ecdh: B64;
  /** Server's nonce commitment for the response (B). */
  signer_commitment: B64;
  user_pair: Hex32;
  /** Exactly one of this and `progress.user_signature` is present. */
  user_commitment?: B64;
  /** Results earlier leases fixed; the new owner reuses them. */
  progress: JobProgress;
  /** Generation of the `(B, C)` client row at claim time (0 if none). */
  client_generation: number;
  /** Head of the account's permission log at claim time. */
  sync_head: number;
}

/** An A signature fixed for a job; the server saw only the id. */
export interface UserSignature {
  event_id: Hex32;
  sig: Hex64;
}

/** What a job has fixed, whichever lease did it. */
export interface JobProgress {
  /**
   * The A signature of this job's `sign_event`. Use it only if `event_id` equals the id
   * computed from the decrypted request and `sig` verifies under A.
   */
  user_signature?: UserSignature;
  /** The peer of this job's `ecdh_partial`. */
  ecdh_peer?: Hex32;
}

/** `POST /v1/jobs/{job_id}/steps`. */
export type JobStep =
  | { step: "bind_request"; lease: LeaseRef; request_key: Hex32; request_digest: Hex32 }
  | {
      step: "defer";
      lease: LeaseRef;
      expiry_response: UnsignedNostrEvent;
      device_commitment: B64;
      signature_share: B64;
    }
  | {
      step: "authorize";
      lease: LeaseRef;
      sync_head: SyncHead;
      member_version: number;
      valid_before?: number;
    }
  | { step: "renew_lease"; lease: LeaseRef }
  | { step: "ecdh_partial"; lease: LeaseRef; peer: Hex32 }
  /** `switch_relays`: subscribe first (at most `MAX_PREPARE_RELAYS`); announce only `ready`. */
  | { step: "prepare_relays"; lease: LeaseRef; relays: string[] }
  /**
   * Already answered by another job (same client, request id and digest, checked by the
   * device): publish that response again, close this job. The server checks its B and C.
   */
  | { step: "republish"; lease: LeaseRef; response_event_id: Hex32 }
  /** The server sees only the id; the A policy is the device's job. */
  | {
      step: "sign_user_event";
      lease: LeaseRef;
      event_id: Hex32;
      device_commitment: B64;
      signature_share: B64;
    };

/** Answer to a `JobStep`. */
export type JobStepReply =
  | { step: "request_bound"; owner_job_id: Hex32; replay_event_id?: Hex32 }
  | { step: "authorized" }
  | { step: "deferred"; approval: ApprovalWait }
  | { step: "renew_lease"; lease: Lease }
  | { step: "ecdh_partial"; partial: B64 }
  /** Only this step's candidates; `rejected` were refused by policy and never contacted. */
  | { step: "prepare_relays"; ready: string[]; failed: string[]; rejected: string[] }
  | { step: "sign_user_event"; signature: UserSignature }
  | { step: "republished"; event_id: Hex32 };

/** Session changes only the device can know (the server cannot read requests). */
export interface SessionUpdate {
  /**
   * New relay list (`switch_relays`): only relays from this job's `prepare_relays` `ready`
   * list; this response still goes to the request's relays.
   */
  relays?: string[];
  /**
   * Only on an approved `connect` answer: the job's client becomes known (in the same
   * transaction as the completion). Never together with `end`.
   */
  begin?: SessionBegin;
  end?: SessionEnd;
}

/**
 * `SessionUpdate.begin`: known only if the row still has this generation and is not blocked;
 * otherwise the completion is refused (`conflict`) and nothing is published.
 */
export interface SessionBegin {
  client_generation: number;
}

/** `POST /v1/outbound`: a device-started connection (`nostrconnect://`). */
export interface StartOutboundRequest {
  op_id: Hex32;
  account_id: Hex32;
  client_key: Hex32;
}

/** Answer to `StartOutboundRequest`: a job leased to this device for the first answer. */
export interface OutboundJob {
  job_id: Hex32;
  lease: Lease;
  deadline: number;
  signer_pair: Hex32;
  signer_ecdh: B64;
  signer_commitment: B64;
  client_generation: number;
  sync_head: number;
}

/** `logout`: permissions dropped before the ack, events still delivered. `block`: events dropped. */
export type SessionEnd = "logout" | "block";

/** `POST /v1/jobs/{job_id}/complete`. */
export interface JobCompletion {
  lease: LeaseRef;
  /** Kind 24133 from B to the client, content encrypted by the device. */
  response: UnsignedNostrEvent;
  device_commitment: B64;
  signature_share: B64;
  session?: SessionUpdate;
}

export interface JobCompleted {
  event_id: Hex32;
}

/** `POST /v1/jobs/{job_id}/release`. */
export interface JobRelease {
  lease: LeaseRef;
}

export type JobOutcomeState =
  | "open"
  | "awaiting_approval"
  | "completed"
  | "expired_with_response"
  | "closed";

export interface ApprovalWait {
  /** Fence of the lease that established this wait. */
  fence: number;
  /** Effective job deadline (Unix seconds). */
  deadline: number;
}

/** `GET /v1/jobs/{job_id}/outcome`: what became of a job, for a successor. */
export interface JobOutcome {
  job_id: Hex32;
  state: JobOutcomeState;
  lease_expires_at?: number;
  /** Present while awaiting approval or processing an approved job. */
  approval?: ApprovalWait;
  /** Effective approval deadline when the timeout response was selected. */
  approval_deadline?: number;
  /** Fence that produced the selected response, for encrypted history. */
  response_fence?: number;
  user_signature?: UserSignature;
  response_event_id?: Hex32;
  session_applied: boolean;
}
