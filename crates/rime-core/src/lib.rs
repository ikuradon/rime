//! Cryptographic core of Rime.
//!
//! Each user has two keys, A (the Nostr identity: event signatures, NIP-44 and
//! NIP-04) and B (the NIP-46 transport key, kind 24133 only). Each key exists
//! only as 2-of-2 pairs: one pair per device, each between that device and the
//! server. The full secret key never exists anywhere, not at generation and not
//! when a device is added.
//!
//! - [`dkg`]: generate A or B between the first device and the server (FROST DKG).
//! - [`sign`]: sign Nostr events with a pair (FROST, BIP-340).
//! - [`reshare`]: add a device (or a recovery kit) as a new pair. **Own construction.**
//! - [`ecdh`]: cooperative ECDH with a DLEQ proof from the server.
//! - [`nip44`], [`nip04`]: encryption on top of the cooperative ECDH.
//!
//! Status: technical spike. See `docs/crypto-spike.md` for the library choice,
//! the review list and the open risks. Hand-written cryptographic code is
//! marked `REVIEW` in the module docs.

pub mod dkg;
pub mod ecdh;
mod error;
pub mod event;
pub mod nip04;
pub mod nip44;
mod point;
pub mod reshare;
mod share;
pub mod sign;
pub mod types;

// Unit tests use the nostr crate (libsecp256k1, C) and run natively;
// `tests/wasm.rs` covers wasm32.
#[cfg(test)]
mod tests;

pub use error::{Error, Result};
pub use event::{KIND_NIP46, SignedEvent, UnsignedEvent};
pub use rand_core::{CryptoRng, OsRng, RngCore};
pub use share::{KeyPurpose, PairId, PairShare, PublicKey, Role};

/// Version of this crate, as recorded in `Cargo.toml`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
