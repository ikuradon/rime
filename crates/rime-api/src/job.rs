//! Jobs: one NIP-46 request (a kind 24133 event to B) that a device answers
//! together with the server.
//!
//! The server cannot read a request: it is NIP-44 encrypted to B, and B
//! exists only as 2-of-2 pairs. So every request goes to a device: the
//! server wakes devices with Web Push, one device claims the job (lease and
//! fence), decrypts the request with the server's ECDH partial, decides,
//! and answers; the server adds its signature shares and publishes the
//! response. See `docs/architecture.md`.

use serde::{Deserialize, Serialize};

use crate::{B64, Hex32, Hex64, NostrEvent, SyncHead, UnsignedNostrEvent};

/// Most relays one [`JobStep::PrepareRelays`] may name.
pub const MAX_PREPARE_RELAYS: usize = 8;

/// `POST /v1/jobs/{job_id}/claim`. The server knows the device's pairs from
/// its key.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobClaimRequest {
  /// Replace the caller's matching live lease with a fresh lease and fence.
  /// Omit to claim normally or retrieve the caller's existing lease.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub restart: Option<LeaseRef>,
  /// Fence of the shared approval wait to resume. Excludes `restart`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub approval_fence: Option<u64>,
}

/// A lease on a job, granted to one device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lease {
  /// This lease.
  pub lease_id: Hex32,
  /// Increases by one with every lease granted on the job. The server
  /// accepts a step only with the current fence.
  pub fence: u64,
  /// The lease ends here unless renewed ([`JobStep::RenewLease`]).
  pub expires_at: u64,
}

/// Which lease a step is sent under.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseRef {
  /// [`Lease::lease_id`].
  pub lease_id: Hex32,
  /// [`Lease::fence`].
  pub fence: u64,
}

/// The request as received from a relay.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Nip46Request {
  /// The client's kind 24133 event (signature checked by the server; the
  /// device checks it again).
  pub event: NostrEvent,
  /// Relays it arrived from (`wss://…`; the built-in relay included).
  pub relays: Vec<String>,
}

/// Answer to [`JobClaimRequest`]: the lease and everything the device needs
/// to decrypt the request and sign the response in one round trip. Fresh
/// nonce commitments for this lease only; the server deletes the nonces
/// when the lease ends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobClaim {
  /// The job.
  pub job_id: Hex32,
  /// The lease granted to this device.
  pub lease: Lease,
  /// After this the job is closed whatever the lease says.
  pub deadline: u64,
  /// The request.
  pub request: Nip46Request,
  /// This device's B pair.
  pub signer_pair: Hex32,
  /// `rime_core::ecdh::Partial` for the client's key (the event's
  /// `pubkey`) with the server's B share of `signer_pair`.
  pub signer_ecdh: B64,
  /// `rime_core::sign::Commitment` of the server for the response event
  /// (B).
  pub signer_commitment: B64,
  /// This device's A pair.
  pub user_pair: Hex32,
  /// `rime_core::sign::Commitment` of the server for one A signature
  /// (`sign_event`); unused otherwise. Absent when the job already has an A
  /// signature ([`JobProgress::user_signature`]).
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub user_commitment: Option<B64>,
  /// Results an earlier lease on this job already fixed. The new owner
  /// reuses them instead of producing them again.
  pub progress: JobProgress,
  /// Generation of the `(B, C)` client row at claim time (C = the request
  /// event's `pubkey`; 0 if there is no row). An approved `connect` answer
  /// echoes it in [`SessionBegin::client_generation`].
  pub client_generation: u64,
  /// Head of the account's permission log at claim time
  /// (`crate::SyncHead::seq`). A device whose local copy is behind fetches
  /// the missing records before deciding.
  pub sync_head: u64,
}

/// An A signature fixed for a job: the server saw only the event id.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserSignature {
  /// The event id the device asked to sign.
  pub event_id: Hex32,
  /// The BIP-340 signature under A (aggregated and verified by the
  /// server).
  pub sig: Hex64,
}

impl JobClaim {
  /// The A-signature state is exactly one of: not signed yet (a
  /// `user_commitment` to sign with) or signed (`progress.user_signature`,
  /// no commitment). The server checks this before sending a claim; a device
  /// refuses a claim that fails it.
  ///
  /// # Errors
  ///
  /// A static description of the inconsistency.
  pub fn check_consistent(&self) -> Result<(), &'static str> {
    match (&self.user_commitment, &self.progress.user_signature) {
      (Some(_), None) | (None, Some(_)) => Ok(()),
      (Some(_), Some(_)) => Err("a commitment for an event that is already signed"),
      (None, None) => Err("neither a commitment nor a signed event"),
    }
  }
}

/// What a job has already fixed, whichever lease did it. Fixed results
/// belong to the job, not to a lease: they are kept across leases, and the
/// server refuses a different result for the same step.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobProgress {
  /// The A signature of this job's `sign_event` (at most one per job). A
  /// new owner uses it only after checking it against its own decrypted
  /// request: the event id it computes from the request's event (with A as
  /// `pubkey`) equals `event_id`, and `sig` verifies under A for that id.
  /// If either check fails it does not use it (and answers with an error).
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub user_signature: Option<UserSignature>,
  /// The third party fixed by an earlier `ecdh_partial` (at most one per
  /// job); a new owner gets a fresh partial only for this peer.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub ecdh_peer: Option<Hex32>,
}

/// `POST /v1/jobs/{job_id}/steps`: work the device needs from the server
/// before it can answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub enum JobStep {
  /// Bind a decrypted request to its single response owner before acting.
  BindRequest {
    /// Current lease.
    lease: LeaseRef,
    /// Keyed digest of the request identity, stable across outer events.
    request_key: Hex32,
    /// Separately keyed digest of the validated request body.
    request_digest: Hex32,
  },
  /// Seal a signed timeout response, then end the lease and wait for approval.
  Defer {
    /// Current lease.
    lease: LeaseRef,
    /// Kind 24133 from B to C, with the encrypted timeout response.
    expiry_response: UnsignedNostrEvent,
    /// Device commitment for B on this lease.
    device_commitment: B64,
    /// Device signature share for the timeout response.
    signature_share: B64,
  },
  /// Bind the verified log head and membership to this lease before its next effect.
  Authorize {
    /// Current lease.
    lease: LeaseRef,
    /// Exact verified account log head.
    sync_head: SyncHead,
    /// Membership version of the verified epoch.
    member_version: u64,
    /// Exclusive upper bound in Unix seconds for effects using a recent approval.
    #[serde(
      default,
      skip_serializing_if = "Option::is_none",
      deserialize_with = "crate::encoding::no_null"
    )]
    valid_before: Option<u64>,
  },
  /// Extend the lease while actively processing.
  RenewLease {
    /// Current lease.
    lease: LeaseRef,
  },
  /// ECDH partial of the server's A share for `peer`
  /// (`nip44_encrypt`/`nip44_decrypt`/`nip04_*`). At most one peer per
  /// job.
  EcdhPartial {
    /// Current lease.
    lease: LeaseRef,
    /// The third party's public key, from the decrypted request.
    peer: Hex32,
  },
  /// `switch_relays`, before the device answers: subscribe on these
  /// relays and report which are ready. The device then announces only
  /// ready relays in [`SessionUpdate::relays`] (or `null`, keeping the
  /// current relays, if none is ready).
  PrepareRelays {
    /// Current lease.
    lease: LeaseRef,
    /// The relays the device would switch to: at most
    /// [`MAX_PREPARE_RELAYS`] after normalization and deduplication (more
    /// is `bad_request`, before any connection is started). Each must pass
    /// the server's relay policy (`docs/architecture.md` 4.4.6); the rest
    /// come back in `rejected` without being contacted.
    relays: Vec<String>,
  },
  /// The request was already answered by another job (the permission log
  /// holds its dedup tag and the device checked that the record names the
  /// same client, request id and request digest, `docs/architecture.md`
  /// 4.4.5): publish that stored response again on this job's relays and
  /// close this job. The server checks that the stored response is signed
  /// by this job's B and `p`-tagged to this job's client (else
  /// `bad_request`).
  Republish {
    /// Current lease.
    lease: LeaseRef,
    /// The earlier response, by id.
    response_event_id: Hex32,
  },
  /// `sign_event` with A: the device's commitment and signature share
  /// against [`JobClaim::user_commitment`]. At most once per job. The
  /// server sees **only the event id**: it cannot recompute it or check the
  /// event, so the A policy (no kind 24133, the user's permissions) is the
  /// device's job. The server signs the id only under this job's lease
  /// (`docs/architecture.md` 2.2).
  SignUserEvent {
    /// Current lease.
    lease: LeaseRef,
    /// The id of the event to sign (pubkey A), computed by the device.
    event_id: Hex32,
    /// `rime_core::sign::Commitment` of the device.
    device_commitment: B64,
    /// `rime_core::sign::SignatureShare` of the device.
    signature_share: B64,
  },
}

/// Answer to a [`JobStep`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub enum JobStepReply {
  /// Ownership of the request, or the only response a follower can republish.
  RequestBound {
    /// The job that chooses the response for this request identity.
    owner_job_id: Hex32,
    /// Previously selected event, available to a follower for gated republication.
    #[serde(
      default,
      skip_serializing_if = "Option::is_none",
      deserialize_with = "crate::encoding::no_null"
    )]
    replay_event_id: Option<Hex32>,
  },
  /// The head is bound to the lease. The next operation checks it again.
  Authorized {},
  /// The shared approval wait is established and the lease has ended.
  Deferred {
    /// The wait established by the step.
    approval: ApprovalWait,
  },
  /// The renewed lease (same id and fence, later expiry).
  RenewLease {
    /// The lease.
    lease: Lease,
  },
  /// Subscriptions in place (`EOSE` received) and not, after at most 10
  /// seconds.
  PrepareRelays {
    /// Subscribed (normalized URLs); the only relays the answer may
    /// announce. Only this step's candidates are reported: relays the key
    /// already watches for other sessions stay subscribed either way.
    ready: Vec<String>,
    /// Allowed but not subscribed in time; this step's tentative watch on
    /// them is dropped.
    failed: Vec<String>,
    /// Refused by the relay policy (not `wss`, not on the allow list,
    /// resolves to a non-public address, ...); never contacted.
    rejected: Vec<String>,
  },
  /// The partial.
  EcdhPartial {
    /// `rime_core::ecdh::Partial` (with its DLEQ proof).
    partial: B64,
  },
  /// The signature (the server aggregated and verified it under A for the
  /// id).
  SignUserEvent {
    /// The id and the signature.
    signature: UserSignature,
  },
  /// The earlier response was published again; the job is closed.
  Republished {
    /// The response's id.
    event_id: Hex32,
  },
}

/// Changes to the client session the device decided on (the server cannot
/// read requests, so it learns them only from here). They apply to the
/// client that sent this job's request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionUpdate {
  /// The new relay list this response announces (`switch_relays`
  /// answered with a list). Every entry must be in the `ready` list of
  /// this job's [`JobStep::PrepareRelays`] (else `bad_request`), so the
  /// subscriptions are already in place. The server publishes this
  /// response on the relays the request came through (where the client is
  /// waiting) and uses the new list from then on.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub relays: Option<Vec<String>>,
  /// This response approves the request's `connect`: the server records the
  /// job's client (the request event's `pubkey`) as known for the job's B,
  /// in the same transaction that completes the job. Sent only when the
  /// user (or the device's policy) approved the connection; an error
  /// answer, or an answer to any other method, never carries it. With
  /// `end` in the same update, `bad_request`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub begin: Option<SessionBegin>,
  /// The session ends with this response.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub end: Option<SessionEnd>,
}

impl SessionUpdate {
  /// `begin` and `end` exclude each other (the server refuses both with
  /// `bad_request`).
  ///
  /// # Errors
  ///
  /// A static description of the inconsistency.
  pub fn check_consistent(&self) -> Result<(), &'static str> {
    if self.begin.is_some() && self.end.is_some() {
      Err("a session cannot begin and end in one answer")
    } else {
      Ok(())
    }
  }
}

/// [`SessionUpdate::begin`]: the client is the job's, so there is nothing to
/// name; the generation guards against a stale approval.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionBegin {
  /// [`JobClaim::client_generation`] (or [`OutboundJob::client_generation`])
  /// of the job. The server makes the client known only if the row still
  /// has this generation and is not `blocked`; otherwise the completion is
  /// refused with `conflict` and **nothing is published** (no success ack
  /// for a connection that was blocked or changed meanwhile): the device
  /// records the abort in the permission log and answers with an error.
  pub client_generation: u64,
}

/// `POST /v1/outbound`: start a connection from the device's side
/// (`nostrconnect://`): there is no request yet, so the device asks for a
/// job of its own to send the first, B-signed `connect` answer to C. Then
/// it runs `prepare_relays` (the URI's relays) and `complete` (with
/// `session.begin` and `session.relays`) on that job as usual.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartOutboundRequest {
  /// Operation id (same rules as [`crate::CreateAccountRequest::op_id`]).
  pub op_id: Hex32,
  /// The device's account; anything else is `forbidden`.
  pub account_id: Hex32,
  /// The client's public key (C) from the `nostrconnect://` URI.
  pub client_key: Hex32,
}

/// Answer to [`StartOutboundRequest`]: a job leased to this device, with
/// what it needs to encrypt to C and sign as B.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutboundJob {
  /// The job.
  pub job_id: Hex32,
  /// The lease (only this device; nobody else is pushed).
  pub lease: Lease,
  /// After this the job is closed.
  pub deadline: u64,
  /// This device's B pair.
  pub signer_pair: Hex32,
  /// `rime_core::ecdh::Partial` for C with the server's B share.
  pub signer_ecdh: B64,
  /// `rime_core::sign::Commitment` of the server for the answer (B).
  pub signer_commitment: B64,
  /// Generation of the `(B, C)` row (0 if none).
  pub client_generation: u64,
  /// Head of the account's permission log.
  pub sync_head: u64,
}

/// How a session ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionEnd {
  /// `logout`: the client's permissions were dropped **before** this
  /// answer (the device records the logout in the permission log first,
  /// then acks). The server keeps delivering the client's events (a later
  /// `connect` must still reach a device) and forgets its relay list.
  Logout,
  /// The user blocked the client: the server drops its events from now on,
  /// until a device lifts the block.
  Block,
}

/// `POST /v1/jobs/{job_id}/complete`: the response event (content already
/// NIP-44 encrypted by the device) with the device's B signature share. An
/// error answer (denied, unsupported) is a response too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobCompletion {
  /// Current lease.
  pub lease: LeaseRef,
  /// Kind 24133 from B to the client.
  pub response: UnsignedNostrEvent,
  /// `rime_core::sign::Commitment` of the device.
  pub device_commitment: B64,
  /// `rime_core::sign::SignatureShare` of the device (B).
  pub signature_share: B64,
  /// Session changes, if any.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub session: Option<SessionUpdate>,
}

/// Answer to [`JobCompletion`]. The server publishes asynchronously.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobCompleted {
  /// Id of the published response.
  pub event_id: Hex32,
}

/// `POST /v1/jobs/{job_id}/release`: give the job back without answering
/// (this device cannot handle it; another device may claim it).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobRelease {
  /// Current lease.
  pub lease: LeaseRef,
}

/// What became of a job, whichever device ran it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobOutcomeState {
  /// Not closed; `lease_expires_at` says whether someone holds it.
  Open,
  /// Waiting for a user decision on any eligible device; no lease is live.
  AwaitingApproval,
  /// Completed: `response_event_id` is the answer.
  Completed,
  /// The approval deadline selected the pre-signed error in `response_event_id`.
  ExpiredWithResponse,
  /// Closed without an answer (deadline, released by everyone).
  Closed,
}

/// Server metadata about a job awaiting a user decision.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalWait {
  /// Fence of the lease that established this wait.
  pub fence: u64,
  /// Effective job deadline (Unix seconds).
  pub deadline: u64,
}

/// `GET /v1/jobs/{job_id}/outcome`, by an active device of the job's
/// account: the server's record of a job, so that a device that finds a
/// decision of another job in the permission log can continue, reuse its
/// result or wait (`docs/architecture.md` 4.4.5).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobOutcome {
  /// The job.
  pub job_id: Hex32,
  /// Its state.
  pub state: JobOutcomeState,
  /// The current lease's expiry, while `open` and leased.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub lease_expires_at: Option<u64>,
  /// Present while waiting for approval or processing an approved job.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub approval: Option<ApprovalWait>,
  /// Effective approval deadline, retained in `expired_with_response`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub approval_deadline: Option<u64>,
  /// Fence that produced the selected response, for encrypted history.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub response_fence: Option<u64>,
  /// The A signature fixed for it, if any (a successor job may use it
  /// after checking the id against its own request).
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub user_signature: Option<UserSignature>,
  /// The selected response, once `completed` or `expired_with_response`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub response_event_id: Option<Hex32>,
  /// Whether its `session` change was applied to the client row
  /// (`begin` with a matching generation, or `end`).
  pub session_applied: bool,
}
