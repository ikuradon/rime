//! Cryptographic core of Rime.
//!
//! Each user has two keys, A (the Nostr identity: event signatures, NIP-44 and
//! NIP-04) and B (the NIP-46 transport key, kind 24133 only). Each key exists
//! only as 2-of-2 pairs: one pair per device, each between that device and the
//! server. The full secret key never exists anywhere, not at generation and not
//! when a device is added.
//!
//! - [`dkg`]: generate A or B between the first device and the server (FROST DKG).
//! - [`wire`]: the versioned binary form of every message; [`persist`]: the
//!   server's storage forms and one-time nonces.
//! - [`device_key`]: each device's own key (API requests); [`channel`]: boxes
//!   sealed between device keys (pairing); [`sync`]: the permission log.
//! - [`sign`]: sign Nostr events with a pair (FROST, BIP-340).
//! - [`import`]: import an existing `nsec` as the first pair of A (split on
//!   the device, untweaked).
//! - [`reshare`]: add a device (or a recovery kit) as a new pair. **Own construction.**
//! - [`storage_check`]: a new pair activates only after the device signs a
//!   test message with the share read back from its storage.
//! - [`ecdh`]: cooperative ECDH with a DLEQ proof from the server.
//! - [`nip44`], [`nip04`]: encryption on top of the cooperative ECDH.
//!
//! Entry points by side: [`device`] lists what the WebApp (through
//! `rime-wasm`) calls, [`server`] what `rime-server` calls. They are
//! re-exports of the modules above; `docs/architecture.md` describes the
//! protocol that carries their messages.
//!
//! Status: technical spike. See `docs/crypto-spike.md` for the library choice,
//! the review list and the open risks. Hand-written cryptographic code is
//! marked `REVIEW` in the module docs.

pub mod channel;
pub mod device_key;
pub mod dkg;
pub mod ecdh;
mod error;
pub mod event;
pub mod import;
pub mod nip04;
pub mod nip44;
pub mod nip46;
pub mod persist;
mod point;
pub mod reshare;
pub mod sas;
mod share;
pub mod sign;
pub mod storage_check;
pub mod sync;
pub mod types;
pub mod wire;

// Unit tests use the nostr crate (libsecp256k1, C) and run natively;
// `tests/wasm.rs` covers wasm32.
#[cfg(test)]
mod tests;

pub mod device {
  //! What a device (the WebApp, through `rime-wasm`) calls. Every message
  //! that crosses to the server or to another device is listed in
  //! `docs/architecture.md` with the HTTP step that carries it; its bytes
  //! come from [`Wire`] (`crate::wire`).
  //!
  //! - The device key: [`DeviceKey`] (generate, export and import, sign API
  //!   requests).
  //! - Key generation (DKG, as [`Role::Device`](crate::Role::Device)):
  //!   [`dkg_part1`], [`dkg_part2`], [`dkg_part3`] (the share and the
  //!   binding of its storage check).
  //! - Import of an existing `nsec` (first pair of A): [`import_nsec`].
  //! - Storage check of a new pair: [`store_and_respond`] or, over
  //!   asynchronous storage (`IndexedDB`), [`store_and_respond_async`].
  //! - Adding a device, on the old device (D1): [`reshare_device_start`],
  //!   then [`seal`] the [`ForNewDevice`] to the new device; on the new device
  //!   (D2): a [`PairingSession`] opens and finishes each bundle.
  //! - Signing: [`commit`], [`sign_event`], [`aggregate`]. A signature fixed
  //!   by an earlier lease is checked with [`verify_signature`].
  //! - Cooperative ECDH: [`ecdh_complete`], then [`nip44`](crate::nip44)
  //!   or [`nip04`](crate::nip04).
  //! - The permission log (`crate::sync`): [`EpochKeys`], [`wrap_keys`] /
  //!   [`open_wrap`], [`seal_record`] / [`open_record`], [`seal_checkpoint`] /
  //!   [`open_checkpoint`] (after [`check_checkpoint_info`]).
  //! - Loading a stored share: [`PairShare::import_secret`](crate::PairShare::import_secret).

  pub use crate::channel::{
    OpenedBundle, PairingPin, PairingPinData, PairingSecret, PairingSession, SealedBox,
    open as open_box, seal, seal_bundle, seal_bundle_b,
  };
  pub use crate::device_key::DeviceKey;
  pub use crate::dkg::{
    DeviceDkg, DkgContext, Part1State, Part2State, Round1Package, Round2Package,
    part1 as dkg_part1, part2 as dkg_part2, part3 as dkg_part3,
  };
  pub use crate::ecdh::{Partial as EcdhPartial, SharedSecret, device_complete as ecdh_complete};
  pub use crate::event::verify_signature;
  pub use crate::import::{ForServerImport, ImportContext, NsecImport, TakeoverProof, import_nsec};
  pub use crate::reshare::{
    EnrollmentContext, ForNewDevice, ForServer, ServerCommitment, ServerToNewDevice,
    device_start as reshare_device_start, known_shares_digest,
    new_device_finish as reshare_new_device_finish,
  };
  pub use crate::sign::{Commitment, Nonce, SignatureShare, aggregate, commit, sign_event};
  pub use crate::storage_check::{
    AsyncShareStore, EnrollmentBinding, ShareStore, StorageChallenge, StorageCheck, StoreError,
    store_and_respond, store_and_respond_async,
  };
  pub use crate::sync::{
    CheckpointBody, CheckpointDraft, CheckpointTrust, EpochKeys, OpenedCheckpoint, OpenedRecord,
    Provisional, RecordDraft, SealedCheckpoint, TrustAnchor, check_checkpoint_info, new_candidate,
    open_checkpoint, open_record, open_wrap, seal_checkpoint, seal_record, wrap_keys,
  };
  pub use crate::wire::Wire;
}

pub mod server {
  //! What `rime-server` calls. The server holds one [`PairShare`](crate::PairShare)
  //! (role [`Role::Server`](crate::Role::Server)) per device pair and one
  //! [`ServerEnrollment`] per enrollment id; `docs/architecture.md` lists the
  //! HTTP step for each call and what the server must persist. Storage
  //! forms: [`Wire`] for messages and records, [`crate::persist`] for the
  //! nonces.
  //!
  //! - Request authentication: [`verify_request`].
  //! - Key generation (DKG, as the server): [`dkg_part1`], [`dkg_part2`],
  //!   [`dkg_part3`] (a **pending** [`ServerEnrollment`], U1-c).
  //! - Import of an existing `nsec`: [`accept_import`]; a transfer of A
  //!   from another account: [`TakeoverProof::verify`].
  //! - The permission log's headers: [`verify_header`], [`header_hash`]
  //!   (the chain), [`ciphertext_hash`].
  //! - Adding a device: [`reshare_commit`], then [`reshare_respond`].
  //! - Storage check and activation, on the [`ServerEnrollment`]:
  //!   `issue_storage_challenge` (nonce for the nonce table) and
  //!   `activate_with`, or the in-record `storage_challenge` and
  //!   `activate`; then `mark_stored`, `open_stored`, `revoke`, with the
  //!   store behind [`EnrollmentRegistry`].
  //! - Job nonces: [`commit_for_job`], [`PersistedSignNonce::open`].
  //! - Signing B (the response event, seen whole): [`sign_event`] with
  //!   [`ConsumedSignNonce::into_signer_nonce`], [`aggregate`].
  //! - Signing A (the event id only, U1-g): [`sign_event_id`],
  //!   [`aggregate_id`].
  //! - Cooperative ECDH: [`ecdh_partial`].

  pub use crate::device_key::verify_request;
  pub use crate::dkg::{
    DkgContext, Part1State, Part2State, Round1Package, Round2Package, part1 as dkg_part1,
    part2 as dkg_part2, server_part3 as dkg_part3,
  };
  pub use crate::ecdh::{Partial as EcdhPartial, server_partial as ecdh_partial};
  pub use crate::import::{
    ForServerImport, ImportContext, TakeoverProof, server_accept_import as accept_import,
  };
  pub use crate::persist::{
    ConsumedCheckNonce, ConsumedSignNonce, PersistedCheckNonce, PersistedSignNonce,
    SignNonceBinding, commit_for_job,
  };
  pub use crate::reshare::{
    Activation, Challenge, EnrollmentContext, EnrollmentInfo, EnrollmentRegistry, ForServer,
    IssuedChallenge, LookupError, MAX_KNOWN_SHARES, PreparedActivation, RegistryStatus,
    ServerCommitState, ServerCommitment, ServerEnrollment, ServerToNewDevice, known_shares_digest,
    server_commit as reshare_commit, server_respond as reshare_respond,
  };
  pub use crate::sign::{
    Commitment, Nonce, SignatureShare, aggregate, aggregate_id, sign_event, sign_event_id,
  };
  pub use crate::storage_check::{StorageChallenge, StorageCheck};
  pub use crate::sync::{ciphertext_hash, head_of, header_digest, header_hash, verify_header};
  pub use crate::wire::Wire;
}

pub use error::{Error, Result};
pub use event::{KIND_NIP46, SignedEvent, UnsignedEvent, verify_signature};
pub use rand_core::{CryptoRng, OsRng, RngCore};
pub use share::{KeyPurpose, PairId, PairShare, PublicKey, Role};
/// Wrapper that zeroizes on drop; [`import::import_nsec`] takes the `nsec` in one.
pub use zeroize::Zeroizing;

/// Version of this crate, as recorded in `Cargo.toml`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
