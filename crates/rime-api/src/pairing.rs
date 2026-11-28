//! Pairing a new device: the QR code it shows, and the sealed box D1 sends
//! it through the server.

use serde::{Deserialize, Serialize};

use crate::{B64, Hex32};

/// Prefix of the pairing URI in the QR code:
/// `rime-pair:` followed by the [`PairingInvite`] JSON as unpadded
/// base64url.
pub const PAIRING_URI_PREFIX: &str = "rime-pair:";

/// What the new device (D2) shows as a QR code and the old device (D1)
/// scans. It never goes through the server: the pairing secret is what lets
/// D2 know that a sealed box came from whoever scanned the code.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairingInvite {
  /// Format version (1).
  pub v: u8,
  /// Origin of the server D2 talks to (`https://…`). D1 refuses another.
  pub server: String,
  /// D2's device key.
  pub device_key: Hex32,
  /// **Secret** (to D1 only): 32 random bytes, mixed into the key of the
  /// sealed box.
  pub pairing_secret: B64,
}

/// A message sealed from one device to another (`rime_core` channel:
/// ECDH of the two device keys, the pairing secret and the enrollment id
/// in the key derivation, NIP-44 v2 style encryption). The server relays it
/// and cannot read or alter it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealedBox {
  /// Format version (1).
  pub v: u8,
  /// The sender's device key.
  pub sender_key: Hex32,
  /// The sealed bytes.
  pub ciphertext: B64,
}

/// A SAS v1 relay message kind. The digit identifies the sending role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingKind {
  /// D1's commitment.
  Commit1,
  /// D2's commitment.
  Commit2,
  /// D1's opening.
  Open1,
  /// D2's opening.
  Open2,
  /// D1's confirmation MAC.
  Confirm1,
  /// D2's confirmation MAC.
  Confirm2,
  /// Cancellation from either participant.
  Cancel,
}

/// Body of a SAS v1 relay PUT or POST. The attempt ID is in the path.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "WireMessage")]
pub struct PairingMessage {
  /// SAS message kind.
  pub kind: PairingKind,
  /// Canonical unpadded base64url. The empty string denotes cancellation.
  pub value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireMessage {
  kind: PairingKind,
  value: String,
}

impl TryFrom<WireMessage> for PairingMessage {
  type Error = &'static str;

  fn try_from(WireMessage { kind, value }: WireMessage) -> Result<Self, Self::Error> {
    let value = if kind == PairingKind::Cancel {
      if !value.is_empty() {
        return Err("cancellation must be empty");
      }
      value
    } else {
      B64::try_from(value)
        .map_err(|_| "invalid SAS value encoding")?
        .into()
    };
    Ok(Self { kind, value })
  }
}

/// The relay participant that signed a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PairingRole {
  /// Existing device.
  D1,
  /// Joining device.
  D2,
}

/// A committed message and its verified sending role.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairingEntry {
  /// The signer role, including for a cancellation.
  pub role: PairingRole,
  /// The original relay message.
  pub message: PairingMessage,
}

/// Response to polling a SAS relay mailbox.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairingMessages {
  /// Fixed Unix seconds deadline, exclusive.
  pub expires_at: u64,
  /// Visible messages in the order they were committed.
  pub messages: Vec<PairingEntry>,
}
