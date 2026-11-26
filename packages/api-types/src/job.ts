// Jobs (NIP-46 requests) (see `crates/rime-api/src/job.rs`).

import type { B64, Hex32 } from "./encoding.ts";
import type { NostrEvent, UnsignedNostrEvent } from "./event.ts";
/** Most relays one `prepare_relays` step may name (after normalization). */
export const MAX_PREPARE_RELAYS = 8;

/** `POST /v1/jobs/{job_id}/claim`. */
export type JobClaimRequest = Record<string, never>;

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
  /** Exactly one of this and `progress.user_event` is present. */
  user_commitment?: B64;
  /** Results earlier leases fixed; the new owner reuses them. */
  progress: JobProgress;
}

/** What a job has fixed, whichever lease did it. */
export interface JobProgress {
  /**
   * The A-signed event of this job's `sign_event`. Use it only if its id equals the id
   * recomputed from the decrypted request, its pubkey is A and its signature verifies.
   */
  user_event?: NostrEvent;
  /** The peer of this job's `ecdh_partial`. */
  ecdh_peer?: Hex32;
}

/** `POST /v1/jobs/{job_id}/steps`. */
export type JobStep =
  | { step: "renew_lease"; lease: LeaseRef }
  | { step: "ecdh_partial"; lease: LeaseRef; peer: Hex32 }
  /** `switch_relays`: subscribe first (at most `MAX_PREPARE_RELAYS`); announce only `ready`. */
  | { step: "prepare_relays"; lease: LeaseRef; relays: string[] }
  | {
      step: "sign_user_event";
      lease: LeaseRef;
      event: UnsignedNostrEvent;
      device_commitment: B64;
      signature_share: B64;
    };

/** Answer to a `JobStep`. */
export type JobStepReply =
  | { step: "renew_lease"; lease: Lease }
  | { step: "ecdh_partial"; partial: B64 }
  /** Only this step's candidates; `rejected` were refused by policy and never contacted. */
  | { step: "prepare_relays"; ready: string[]; failed: string[]; rejected: string[] }
  | { step: "sign_user_event"; event: NostrEvent };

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

/** Marker for `SessionUpdate.begin`: the client is the job's. */
export type SessionBegin = Record<string, never>;

/** `logout`: permissions dropped, events still delivered. `block`: events dropped. */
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
