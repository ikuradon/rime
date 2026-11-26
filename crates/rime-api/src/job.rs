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

use crate::{B64, Hex32, NostrEvent, UnsignedNostrEvent};

/// `POST /v1/jobs/{job_id}/claim`. No fields: the server knows the device's
/// pairs from its key.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JobClaimRequest {}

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
  /// (`sign_event`); unused otherwise.
  pub user_commitment: B64,
}

/// `POST /v1/jobs/{job_id}/steps`: work the device needs from the server
/// before it can answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub enum JobStep {
  /// Extend the lease (waiting for the user's approval).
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
  /// `sign_event` with A: the device's commitment and signature share
  /// against [`JobClaim::user_commitment`]. At most once per job.
  SignUserEvent {
    /// Current lease.
    lease: LeaseRef,
    /// The event (pubkey A). The server recomputes the id and applies the
    /// A policy (no kind 24133).
    event: UnsignedNostrEvent,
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
  /// The renewed lease (same id and fence, later expiry).
  RenewLease {
    /// The lease.
    lease: Lease,
  },
  /// The partial.
  EcdhPartial {
    /// `rime_core::ecdh::Partial` (with its DLEQ proof).
    partial: B64,
  },
  /// The signed event (the server aggregated and verified it).
  SignUserEvent {
    /// The event signed by A.
    event: NostrEvent,
  },
}

/// Changes to the client session the device decided on (the server cannot
/// read requests, so it learns them only from here).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionUpdate {
  /// Relays to use for this client from now on (`connect`,
  /// `switch_relays`).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub relays: Option<Vec<String>>,
  /// The client disconnected or was refused for good (stop routing its
  /// requests to devices).
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub ended: Option<bool>,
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
  #[serde(default, skip_serializing_if = "Option::is_none")]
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
