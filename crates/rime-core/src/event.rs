//! Nostr events (NIP-01): the only thing Rime signs.

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::device_key;
use crate::error::{Error, Result};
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

impl SignedEvent {
  /// Checks this event as signed by `expected` (U1-f): the author is
  /// `expected`, the id is the NIP-01 id of the content (recomputed here,
  /// not taken from the event), and `sig` is a valid BIP-340 signature over
  /// that id by `expected`.
  ///
  /// # Errors
  ///
  /// [`Error::Policy`] for another author, [`Error::InvalidSignature`] for an
  /// id that does not match or a signature that does not verify.
  pub fn verify(&self, expected: PublicKey) -> Result<()> {
    if self.event.pubkey != expected {
      return Err(Error::Policy("event is not by the expected key"));
    }
    if !bool::from(self.event.id().ct_eq(&self.id)) {
      return Err(Error::InvalidSignature);
    }
    device_key::verify_digest(expected, &self.id, &self.sig)
  }
}

/// A signature fixed by an earlier lease of a job (`JobProgress`'s
/// `user_signature`, `docs/architecture.md` 4.4.3), checked against the
/// event the device itself decrypted from the request: the id the server
/// reports must be **this** event's id, and the signature must verify
/// under `expected` (A). Returns the signed event to answer with.
///
/// # Errors
///
/// As [`SignedEvent::verify`]; an id that is not this event's is
/// [`Error::InvalidSignature`] (a signature A made over some other id is
/// never used).
pub fn verify_signature(
  event: &UnsignedEvent,
  expected: PublicKey,
  event_id: [u8; 32],
  sig: [u8; 64],
) -> Result<SignedEvent> {
  let signed = SignedEvent {
    event: event.clone(),
    id: event_id,
    sig,
  };
  signed.verify(expected)?;
  Ok(signed)
}
