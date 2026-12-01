//! Wire types between the Rime WebApp and `rime-server`.
//!
//! Everything a device and the server exchange as JSON over HTTP, as a Web
//! Push payload, or in a pairing QR code. The TypeScript side is
//! `packages/api-types`, written by hand to the same shape; the fixtures in
//! `packages/api-types/fixtures` are checked by both (`tests/fixtures.rs`
//! here, `packages/api-types/test` there), so the two cannot drift apart
//! silently. `docs/architecture.md` describes the protocol (which request
//! carries which type, authentication, leases and fences, errors).
//!
//! Conventions:
//!
//! - Field names are `snake_case`; tagged unions carry their tag in one
//!   field (`kind`, `step` or `type`) with `snake_case` values.
//! - Unknown fields are refused (`deny_unknown_fields`); optional fields are
//!   left out rather than sent as `null`.
//! - Keys, ids and signatures are lowercase hex ([`Hex32`], [`Hex33`],
//!   [`Hex64`]), as in Nostr. Messages of `rime-core` (DKG packages,
//!   storage checks, signature shares, ...) are opaque to this crate: their
//!   versioned binary encoding comes from `rime-core` and travels as
//!   unpadded base64url ([`B64`]).
//! - Times are Unix seconds (`u64`, safe as a JS number).
//!
//! This crate holds no cryptography and no secrets of its own; some fields
//! carry secret material encoded by `rime-core` (say so in their docs) and
//! must never be logged.

mod account;
mod audit;
pub mod auth;
mod encoding;
mod enrollment;
mod error;
mod event;
mod job;
mod pairing;
mod push;
mod server;
mod session;
mod sync;

pub use account::{
  CreateAccountRequest, CreateAccountResponse, DeviceInfo, DeviceKind, DeviceList, DeviceState,
  KeyPurpose, PairInfo, PairState, RevocationNotice, RevokeDeviceResponse,
};
pub use audit::{
  MAX_SECURITY_CHANGES, MAX_SECURITY_SEQ, SecurityChange, SecurityChanges, SecurityCursor,
  SecurityEventKind, SecurityGapReason,
};
pub use encoding::{B64, EncodingError, Hex, Hex32, Hex33, Hex64, no_null};
pub use enrollment::{
  EnrollmentMessage, EnrollmentReply, EnrollmentSpec, EnrollmentStart, EnrollmentTicket,
  NewDeviceBundle, PendingEnrollment, PendingEnrollments, StartEnrollmentRequest, TakeoverRequest,
  TakeoverTicket, TransferInfo, TransferList, TransferState,
};
pub use error::{ApiError, ErrorBody, ErrorCode};
pub use event::{NostrEvent, UnsignedNostrEvent};
pub use job::{
  ApprovalWait, JobClaim, JobClaimRequest, JobCompleted, JobCompletion, JobOutcome,
  JobOutcomeState, JobProgress, JobRelease, JobStep, JobStepReply, Lease, LeaseRef,
  MAX_PREPARE_RELAYS, Nip46Request, OutboundJob, SessionBegin, SessionEnd, SessionUpdate,
  StartOutboundRequest, UserSignature,
};
pub use pairing::{
  PAIRING_URI_PREFIX, PairingEntry, PairingInvite, PairingKind, PairingMessage, PairingMessages,
  PairingRole, SealedBox,
};
pub use push::{
  PushKeys, PushMessage, PushProbeReservation, PushProbeStatus, PushProbeVariant, PutPushProbe,
  PutPushSubscription, WebPushSubscription,
};
pub use server::{Registration, ServerInfo};
pub use session::{
  ClientSession, ClientSessionList, ClientState, EndSessionRequest, StartSessionRequest,
};
pub use sync::{
  AppendSyncRecord, AppendSyncReply, CandidateId, CheckpointError, CheckpointInfo, EpochPart,
  EpochStaged, EpochWraps, LogRepairControl, LogRepairRange, LogRepairReply, LogRepairRound,
  LogRepairTargets, MAX_BODY_BYTES, MAX_EPOCH_PART_BYTES, MAX_EPOCH_PART_TAGS, MAX_EPOCH_PARTS,
  MAX_EPOCH_WRAPS, MAX_EPOCH_WRAPS_PER_REQUEST, MAX_WRAP_SEALED_BYTES, PublishEpoch,
  RepairEnrollment, SyncEntry, SyncHead, SyncKeyWrap, SyncKeyWraps, SyncRecord, SyncRecordHeader,
  SyncRecords, part_digest, parts_root, verify_checkpoint, wrap_digest, wraps_root,
};

/// Version of the HTTP API; every path starts with `/v{API_VERSION}`.
pub const API_VERSION: u32 = 1;
