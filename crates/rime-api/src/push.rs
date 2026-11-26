//! Web Push: the subscription a device registers, and the payloads the
//! server sends. Payloads only wake the device and name what to fetch;
//! they carry no secrets and nothing the device acts on without fetching
//! it over the authenticated API.

use serde::{Deserialize, Serialize};

use crate::{B64, Hex32};

/// `PushSubscription.toJSON()` of the browser, minus `expirationTime`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebPushSubscription {
  /// Push service URL.
  pub endpoint: String,
  /// Keys for RFC 8291 message encryption.
  pub keys: PushKeys,
}

/// Keys of a [`WebPushSubscription`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PushKeys {
  /// The subscription's P-256 public key.
  pub p256dh: B64,
  /// The 16-byte authentication secret.
  pub auth: B64,
}

/// `PUT /v1/devices/self/push`: register or replace this device's
/// subscription (`DELETE` removes it). The server gives each stored
/// subscription a version; a `Gone` from the push service deletes only the
/// version that was sent to (a newer `PUT` survives).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PutPushSubscription {
  /// The subscription.
  pub subscription: WebPushSubscription,
}

/// Payload of a Web Push message (JSON, encrypted by RFC 8291).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum PushMessage {
  /// A NIP-46 request is waiting: claim it.
  Job {
    /// The job.
    job_id: Hex32,
    /// The account (a browser may hold several).
    account_id: Hex32,
    /// After this, do not bother claiming.
    deadline: u64,
  },
  /// Something changed in an enrollment this device takes part in (the new
  /// device's bundle is ready, or the enrollment was cancelled).
  Enrollment {
    /// The enrollment.
    enrollment_id: Hex32,
  },
  /// The account's device list changed in a way other devices must see: a
  /// delayed kit revocation started or was cancelled, a kit was replaced,
  /// a device was added or revoked. Every active device fetches
  /// `GET /v1/devices` again (and shows a pending kit revocation to the
  /// user).
  DevicesChanged {
    /// The account.
    account_id: Hex32,
  },
  /// The account's permission log grew: fetch the records after the local
  /// head.
  Sync {
    /// The account.
    account_id: Hex32,
    /// The new head.
    head: u64,
  },
  /// A device was revoked. Not an instruction to delete anything: the
  /// device whose key is `device_key` asks `GET /v1/devices/self/revocation`
  /// and deletes only the pairs named there. Any other device ignores it.
  Revoked {
    /// The account.
    account_id: Hex32,
    /// The revoked device's key.
    device_key: Hex32,
  },
}
