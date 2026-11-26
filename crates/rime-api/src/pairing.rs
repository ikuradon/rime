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
