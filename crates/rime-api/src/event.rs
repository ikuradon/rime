//! Nostr events (NIP-01) as they appear inside API messages.

use serde::{Deserialize, Serialize};

use crate::{Hex32, Hex64};

/// A signed event.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NostrEvent {
  /// Event id.
  pub id: Hex32,
  /// Author.
  pub pubkey: Hex32,
  /// Unix seconds.
  pub created_at: u64,
  /// Kind.
  pub kind: u16,
  /// Tags.
  pub tags: Vec<Vec<String>>,
  /// Content.
  pub content: String,
  /// BIP-340 signature.
  pub sig: Hex64,
}

/// An event to be signed (id and signature are computed by `rime-core` on
/// both sides).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UnsignedNostrEvent {
  /// Author (A or B).
  pub pubkey: Hex32,
  /// Unix seconds.
  pub created_at: u64,
  /// Kind.
  pub kind: u16,
  /// Tags.
  pub tags: Vec<Vec<String>>,
  /// Content.
  pub content: String,
}
