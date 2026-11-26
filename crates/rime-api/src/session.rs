//! Client sessions: which Nostr clients (C) the user approved for an
//! account. The server cannot read NIP-46 requests (B is split too), so it
//! learns that a client is approved only from the device, and only the
//! client's public key: nothing of the requests themselves. The server uses
//! it for the relay's reserved intake for known clients (`KnownClients`,
//! `docs/architecture.md` 4.4.7); it grants no authority (every request is
//! still decided on a device, with the permissions of the shared
//! permission log, [`crate::SyncRecord`]).
//!
//! Every `(B, C)` row has a generation that grows by one with each change.
//! Changes name the generation they expect, so a stale approval or a late
//! logout never undoes a newer block.

use serde::{Deserialize, Serialize};

use crate::{Hex32, SessionEnd};

/// `POST /v1/sessions`, by an active device of the account (signed by its
/// device key, 4.1): approve client `client_key` from the settings, also
/// to lift a block (the only way out of `blocked`). An approved `connect`
/// inside a job uses [`crate::SessionUpdate::begin`]; a connection the
/// device starts (`nostrconnect://`) uses [`crate::StartOutboundRequest`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartSessionRequest {
  /// Operation id (same rules as [`crate::CreateAccountRequest::op_id`]).
  pub op_id: Hex32,
  /// The device's account; anything else is `forbidden`.
  pub account_id: Hex32,
  /// The client's public key (C).
  pub client_key: Hex32,
  /// The row's generation the user saw (0 for a client with no row). A
  /// different current generation is `conflict` with the current row.
  pub expected_generation: u64,
}

/// `POST /v1/sessions/end`, by an active device of the account: log the
/// client out or block it from the settings. Inside a job, the answer
/// carries [`crate::SessionUpdate::end`] instead.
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
  /// (no longer known; its events are dropped). A `logout` of a `blocked`
  /// client changes nothing (a block is lifted only by
  /// [`StartSessionRequest`]).
  pub end: SessionEnd,
  /// The row's generation the user saw. A `block` is applied whatever the
  /// current generation (blocking is always safe); a `logout` with a
  /// different current generation is `conflict`.
  pub expected_generation: u64,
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

/// One client row. Answer to [`StartSessionRequest`] and
/// [`EndSessionRequest`] (also to a repeated one: the current row).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientSession {
  /// The client (C).
  pub client_key: Hex32,
  /// The account's B.
  pub signer_key: Hex32,
  /// Its state.
  pub state: ClientState,
  /// Grows by one with every change of this row.
  pub generation: u64,
  /// When it last changed.
  pub updated_at: u64,
  /// The device that made the last change.
  pub updated_by: Hex32,
}

/// `GET /v1/sessions`, by an active device: every client row of the
/// account (known, logged out and blocked), for the settings screen.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientSessionList {
  /// The rows, newest change first.
  pub sessions: Vec<ClientSession>,
}
