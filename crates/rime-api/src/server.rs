//! `GET /v1/server`: what a device needs to know before it registers.

use serde::{Deserialize, Serialize};

use crate::{B64, Hex32};

/// Who may create an account (`REGISTRATION=invite|open|closed` on a
/// self-hosted server).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Registration {
  /// Only with an invite code.
  #[default]
  Invite,
  /// Anyone.
  Open,
  /// No new accounts. Existing accounts keep working and can still add
  /// devices.
  Closed,
}

/// Body of `GET /v1/server` (no authentication).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerInfo {
  /// [`crate::API_VERSION`].
  pub api_version: u32,
  /// The current sync acceptance rule, if this API protocol has one.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "crate::no_null"
  )]
  pub rules_id: Option<Hex32>,
  /// `rime-server`'s version.
  pub server_version: String,
  /// Registration mode.
  pub registration: Registration,
  /// VAPID public key (uncompressed P-256 point) for
  /// `PushManager.subscribe({ applicationServerKey })`.
  pub vapid_public_key: B64,
  /// URL of the built-in relay (`wss://…`), for bunker URIs.
  pub relay_url: String,
  /// Server clock, so a device can detect skew before signing requests.
  pub server_time: u64,
}
