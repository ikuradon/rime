//! Error type of `rime-core`.

/// Everything that can go wrong in `rime-core`.
///
/// Variants carry static strings only, never secret material.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
  /// Error reported by the FROST library.
  #[error("FROST: {0}")]
  Frost(#[from] frost_secp256k1_tr::Error),
  /// A share or a package failed a consistency check.
  #[error("invalid share: {0}")]
  InvalidShare(&'static str),
  /// The operation was called by (or with a message from) the wrong party.
  #[error("wrong role: {0}")]
  WrongRole(&'static str),
  /// Shares, nonces or messages for different keys (A and B) were mixed.
  #[error("key purpose mismatch")]
  PurposeMismatch,
  /// The event is not allowed to be signed with this key.
  #[error("event not allowed for this key: {0}")]
  Policy(&'static str),
  /// A public key could not be parsed or is not on the curve.
  #[error("invalid public key")]
  InvalidPublicKey,
  /// A DLEQ proof did not verify.
  #[error("DLEQ proof rejected")]
  InvalidProof,
  /// The new pair from a reshare does not add up to the group key.
  #[error("reshare check failed: {0}")]
  Reshare(&'static str),
  /// A storage check (test signature with the stored share) failed.
  #[error("storage check failed: {0}")]
  Check(&'static str),
  /// The device's share store failed to write or read the share.
  #[error("share store: {0}")]
  Storage(&'static str),
  /// An `nsec` could not be imported. Never says more than what was wrong
  /// with its form; the input is not echoed.
  #[error("invalid nsec: {0}")]
  Nsec(&'static str),
  /// The server's registry could not answer; nothing was released. Retry.
  #[error("registry lookup failed")]
  Lookup,
  /// NIP-44 encryption or decryption failed.
  #[error("NIP-44: {0}")]
  Nip44(&'static str),
  /// NIP-04 encryption or decryption failed.
  #[error("NIP-04: {0}")]
  Nip04(&'static str),
  /// Malformed bytes.
  #[error("encoding: {0}")]
  Encoding(&'static str),
  /// A request signature (device key) could not be made or did not verify.
  #[error("request authentication: {0}")]
  Auth(&'static str),
  /// A BIP-340 signature did not verify (an event, a log header).
  #[error("invalid signature")]
  InvalidSignature,
  /// A sealed box between devices could not be sealed or opened, or its
  /// content is not what the receiver expected.
  #[error("sealed box: {0}")]
  Channel(&'static str),
  /// A SAS attempt, message or state transition was rejected.
  #[error("SAS: {0}")]
  Sas(&'static str),
  /// The permission log's cryptography refused a record, a checkpoint or
  /// a key wrap.
  #[error("permission log: {0}")]
  Sync(&'static str),
  /// A persisted record or nonce does not belong where it was opened.
  #[error("persisted value: {0}")]
  Persist(&'static str),
  /// A takeover proof did not verify.
  #[error("takeover proof: {0}")]
  Takeover(&'static str),
}

/// Result type of `rime-core`.
pub type Result<T> = core::result::Result<T, Error>;
