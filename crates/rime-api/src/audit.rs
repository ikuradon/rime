use serde::{Deserialize, Serialize};

use crate::{Hex, Hex32, no_null};

/// An account-bound position returned by the audit feed. Clients store and replay it verbatim.
/// Use the literal `0` in the request path to start at the beginning.
pub type SecurityCursor = Hex<40>;

/// Most facts and gap ranges in a page, combined.
pub const MAX_SECURITY_CHANGES: usize = 100;

/// Largest sequence expressible exactly on both sides of the HTTP boundary.
pub const MAX_SECURITY_SEQ: u64 = (1 << 53) - 1;

/// `GET /v1/security-changes/after/{cursor}`, in ascending sequence order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecurityChanges {
  /// The confirmed facts and known gaps after the requested cursor.
  pub entries: Vec<SecurityChange>,
  /// The exclusive starting position for the next request, even on an empty page.
  pub end_cursor: SecurityCursor,
  /// Sequence at the end cursor (zero before the first change). Use it to order saved positions.
  pub end_seq: u64,
  /// First retained fact reachable in this feed, if any. This is a sequence, not a cursor.
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "no_null"
  )]
  pub oldest_available_seq: Option<u64>,
}

/// A confirmed fact or an inclusive range of unavailable facts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SecurityChange {
  /// One confirmed security fact.
  Fact {
    /// Its account-local sequence.
    seq: u64,
    /// Stable digest for deduplication across recovery and replay.
    source_id: Hex32,
    /// Which change took effect.
    event_kind: SecurityEventKind,
    /// Effective Unix timestamp, in seconds.
    occurred_at: u64,
    /// Acting device's public key, or null for a system action.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    actor: Option<Hex32>,
    /// Public key of the affected device or A key, as determined by `event_kind`.
    target: Hex32,
  },
  /// A known missing range. Endpoints are inclusive and are not request cursors.
  Gap {
    /// The first missing sequence in the range.
    from_seq: u64,
    /// The last missing sequence in the range.
    through_seq: u64,
    /// Why the server cannot supply the facts in this range.
    reason: SecurityGapReason,
  },
}

/// Confirmed security fact types.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecurityEventKind {
  /// A device became active.
  DeviceAdded,
  /// A device was revoked.
  DeviceRevoked,
  /// An imported A key became active.
  KeyImported,
  /// The account received an A key.
  TransferIn,
  /// The account relinquished an A key.
  TransferOut,
}

/// Reasons for a missing range.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecurityGapReason {
  /// Confirmed facts aged out of the feed.
  Retention,
  /// Restore left the outcome of an operation unprovable at these positions.
  UnresolvedRestore,
}
