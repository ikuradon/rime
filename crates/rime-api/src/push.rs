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

/// Experiment selected by the development-only notification scheduler.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushProbeVariant {
  /// Display directly from the push event, with no notification options.
  V0,
  /// Request an interactive notification.
  V1,
  /// Display twice using the same tag.
  V2,
  /// Close the first notification and display another.
  V3,
  /// Display using the approval notification options.
  V4,
  /// Wait one second before displaying.
  #[serde(rename = "v5_1")]
  V5One,
  /// Wait three seconds before displaying.
  #[serde(rename = "v5_3")]
  V5Three,
  /// Wait five seconds before displaying.
  #[serde(rename = "v5_5")]
  V5Five,
  /// Set the notification's default navigation URL.
  V6,
  /// Deliver a mutable declarative push.
  V7,
  /// Compare the approval options between push and page.
  V8,
}

/// `PUT /v1/devices/self/push/probe`: replace this device's test reservation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PutPushProbe {
  /// Delay in minutes. The server accepts only 0, 1, 5 and 15.
  pub delay_minutes: u8,
  /// Notification experiment to run.
  pub variant: PushProbeVariant,
}

/// Pending reservation, returned by the development-only GET and PUT route.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PushProbeReservation {
  /// Opaque UUID v4 used to correlate the local diagnostic records.
  pub reservation_id: String,
  /// Notification experiment to run.
  pub variant: PushProbeVariant,
  /// When the reservation was made.
  pub reserved_at: u64,
  /// Earliest delivery time.
  pub send_at: u64,
  /// Latest delivery time, exclusive.
  pub expires_at: u64,
}

/// `GET /v1/devices/self/push/probe`. An empty object means no pending reservation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PushProbeStatus {
  /// The current reservation, if present.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::encoding::no_null"
  )]
  pub reservation: Option<PushProbeReservation>,
}

/// Payload of a Web Push message (JSON, encrypted by RFC 8291).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum PushMessage {
  /// A development-only notification experiment. Contains no job or account data.
  NotificationProbe {
    /// The scheduled experiment.
    variant: PushProbeVariant,
    /// The reservation's opaque UUID v4.
    reservation_id: String,
  },
  /// A NIP-46 request is waiting: claim it.
  Job {
    /// The job.
    job_id: Hex32,
    /// The account (a browser may hold several).
    account_id: Hex32,
    /// After this, do not bother claiming.
    deadline: u64,
    /// Requests with the same value wait in one line, and the lines take
    /// turns: the app's key, or zeros for every app that is not connected.
    /// It only orders the work and proves nothing. Always sent, so that the
    /// length of a push says nothing about the app; a device works on a
    /// request without it, too.
    #[serde(
      default,
      skip_serializing_if = "Option::is_none",
      deserialize_with = "crate::encoding::no_null"
    )]
    lane: Option<Hex32>,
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
    /// Unique revocation targets when a repair round started.
    #[serde(
      default,
      skip_serializing_if = "Option::is_none",
      deserialize_with = "crate::no_null"
    )]
    repair_target_count: Option<u64>,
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
