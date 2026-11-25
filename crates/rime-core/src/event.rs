//! Nostr events (NIP-01): the only thing Rime signs.

use sha2::{Digest, Sha256};

use crate::share::PublicKey;

/// NIP-46 request/response kind; the only kind key B may sign.
pub const KIND_NIP46: u16 = 24133;

/// An event without `id` and `sig`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnsignedEvent {
  /// Author (must be the group key of the pair that signs it).
  pub pubkey: PublicKey,
  /// Unix time in seconds.
  pub created_at: u64,
  /// Event kind.
  pub kind: u16,
  /// Tags.
  pub tags: Vec<Vec<String>>,
  /// Content.
  pub content: String,
}

impl UnsignedEvent {
  /// The NIP-01 serialisation `[0, pubkey, created_at, kind, tags, content]`.
  ///
  /// `serde_json` escapes exactly like `JSON.stringify` (`\n`, `\"`, `\\`,
  /// `\r`, `\t`, `\b`, `\f`, other control characters as `\u00XX`, everything
  /// else verbatim), which is what NIP-01 and the common clients use.
  pub fn serialize_for_id(&self) -> String {
    serde_json::json!([
      0,
      self.pubkey.to_hex(),
      self.created_at,
      self.kind,
      self.tags,
      self.content
    ])
    .to_string()
  }

  /// The event id: SHA-256 of [`UnsignedEvent::serialize_for_id`].
  pub fn id(&self) -> [u8; 32] {
    Sha256::digest(self.serialize_for_id().as_bytes()).into()
  }
}

/// A signed event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedEvent {
  /// The signed content.
  pub event: UnsignedEvent,
  /// NIP-01 id.
  pub id: [u8; 32],
  /// BIP-340 signature over `id`.
  pub sig: [u8; 64],
}

impl SignedEvent {
  /// The event as NIP-01 JSON.
  pub fn to_json(&self) -> String {
    serde_json::json!({
      "id": hex::encode(self.id),
      "pubkey": self.event.pubkey.to_hex(),
      "created_at": self.event.created_at,
      "kind": self.event.kind,
      "tags": self.event.tags,
      "content": self.event.content,
      "sig": hex::encode(self.sig),
    })
    .to_string()
  }
}
