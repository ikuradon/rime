//! What the server writes to its store, and the one-time nonces it keeps
//! between requests (`docs/architecture.md` 2.4 U1-b, 4.1, 4.4.3).
//!
//! **REVIEW: own format and binding rules.**
//!
//! - [`ServerEnrollment`] records: `to_bytes` / `from_bytes` for pending,
//!   active and revoked. A pending record holds the server's pending secret
//!   (the store encrypts it, KMS is U3's) but **never a nonce**: an
//!   outstanding storage challenge kept inside a record in memory is dropped
//!   on `to_bytes`. Decoding re-runs the record's consistency checks (the
//!   pending share rebuilds into a valid server share whose pair id is the
//!   record's result pair).
//! - Storage-check nonces ([`PersistedCheckNonce`]): issued with the
//!   challenge by [`ServerEnrollment::issue_storage_challenge`], bound to the
//!   enrollment id and the `challenge_id`, kept only in the nonce table
//!   (outside backups). [`PersistedCheckNonce::open`] checks the binding and
//!   returns a [`ConsumedCheckNonce`], which is neither `Clone` nor
//!   serialisable; [`ServerEnrollment::activate_with`] uses it once.
//! - Signing nonces for jobs ([`PersistedSignNonce`]): made by
//!   [`commit_for_job`] and bound to account, pair, purpose, job id and
//!   fence ([`SignNonceBinding`]). [`PersistedSignNonce::open`] checks the
//!   binding and returns a [`ConsumedSignNonce`] (no `Clone`, no
//!   serialisation, no public constructor). For A it is the only thing
//!   [`sign_event_id`](crate::sign::sign_event_id) accepts; for B it turns
//!   into a [`Nonce`] for `sign_event`.
//!
//! What the types cannot enforce: that the store deletes a nonce before
//! using it (T1 of 4.4.3 reads it, deletes it and commits, and only then is
//! it opened), and that T1's conditions (lease, fence, the device key that
//! signed the request, the pair still active) held. The bytes are only as
//! one-time as the store makes them.
//!
//! ```compile_fail
//! // No public constructor: a consumed nonce comes only from `open`.
//! let _ = rime_core::persist::ConsumedSignNonce::new;
//! ```
//!
//! ```compile_fail
//! // Not `Clone`.
//! fn twice(n: rime_core::persist::ConsumedSignNonce) {
//!   let _ = (n.clone(), n);
//! }
//! ```

use frost_secp256k1_tr as frost;
use rand_core::{CryptoRng, RngCore};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::reshare::ServerEnrollment;
use crate::share::{KeyPurpose, PairId, PairShare, Role};
use crate::sign::{self, Commitment, Nonce};
use crate::storage_check::ServerCheckNonce;
use crate::wire::{HEADER_LEN, Kind, Reader, Wire, Writer};

/// Writes a server nonce: `pair ‖ purpose ‖ role ‖ FROST blob`. The
/// commitments inside FROST's blob are recomputed from the nonces on
/// reading, and the blob must re-encode to the same bytes.
pub(crate) fn write_nonce(w: &mut Writer, nonce: &Nonce) -> Result<()> {
  w.bytes(&nonce.pair.to_bytes());
  w.purpose(nonce.purpose);
  w.role(nonce.role);
  let blob = Zeroizing::new(nonce.nonces.serialize()?);
  w.blob(&blob)
}

/// Longest FROST nonce blob (two scalars, two points, FROST's header).
const MAX_NONCE_BLOB: usize = 256;
pub(crate) const NONCE_LEN: usize = 32 + 1 + 1 + 2 + MAX_NONCE_BLOB;

pub(crate) fn read_nonce(r: &mut Reader<'_>) -> Result<Nonce> {
  let pair = r.pair_id()?;
  let purpose = r.purpose()?;
  let role = r.role()?;
  if role != Role::Server {
    return Err(Error::Persist("only the server persists nonces"));
  }
  let blob = r.blob(MAX_NONCE_BLOB)?;
  let stored = frost::round1::SigningNonces::deserialize(blob)?;
  let nonces = frost::round1::SigningNonces::from_nonces(*stored.hiding(), *stored.binding());
  drop(stored);
  if Zeroizing::new(nonces.serialize()?).as_slice() != blob {
    return Err(Error::Encoding("not the canonical nonce encoding"));
  }
  Ok(Nonce {
    pair,
    purpose,
    role,
    nonces,
  })
}

/// A storage-check nonce as stored in the nonce table: bound to one
/// enrollment and one challenge. Secret; one use.
pub struct PersistedCheckNonce(Zeroizing<Vec<u8>>);

impl std::fmt::Debug for PersistedCheckNonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("PersistedCheckNonce(<redacted>)")
  }
}

const CHECK_NONCE_LEN: usize = HEADER_LEN + 32 + 32 + NONCE_LEN;

impl PersistedCheckNonce {
  pub(crate) fn new(
    enrollment_id: [u8; 32],
    challenge_id: [u8; 32],
    nonce: &ServerCheckNonce,
  ) -> Result<Self> {
    let mut w = Writer::new(Kind::CheckNonce, CHECK_NONCE_LEN);
    w.bytes(&enrollment_id);
    w.bytes(&challenge_id);
    write_nonce(&mut w, &nonce.nonce)?;
    Ok(Self(w.finish()))
  }

  /// The bytes to put in the nonce table (encrypted by the store).
  pub fn as_bytes(&self) -> &[u8] {
    &self.0
  }

  /// Opens a nonce read out of the nonce table (and deleted there, T1)
  /// for the enrollment and challenge the answer is for.
  ///
  /// # Errors
  ///
  /// [`Error::Persist`] if the bytes are bound to another enrollment or
  /// challenge; [`Error::Encoding`] for anything malformed.
  pub fn open(
    bytes: &[u8],
    enrollment_id: &[u8; 32],
    challenge_id: &[u8; 32],
  ) -> Result<ConsumedCheckNonce> {
    let mut r = Reader::open(bytes, Kind::CheckNonce, CHECK_NONCE_LEN)?;
    let stored_enrollment: [u8; 32] = r.array()?;
    let stored_challenge: [u8; 32] = r.array()?;
    let nonce = read_nonce(&mut r)?;
    r.finish()?;
    if !bool::from(stored_enrollment.ct_eq(enrollment_id))
      || !bool::from(stored_challenge.ct_eq(challenge_id))
    {
      return Err(Error::Persist("nonce is for another challenge"));
    }
    let commitment = nonce.commitment();
    Ok(ConsumedCheckNonce {
      enrollment_id: stored_enrollment,
      challenge_id: stored_challenge,
      nonce: ServerCheckNonce { nonce, commitment },
    })
  }
}

/// A storage-check nonce taken out of the nonce table, for
/// [`ServerEnrollment::activate_with`]. Neither `Clone` nor serialisable.
pub struct ConsumedCheckNonce {
  pub(crate) enrollment_id: [u8; 32],
  pub(crate) challenge_id: [u8; 32],
  pub(crate) nonce: ServerCheckNonce,
}

impl std::fmt::Debug for ConsumedCheckNonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("ConsumedCheckNonce(<redacted>)")
  }
}

/// What a job's signing nonce is bound to (`docs/architecture.md` 4.4.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SignNonceBinding {
  /// The account of the job.
  pub account: [u8; 32],
  /// The pair the nonce is for (the leasing device's pair of `purpose`).
  pub pair: PairId,
  /// A (the event's signature) or B (the response's).
  pub purpose: KeyPurpose,
  /// The job.
  pub job_id: [u8; 32],
  /// The lease's fence when the nonce was made.
  pub fence: u64,
}

impl SignNonceBinding {
  fn write(&self, w: &mut Writer) {
    w.bytes(&self.account);
    w.bytes(&self.pair.to_bytes());
    w.purpose(self.purpose);
    w.bytes(&self.job_id);
    w.u64(self.fence);
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      account: r.array()?,
      pair: r.pair_id()?,
      purpose: r.purpose()?,
      job_id: r.array()?,
      fence: r.u64()?,
    })
  }

  fn same(&self, other: &Self) -> bool {
    bool::from(self.account.ct_eq(&other.account))
      && self.pair == other.pair
      && self.purpose == other.purpose
      && bool::from(self.job_id.ct_eq(&other.job_id))
      && self.fence == other.fence
  }
}

/// A job's signing nonce as stored in the nonce table. Secret; one use.
pub struct PersistedSignNonce(Zeroizing<Vec<u8>>);

impl std::fmt::Debug for PersistedSignNonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("PersistedSignNonce(<redacted>)")
  }
}

const SIGN_NONCE_LEN: usize = HEADER_LEN + 32 + 32 + 1 + 32 + 8 + NONCE_LEN;

/// Round 1 of a job's signature, on the server: a fresh nonce for `share`
/// (the leasing device's pair, server side), bound to the job and the
/// lease's fence, already in its storage form, and the commitment to send
/// in the claim (`JobClaim::signer_commitment` / `user_commitment`). The
/// nonce itself never exists outside these bytes until
/// [`PersistedSignNonce::open`].
///
/// # Errors
///
/// [`Error::WrongRole`] for a device share.
pub fn commit_for_job<R: RngCore + CryptoRng>(
  share: &PairShare,
  account: [u8; 32],
  job_id: [u8; 32],
  fence: u64,
  rng: &mut R,
) -> Result<(PersistedSignNonce, Commitment)> {
  if share.role() != Role::Server {
    return Err(Error::WrongRole("only the server keeps job nonces"));
  }
  let (nonce, commitment) = sign::commit(share, rng);
  let binding = SignNonceBinding {
    account,
    pair: share.pair_id(),
    purpose: share.purpose(),
    job_id,
    fence,
  };
  let mut w = Writer::new(Kind::SignNonce, SIGN_NONCE_LEN);
  binding.write(&mut w);
  write_nonce(&mut w, &nonce)?;
  drop(nonce);
  Ok((PersistedSignNonce(w.finish()), commitment))
}

impl PersistedSignNonce {
  /// The bytes to put in the nonce table (encrypted by the store).
  pub fn as_bytes(&self) -> &[u8] {
    &self.0
  }

  /// Opens a nonce read out of the nonce table (and deleted there, T1),
  /// for the job step the server is handling: `expected` is built from the
  /// job, the lease and the pair the store holds, not from the request.
  ///
  /// # Errors
  ///
  /// [`Error::Persist`] if the bytes are bound to anything else;
  /// [`Error::Encoding`] for anything malformed.
  pub fn open(bytes: &[u8], expected: &SignNonceBinding) -> Result<ConsumedSignNonce> {
    let mut r = Reader::open(bytes, Kind::SignNonce, SIGN_NONCE_LEN)?;
    let binding = SignNonceBinding::read(&mut r)?;
    let nonce = read_nonce(&mut r)?;
    r.finish()?;
    if !binding.same(expected) || nonce.pair != binding.pair || nonce.purpose != binding.purpose {
      return Err(Error::Persist("nonce is for another job, lease or pair"));
    }
    Ok(ConsumedSignNonce { binding, nonce })
  }
}

/// A job's signing nonce taken out of the nonce table. Neither `Clone` nor
/// serialisable, and only [`PersistedSignNonce::open`] makes one.
pub struct ConsumedSignNonce {
  binding: SignNonceBinding,
  nonce: Nonce,
}

impl std::fmt::Debug for ConsumedSignNonce {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("ConsumedSignNonce")
      .field("binding", &self.binding)
      .finish_non_exhaustive()
  }
}

impl ConsumedSignNonce {
  /// What it is bound to.
  pub const fn binding(&self) -> &SignNonceBinding {
    &self.binding
  }

  /// B only: the nonce for `sign::sign_event` on the response event (which
  /// the server sees whole, and whose kind the policy checks). A's nonces go
  /// to [`sign_event_id`](crate::sign::sign_event_id) only.
  ///
  /// # Errors
  ///
  /// [`Error::PurposeMismatch`] for an A nonce.
  pub fn into_signer_nonce(self) -> Result<Nonce> {
    if self.binding.purpose != KeyPurpose::Signer {
      return Err(Error::PurposeMismatch);
    }
    Ok(self.nonce)
  }

  pub(crate) fn into_user_nonce(self) -> Result<Nonce> {
    if self.binding.purpose != KeyPurpose::User {
      return Err(Error::PurposeMismatch);
    }
    Ok(self.nonce)
  }
}

/// Info (with a source pair), state, and the larger state body (pending:
/// context digest, secret, device share).
const ENROLLMENT_MAX: usize = HEADER_LEN + 32 + 32 + 1 + 32 + 1 + 32 + 32 + 1 + 32 + 32 + 33;

impl Wire for ServerEnrollment {
  const KIND: Kind = Kind::ServerEnrollment;
  const MAX_LEN: usize = ENROLLMENT_MAX;

  fn write(&self, w: &mut Writer) -> Result<()> {
    self.write_record(w)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Self::read_record(r)
  }
}
