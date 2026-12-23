//! Accounts and devices.

use serde::{Deserialize, Serialize};

use crate::{Hex32, Hex33};

/// Which key: A (`user`, the Nostr identity) or B (`signer`, the NIP-46
/// transport key). Same names as `rime_core::KeyPurpose`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyPurpose {
  /// A.
  User,
  /// B.
  Signer,
}

/// `POST /v1/accounts`, signed by the new device's key (which is not known
/// to the server yet; this request registers it). The only request a key
/// unknown to the server may sign, and only when `device_key` is that key.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateAccountRequest {
  /// Operation id, chosen at random by the device and kept until it has the
  /// answer. The same id with the same body returns the stored answer (a
  /// retry after a lost response); the same id with another body is
  /// `conflict`; a new attempt uses a new id.
  pub op_id: Hex32,
  /// The first device's key (x-only secp256k1), the same key that signs
  /// this request.
  pub device_key: Hex32,
  /// Name shown in the device list.
  pub device_name: String,
  /// Required when the server runs with `REGISTRATION=invite`. Hidden in
  /// `Debug`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub invite_code: Option<String>,
}

impl std::fmt::Debug for CreateAccountRequest {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("CreateAccountRequest")
      .field("op_id", &self.op_id)
      .field("device_key", &self.device_key)
      .field("device_name", &self.device_name)
      .field(
        "invite_code",
        &self.invite_code.as_ref().map(|_| "<redacted>"),
      )
      .finish()
  }
}

/// Answer to [`CreateAccountRequest`]. The account has no keys yet: the
/// device starts the DKG enrollments for A and B (or an import for A) next.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateAccountResponse {
  /// The new account.
  pub account_id: Hex32,
}

/// What kind of holder a device is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
  /// A browser running the WebApp.
  Browser,
  /// A recovery kit (paper or file); never receives Web Push.
  RecoveryKit,
}

/// State of a device as a whole. A device is authorized as a normal device
/// only once **both** its A and B pairs are active.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceState {
  /// Being enrolled: only its enrollments' requests are allowed. One pair
  /// may already be active; the device resumes the other until the
  /// enrollment expires, after which the partial pair is revoked. The
  /// account's creator additionally holds the initial-enrollment right
  /// (`docs/architecture.md` 4.1) until both its pairs are active.
  Enrolling,
  /// Both pairs active.
  Active,
  /// Revocation requested and delayed (recovery kits only: revoked from a
  /// browser, or replaced by a new kit made from a browser). Until
  /// `revocation_at` (exclusive) the kit can still recover the account
  /// and cancel its own revocation; any active device can cancel it too.
  RevocationPending,
  /// Revoked; its server shares are deleted.
  Revoked,
}

/// State of a pair, as the server's registry has it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairState {
  /// Enrolled, storage check not passed yet.
  Pending,
  /// Usable.
  Active,
  /// Revoked; the server's share is deleted.
  Revoked,
}

/// One pair of a device.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairInfo {
  /// `rime_core::PairId`.
  pub pair_id: Hex32,
  /// A or B.
  pub purpose: KeyPurpose,
  /// Registry state.
  pub state: PairState,
  /// The device's verifying share (compressed point), for the list of known
  /// shares a reshare needs.
  pub device_share: Hex33,
}

/// One device of the account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceInfo {
  /// The device's key (its id).
  pub device_key: Hex32,
  /// Display name.
  pub name: String,
  /// Browser or recovery kit.
  pub kind: DeviceKind,
  /// State of the device.
  pub state: DeviceState,
  /// When it was registered.
  pub created_at: u64,
  /// Recovery kits only: the kit's generation, reserved when its
  /// enrollment started ([`crate::PendingEnrollment::kit_generation`]) and
  /// written into the kit file. A kit is valid for recovery while it is
  /// `active`, or `revocation_pending` before `revocation_at`.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub kit_generation: Option<u64>,
  /// When a delayed revocation takes effect.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub revocation_at: Option<u64>,
  /// Its pairs (at most one active pair per purpose).
  pub pairs: Vec<PairInfo>,
}

/// Body of `GET /v1/devices`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceList {
  /// Unique revocation targets in the occupied repair round.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::no_null"
  )]
  pub repair_target_count: Option<u64>,
  /// The account.
  pub account_id: Hex32,
  /// A (`user`) public key.
  pub user_key: Hex32,
  /// B (`signer`) public key.
  pub signer_key: Hex32,
  /// Generation of the newest kit that is `active`; absent if there is
  /// none. Informative: every kit that is `active`, or `revocation_pending`
  /// before its `revocation_at`, can recover the account. When a new kit
  /// becomes active, the other active kits move to `revocation_pending`
  /// (72 hours); only a kit that signed the rotation itself is revoked at
  /// once. A kit already pending keeps its `revocation_at` (a rotation never
  /// shortens it), and a cancelled pending kit is `active` again.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub current_kit_generation: Option<u64>,
  /// Every device, revoked ones included (their pairs are part of the list
  /// of known shares). A recovery kit whose enrollments all closed before it
  /// became active is left out: it has no pair and takes no kit slot.
  pub devices: Vec<DeviceInfo>,
}

/// Answer to `POST /v1/devices/{device_key}/revoke`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeDeviceResponse {
  /// `revoked`, or `revocation_pending` for a recovery kit revoked by a
  /// browser (delayed; the kit or any device can cancel it).
  pub state: DeviceState,
  /// When the revocation takes (or took) effect.
  pub effective_at: u64,
  /// The pairs revoked so far (the server's shares are deleted); empty while
  /// pending.
  pub revoked_pairs: Vec<Hex32>,
}

/// `GET /v1/devices/self/revocation`: the one request a revoked device key
/// may still sign. It names exactly what was revoked, so the device deletes
/// only the shares of these pairs (each slot by its pair id, with a
/// compare-and-delete), never shares of pairs enrolled later.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevocationNotice {
  /// The account.
  pub account_id: Hex32,
  /// The revoked device key (the key that signed this request).
  pub device_key: Hex32,
  /// Its revoked pairs.
  pub revoked_pairs: Vec<Hex32>,
  /// When.
  pub revoked_at: u64,
}
