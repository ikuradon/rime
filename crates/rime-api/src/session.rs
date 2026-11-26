//! Client sessions: which Nostr clients (C) the user approved for an
//! account. The server cannot read NIP-46 requests (B is split too), so it
//! learns that a client is approved only from the device, and only the
//! client's public key: nothing of the requests themselves. The server uses
//! it for the relay's reserved intake for known clients (`KnownClients`,
//! `docs/architecture.md` 4.4.7); it grants no authority (every request is
//! still decided on a device).

use serde::{Deserialize, Serialize};

use crate::{Hex32, SessionEnd};

/// `POST /v1/sessions`, by an active device of the account (the request is
/// signed by its device key, 4.1): the user approved client `client_key`
/// outside a job (a `nostrconnect://` connection the device started, or
/// re-approving a client from the settings). Inside a job, the approved
/// `connect` answer carries [`crate::SessionUpdate::begin`] instead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartSessionRequest {
  /// Operation id (same rules as [`crate::CreateAccountRequest::op_id`]).
  pub op_id: Hex32,
  /// The device's account; anything else is `forbidden`.
  pub account_id: Hex32,
  /// The client's public key (C).
  pub client_key: Hex32,
}

/// `POST /v1/sessions/end`, by an active device of the account: the user
/// logged the client out or blocked it outside a job (from the settings).
/// Inside a job, the answer carries [`crate::SessionUpdate::end`] instead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndSessionRequest {
  /// Operation id.
  pub op_id: Hex32,
  /// The device's account; anything else is `forbidden`.
  pub account_id: Hex32,
  /// The client's public key (C).
  pub client_key: Hex32,
  /// `logout` (no longer known; its events are still delivered) or `block`
  /// (no longer known; its events are dropped).
  pub end: SessionEnd,
}

/// State of one client of an account, as the server keeps it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientState {
  /// Approved: counts as known for the reserved intake.
  Known,
  /// Logged out: not known; its events still reach a device.
  LoggedOut,
  /// Blocked: not known; its events are dropped.
  Blocked,
}

/// Answer to [`StartSessionRequest`] and [`EndSessionRequest`] (also to a
/// repeated one: starting a known client or ending an unknown one changes
/// nothing and reports the current state).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientSession {
  /// The client (C).
  pub client_key: Hex32,
  /// The account's B.
  pub signer_key: Hex32,
  /// Its state after the request.
  pub state: ClientState,
  /// When it last changed.
  pub updated_at: u64,
  /// The device that made the last change.
  pub updated_by: Hex32,
}
