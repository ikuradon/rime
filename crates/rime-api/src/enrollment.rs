//! Enrollments: every new pair (DKG, nsec import, reshare to a new device or
//! a recovery kit) goes through one enrollment id, ends with the storage
//! check and becomes active only then.
//!
//! Fields marked **secret** carry secret material encoded by `rime-core`.
//! They travel only inside TLS to the party named in the field doc, are
//! never logged, and are dropped once used.

use serde::{Deserialize, Serialize};

use crate::{B64, DeviceKind, Hex32, Hex33, KeyPurpose, SealedBox};

/// `POST /v1/enrollments`: start an enrollment for the signing device's
/// account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartEnrollmentRequest {
  /// Operation id chosen at random by the device (see
  /// [`crate::CreateAccountRequest::op_id`]): a retry after a lost answer
  /// gets the same ticket, a deliberate new enrollment with the same
  /// content uses a new id and gets a new enrollment id.
  pub op_id: Hex32,
  /// What to enroll.
  pub spec: EnrollmentSpec,
}

/// What an enrollment produces.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum EnrollmentSpec {
  /// New key A or B by DKG, on the first device (no pair of this purpose
  /// exists yet).
  Dkg {
    /// Which key.
    purpose: KeyPurpose,
  },
  /// Import an existing `nsec` as A, on the first device (no A yet).
  Import {},
  /// Add a device (or a recovery kit) to an existing key. Sent by the old
  /// device (D1), which holds `source_pair`.
  Reshare {
    /// Which key.
    purpose: KeyPurpose,
    /// D1's pair (`rime_core::PairId`).
    source_pair: Hex32,
    /// The new device's key, from its pairing QR code (never from the
    /// server).
    new_device_key: Hex32,
    /// Display name of the new device.
    new_device_name: String,
    /// Browser or recovery kit.
    new_device_kind: DeviceKind,
    /// `rime_core::reshare::known_shares_digest` over the list of known
    /// device shares D1 holds; the server refuses if its own list differs.
    known_shares_digest: Hex32,
  },
}

/// Answer to [`StartEnrollmentRequest`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollmentTicket {
  /// The one-time enrollment id (part of every `rime-core` context).
  pub enrollment_id: Hex32,
  /// The account (part of every `rime-core` context).
  pub account_id: Hex32,
  /// Which key.
  pub purpose: KeyPurpose,
  /// After this the server cancels the enrollment.
  pub expires_at: u64,
  /// What the first step needs.
  pub start: EnrollmentStart,
}

/// Per-kind data for the first step.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum EnrollmentStart {
  /// Send [`EnrollmentMessage::DkgRound1`] next.
  Dkg {},
  /// Run `rime_core::import::import_nsec` with the ids above, then send
  /// [`EnrollmentMessage::ImportShares`].
  Import {},
  /// D1 builds the `EnrollmentContext`, checks the list against its own and
  /// runs `rime_core::reshare::device_start`, then sends
  /// [`EnrollmentMessage::ReshareContribution`].
  Reshare {
    /// The group key (A or B).
    group_key: Hex32,
    /// `rime_core::reshare::ServerCommitment` (the server's commitment to
    /// its contribution, made before it sees D1's).
    server_commitment: B64,
    /// The server's list of every device share of this key, active and
    /// revoked (D1 compares it with its own; `MAX_KNOWN_SHARES` applies).
    known_device_shares: Vec<Hex33>,
  },
}

/// `POST /v1/enrollments/{enrollment_id}/messages`: one step. Steps out of
/// order get `conflict`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub enum EnrollmentMessage {
  /// DKG round 1: the device's `Round1Package` (public).
  DkgRound1 {
    /// `rime_core::dkg::Round1Package`.
    device_package: B64,
  },
  /// DKG round 2: the device's `Round2Package` for the server.
  DkgRound2 {
    /// **Secret** (to the server): `rime_core::dkg::Round2Package`.
    device_package: B64,
  },
  /// Import: the server's half of the split key.
  ImportShares {
    /// **Secret** (to the server): `rime_core::import::ForServerImport`.
    for_server: B64,
  },
  /// Reshare, from D1: its contribution for the server and the sealed
  /// message for the new device (which the server relays without being
  /// able to read it).
  ReshareContribution {
    /// **Secret** (to the server): `rime_core::reshare::ForServer`.
    for_server: B64,
    /// `rime_core::reshare::ForNewDevice`, sealed to the new device.
    sealed_for_new_device: SealedBox,
  },
  /// From the device that will hold the new pair: ask for a storage
  /// challenge. A new `op_id` asks for a new challenge (also after a failed
  /// check; it replaces the outstanding one); the same `op_id` gets the
  /// same challenge again while it is outstanding (a lost answer).
  StorageChallenge {
    /// Operation id chosen by the device.
    op_id: Hex32,
  },
  /// From the device that will hold the new pair: the answer to the
  /// challenge `challenge_id`. Only the outstanding challenge is passed to
  /// the core; an answer to an older one is refused without touching the
  /// outstanding one, and a repeated answer to an already decided
  /// challenge gets the stored decision.
  StorageCheck {
    /// [`EnrollmentReply::StorageChallenge::challenge_id`] it answers.
    challenge_id: Hex32,
    /// `rime_core::storage_check::StorageCheck`.
    check: B64,
  },
  /// From either device: give up (the id can never be used again).
  Cancel {},
}

/// Answer to an [`EnrollmentMessage`]; the `step` names what it answers
/// (or `accepted`, `active`, `cancelled`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub enum EnrollmentReply {
  /// The server's `Round1Package` (public).
  DkgRound1 {
    /// `rime_core::dkg::Round1Package`.
    server_package: B64,
  },
  /// The server's `Round2Package` for the device. The device then runs
  /// `part3` and asks for a storage challenge.
  DkgRound2 {
    /// **Secret** (to the device): `rime_core::dkg::Round2Package`.
    server_package: B64,
  },
  /// The import or reshare contribution was accepted; the pending pair
  /// exists. The new device asks for a storage challenge next.
  Accepted {
    /// The pair this enrollment produces.
    pair_id: Hex32,
  },
  /// A storage challenge for the new pair.
  StorageChallenge {
    /// Server-chosen id of this challenge (a new one per new `op_id`).
    challenge_id: Hex32,
    /// `rime_core::storage_check::StorageChallenge`.
    challenge: B64,
  },
  /// The pair is active (also the answer to a repeated check after the
  /// device lost the first answer; no secret is sent either way).
  /// `GET /v1/enrollments/{enrollment_id}/status` returns this variant only
  /// for an active browser reshare signed by its original active donor.
  /// The request has no body. An ineligible or absent enrollment returns `not_found`.
  Active {
    /// The new pair.
    pair_id: Hex32,
  },
  /// The enrollment is cancelled.
  Cancelled {},
}

/// `GET /v1/enrollments/{enrollment_id}/new-device`, by the new device (D2)
/// in a reshare: what it needs to finish, once D1 has sent its
/// contribution (`not_found` before that).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewDeviceBundle {
  /// The enrollment.
  pub enrollment_id: Hex32,
  /// `rime_core::reshare::ForNewDevice` from D1, sealed to D2's key with the
  /// pairing secret (the server cannot read it).
  pub sealed_from_source: SealedBox,
  /// **Secret** (to the new device): `rime_core::reshare::ServerToNewDevice`.
  pub from_server: B64,
}

/// One enrollment waiting for this device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingEnrollment {
  /// The enrollment.
  pub enrollment_id: Hex32,
  /// Which key.
  pub purpose: KeyPurpose,
  /// Whether [`NewDeviceBundle`] is ready (D1 has sent its contribution).
  pub bundle_ready: bool,
  /// After this the server cancels it.
  pub expires_at: u64,
  /// Recovery kits only: the generation reserved for this kit when its
  /// enrollment started. Same for the A and B enrollments of one kit key,
  /// and the same on every read (a lost answer does not change it). The kit
  /// page writes it into the kit file before the storage check.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub kit_generation: Option<u64>,
}

/// `GET /v1/devices/self/enrollments`, by a new device (D2): the
/// enrollments that name its key as `new_device_key`. A new device learns
/// its enrollment ids only from here (its QR code carries none).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingEnrollments {
  /// Usually two: A and B.
  pub enrollments: Vec<PendingEnrollment>,
}

/// `POST /v1/enrollments/{enrollment_id}/takeover`: the import's A is
/// active in another account (`key_in_use`), and the importer proves that
/// it knows the full secret key. The proof is **not** a BIP-340 signature
/// (an A signature can also come out of the cooperative signing of a pair,
/// `sign_event_id`): it is a `rime-core` proof of knowledge of the discrete
/// log of A with its own transcript (`rime/import/v1/takeover`, bound to
/// the server origin, this account, this enrollment, the import context
/// digest and `expires_at`), made by `import_nsec` while the key is on the
/// device (U1). See `docs/architecture.md` 4.2.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeoverRequest {
  /// Operation id.
  pub op_id: Hex32,
  /// The proof (`rime_core::import::TakeoverProof`).
  pub proof: B64,
  /// Until when the proof is valid (bound into the proof).
  pub expires_at: u64,
}

/// State of a transfer of A between accounts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferState {
  /// Waiting for `effective_at`; the old owner can cancel.
  Pending,
  /// Ownership moved, the new pair is active and the old A pairs are
  /// revoked (one transaction).
  Completed,
  /// The old owner cancelled.
  Cancelled,
  /// Not completed in time (the new side's storage check was not ready, or
  /// the owner of A changed meanwhile); nothing changed.
  Expired,
}

/// A transfer, as both sides see it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransferInfo {
  /// The transfer.
  pub transfer_id: Hex32,
  /// A.
  pub user_key: Hex32,
  /// State.
  pub state: TransferState,
  /// When it was asked for.
  pub requested_at: u64,
  /// When it may complete (72 hours after the request, or at once if the
  /// old account has no active device).
  pub effective_at: u64,
  /// When it expires if not completed (`effective_at` + 24 hours).
  pub expires_at: u64,
}

/// Answer to [`TakeoverRequest`]: the import enrollment waits for the
/// transfer (its own expiry is extended to the transfer's `expires_at`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeoverTicket {
  /// The import enrollment.
  pub enrollment_id: Hex32,
  /// The transfer.
  pub transfer: TransferInfo,
}

/// `GET /v1/transfers`, by an active device: transfers of this account's A
/// (outgoing, to cancel) and of imports into this account (incoming).
/// `POST /v1/transfers/{transfer_id}/cancel` (old owner's active device)
/// answers with the [`TransferInfo`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransferList {
  /// Someone asks to take this account's A.
  pub outgoing: Vec<TransferInfo>,
  /// This account asks to take an A from another account.
  pub incoming: Vec<TransferInfo>,
}
