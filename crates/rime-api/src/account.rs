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
/// to the server yet; this request registers it).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateAccountRequest {
  /// The first device's key (x-only secp256k1), the same key that signs
  /// this request.
  pub device_key: Hex32,
  /// Name shown in the device list.
  pub device_name: String,
  /// Required when the server runs with `REGISTRATION=invite`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub invite_code: Option<String>,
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
  /// When it was registered.
  pub created_at: u64,
  /// Its pairs (at most one active pair per purpose).
  pub pairs: Vec<PairInfo>,
}

/// Body of `GET /v1/devices`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceList {
  /// The account.
  pub account_id: Hex32,
  /// A (`user`) public key.
  pub user_key: Hex32,
  /// B (`signer`) public key.
  pub signer_key: Hex32,
  /// Every device, revoked ones included (their pairs are part of the list
  /// of known shares).
  pub devices: Vec<DeviceInfo>,
}

/// Answer to `POST /v1/devices/{device_key}/revoke`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeDeviceResponse {
  /// The pairs revoked by this request (the server's shares are deleted).
  pub revoked_pairs: Vec<Hex32>,
}
