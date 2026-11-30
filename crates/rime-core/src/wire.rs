//! Versioned binary encoding of every `rime-core` message that crosses to
//! the other party (`docs/architecture.md` 2.4, U1-a). The API carries
//! these bytes as opaque base64url (`rime_api::B64`); JS never parses them.
//!
//! **REVIEW: own format.** Every message starts with a 6-byte header
//! `"rime" ‖ kind ‖ version` ([`Kind`], version 1), followed by fixed-length
//! fields or, for the one list (`ForNewDevice`'s known shares), a 2-byte
//! count. Decoding:
//!
//! - checks the total length against the type's [`Wire::MAX_LEN`] **before**
//!   anything else, and a list's count against its limit
//!   ([`MAX_KNOWN_SHARES`]) before allocating;
//! - accepts exactly one encoding per value: points must be the strict,
//!   canonical compressed SEC1 form (`02`/`03`, not the identity), scalars
//!   below the group order, x-only keys on the curve, no trailing bytes;
//!   FROST's own blobs (DKG packages) are decoded and re-encoded, and the
//!   bytes must be equal;
//! - checks nothing beyond the form: what a message means (which enrollment
//!   it belongs to, whether a share matches) is checked by the protocol
//!   step that uses it, as before.
//!
//! Secret messages (`Round2Package`, `ForServerImport`, `ForNewDevice`,
//! `ForServer`, `ServerToNewDevice`) encode into a [`Zeroizing`] buffer;
//! every message does, so the signature is the same for all. The kinds are
//! distinct per type and per storage form (`persist`), so bytes of one
//! message never decode as another.

use dleq::DLEqProof;
use frost_secp256k1_tr as frost;
use k256::{ProjectivePoint, Scalar};
use zeroize::Zeroizing;

use crate::dkg::{Round1Package, Round2Package};
use crate::ecdh::Partial;
use crate::error::{Error, Result};
use crate::import::{ForServerImport, ImportContext};
use crate::point;
use crate::reshare::{
  EnrollmentContext, ForNewDevice, ForServer, MAX_KNOWN_SHARES, ServerCommitment, ServerToNewDevice,
};
use crate::share::{KeyPurpose, PairId, PublicKey, Role};
use crate::sign::{Commitment, SignatureShare};
use crate::storage_check::{Confirmation, StorageChallenge, StorageCheck};

/// First bytes of every encoding.
const MAGIC: &[u8; 4] = b"rime";
/// The only version so far.
pub(crate) const VERSION: u8 = 1;
/// `MAGIC ‖ kind ‖ version`.
pub(crate) const HEADER_LEN: usize = 6;

/// What a byte string is. One value per message type and per storage form;
/// never reused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
#[non_exhaustive]
pub enum Kind {
  /// `dkg::Round1Package` (public).
  DkgRound1 = 1,
  /// `dkg::Round2Package` (secret).
  DkgRound2 = 2,
  /// `import::ForServerImport` (secret).
  ForServerImport = 3,
  /// `reshare::ServerCommitment` (public).
  ServerCommitment = 4,
  /// `reshare::ForNewDevice` (secret, sealed to the new device).
  ForNewDevice = 5,
  /// `reshare::ForServer` (secret).
  ForServer = 6,
  /// `reshare::ServerToNewDevice` (secret).
  ServerToNewDevice = 7,
  /// `storage_check::StorageChallenge` (public).
  StorageChallenge = 8,
  /// `storage_check::StorageCheck` (public).
  StorageCheck = 9,
  /// `sign::Commitment` (public).
  Commitment = 10,
  /// `sign::SignatureShare` (public).
  SignatureShare = 11,
  /// `ecdh::Partial` (public).
  EcdhPartial = 12,
  /// `reshare::EnrollmentContext` (public).
  EnrollmentContext = 13,
  /// `import::ImportContext` (public).
  ImportContext = 14,
  /// `device_key::DeviceKey`, exported for local storage (secret).
  DeviceKeySecret = 15,
  /// `channel::SealedBox` ciphertext (opaque).
  Sealed = 16,
  /// `persist`: a server enrollment record (secret while pending).
  ServerEnrollment = 32,
  /// `persist`: a storage-check nonce (secret, one use).
  CheckNonce = 33,
  /// `persist`: a signing nonce bound to a job (secret, one use).
  SignNonce = 34,
  /// `import::TakeoverProof` (public).
  TakeoverProof = 48,
  /// `sync`: an epoch's keys sealed to one member (opaque).
  SyncKeyWrap = 64,
  /// `sync`: a record's or checkpoint's ciphertext (opaque).
  SyncRecord = 65,
  /// `sync`: a decrypted checkpoint (inside the ciphertext).
  CheckpointBody = 66,
  /// `sync`: a checkpoint's data (public publishers, then the ciphertext).
  CheckpointData = 67,
  /// `sync::TrustAnchor` (public; kept by a device, sent in pairing).
  TrustAnchor = 68,
  /// `sync::RecoveryGrant` (public).
  RecoveryGrant = 69,
  /// `channel`: the plaintext of a pairing box (`ForNewDevice` and the
  /// sender's trust anchor).
  PairingBundle = 17,
  /// `channel`: the B-only pairing plaintext, prefixed with the retained A pair ID.
  PairingBundleB = 18,
}

/// A message with a fixed binary encoding.
pub trait Wire: Sized {
  /// Its kind byte.
  const KIND: Kind;
  /// Longest valid encoding, header included. Longer input is refused
  /// before it is looked at.
  const MAX_LEN: usize;

  /// The encoding (header included).
  ///
  /// # Errors
  ///
  /// Fails only for values that cannot exist after the checks that built
  /// them (an identity point, a FROST serialisation error).
  fn to_bytes(&self) -> Result<Zeroizing<Vec<u8>>> {
    let mut w = Writer::new(Self::KIND, Self::MAX_LEN);
    self.write(&mut w)?;
    Ok(w.finish())
  }

  /// Decodes [`Wire::to_bytes`]: the header, the length bound, the
  /// canonical form of every field and no trailing bytes.
  ///
  /// # Errors
  ///
  /// [`Error::Encoding`] (or a key/point error) for anything else.
  fn from_bytes(bytes: &[u8]) -> Result<Self> {
    let mut r = Reader::open(bytes, Self::KIND, Self::MAX_LEN)?;
    let value = Self::read(&mut r)?;
    r.finish()?;
    Ok(value)
  }

  #[doc(hidden)]
  fn write(&self, w: &mut Writer) -> Result<()>;
  #[doc(hidden)]
  fn read(r: &mut Reader<'_>) -> Result<Self>;
}

/// Builds an encoding into a wiped buffer. The buffer never reallocates
/// in place: it starts at the encoding's maximum length, and if a write
/// would still exceed it, the bytes move into a larger new buffer and the
/// old one is wiped before it is freed (a plain `Vec` would leave the
/// secret part of a half-written encoding in freed memory).
#[doc(hidden)]
#[derive(Debug)]
pub struct Writer(Zeroizing<Vec<u8>>);

impl Writer {
  /// A writer for an encoding of at most `max_len` bytes (header
  /// included).
  pub(crate) fn new(kind: Kind, max_len: usize) -> Self {
    let mut buf = Zeroizing::new(Vec::with_capacity(max_len.max(HEADER_LEN)));
    buf.extend_from_slice(MAGIC);
    buf.push(kind as u8);
    buf.push(VERSION);
    Self(buf)
  }

  pub(crate) fn finish(self) -> Zeroizing<Vec<u8>> {
    self.0
  }

  /// Room for `extra` more bytes without a reallocation of the buffer
  /// that holds what was written so far.
  fn reserve(&mut self, extra: usize) {
    let needed = self.0.len().saturating_add(extra);
    if needed > self.0.capacity() {
      let mut larger = Zeroizing::new(Vec::with_capacity(needed.max(2 * self.0.capacity())));
      larger.extend_from_slice(&self.0);
      // The old buffer is wiped (its whole capacity) when it is dropped here.
      self.0 = larger;
    }
  }

  pub(crate) fn bytes(&mut self, b: &[u8]) {
    self.reserve(b.len());
    self.0.extend_from_slice(b);
  }

  pub(crate) fn u8(&mut self, v: u8) {
    self.bytes(&[v]);
  }

  #[cfg(all(test, not(target_arch = "wasm32")))]
  pub(crate) fn capacity(&self) -> usize {
    self.0.capacity()
  }

  pub(crate) fn u16(&mut self, v: u16) {
    self.bytes(&v.to_be_bytes());
  }

  pub(crate) fn u64(&mut self, v: u64) {
    self.bytes(&v.to_be_bytes());
  }

  pub(crate) fn point(&mut self, p: &ProjectivePoint) -> Result<()> {
    self.bytes(&point::encode_point(p)?);
    Ok(())
  }

  pub(crate) fn scalar(&mut self, s: &Scalar) {
    let bytes = Zeroizing::new(s.to_bytes());
    self.bytes(bytes.as_slice());
  }

  pub(crate) fn purpose(&mut self, p: KeyPurpose) {
    self.u8(purpose_byte(p));
  }

  pub(crate) fn role(&mut self, r: Role) {
    self.u8(r.id_u16().to_be_bytes()[1]);
  }

  /// A length-prefixed (2 bytes) blob, for FROST's own encodings.
  pub(crate) fn blob(&mut self, b: &[u8]) -> Result<()> {
    let len = u16::try_from(b.len()).map_err(|_| Error::Encoding("blob too long"))?;
    self.u16(len);
    self.bytes(b);
    Ok(())
  }
}

/// Reads an encoding; every read checks the remaining length.
#[doc(hidden)]
#[derive(Debug)]
pub struct Reader<'a> {
  rest: &'a [u8],
}

impl<'a> Reader<'a> {
  /// Checks the length bound and the header.
  pub(crate) fn open(bytes: &'a [u8], kind: Kind, max_len: usize) -> Result<Self> {
    if bytes.len() > max_len {
      return Err(Error::Encoding("message too long"));
    }
    let (header, rest) = bytes
      .split_first_chunk::<HEADER_LEN>()
      .ok_or(Error::Encoding("message too short"))?;
    if &header[..4] != MAGIC {
      return Err(Error::Encoding("not a rime message"));
    }
    if header[4] != kind as u8 {
      return Err(Error::Encoding("another kind of message"));
    }
    if header[5] != VERSION {
      return Err(Error::Encoding("unknown version"));
    }
    Ok(Self { rest })
  }

  /// A reader over bytes without a header (an inner, fixed layout).
  pub(crate) const fn raw(bytes: &'a [u8]) -> Self {
    Self { rest: bytes }
  }

  pub(crate) fn finish(self) -> Result<()> {
    if self.rest.is_empty() {
      Ok(())
    } else {
      Err(Error::Encoding("trailing bytes"))
    }
  }

  pub(crate) const fn remaining(&self) -> usize {
    self.rest.len()
  }

  pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8]> {
    if self.rest.len() < n {
      return Err(Error::Encoding("message too short"));
    }
    let (head, rest) = self.rest.split_at(n);
    self.rest = rest;
    Ok(head)
  }

  pub(crate) fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
    let (head, rest) = self
      .rest
      .split_first_chunk::<N>()
      .ok_or(Error::Encoding("message too short"))?;
    self.rest = rest;
    Ok(*head)
  }

  pub(crate) fn u8(&mut self) -> Result<u8> {
    Ok(self.array::<1>()?[0])
  }

  pub(crate) fn u16(&mut self) -> Result<u16> {
    Ok(u16::from_be_bytes(self.array()?))
  }

  pub(crate) fn u64(&mut self) -> Result<u64> {
    Ok(u64::from_be_bytes(self.array()?))
  }

  /// Strict canonical compressed SEC1, not the identity.
  pub(crate) fn point(&mut self) -> Result<ProjectivePoint> {
    point::decode_point(self.take(33)?)
  }

  /// A scalar below the group order (zero allowed; callers that need a
  /// non-zero value check it).
  pub(crate) fn scalar(&mut self) -> Result<Zeroizing<Scalar>> {
    point::scalar_from_be(self.take(32)?)
  }

  pub(crate) fn public_key(&mut self) -> Result<PublicKey> {
    PublicKey::from_bytes(self.array()?)
  }

  pub(crate) fn pair_id(&mut self) -> Result<PairId> {
    Ok(PairId::from_bytes(self.array()?))
  }

  pub(crate) fn purpose(&mut self) -> Result<KeyPurpose> {
    match self.u8()? {
      1 => Ok(KeyPurpose::User),
      2 => Ok(KeyPurpose::Signer),
      _ => Err(Error::Encoding("bad purpose")),
    }
  }

  pub(crate) fn role(&mut self) -> Result<Role> {
    match self.u8()? {
      1 => Ok(Role::Device),
      2 => Ok(Role::Server),
      _ => Err(Error::Encoding("bad role")),
    }
  }

  pub(crate) fn bool(&mut self) -> Result<bool> {
    match self.u8()? {
      0 => Ok(false),
      1 => Ok(true),
      _ => Err(Error::Encoding("bad flag")),
    }
  }

  pub(crate) fn blob(&mut self, max: usize) -> Result<&'a [u8]> {
    let len = usize::from(self.u16()?);
    if len > max {
      return Err(Error::Encoding("blob too long"));
    }
    self.take(len)
  }
}

pub(crate) const fn purpose_byte(p: KeyPurpose) -> u8 {
  match p {
    KeyPurpose::User => 1,
    KeyPurpose::Signer => 2,
  }
}

/// A FROST blob must re-encode to the same bytes (one encoding per value).
fn canonical(got: &[u8], again: &[u8]) -> Result<()> {
  if got == again {
    Ok(())
  } else {
    Err(Error::Encoding("not the canonical encoding"))
  }
}

/// Exact length of FROST's encoding of a 2-of-2 round-1 package: FROST's
/// header (5), the coefficient count (1, = 2), two commitments (2 × 33) and
/// the proof of knowledge (1 + 32 + 32: its length varint, the x-only R and
/// z). Checked before FROST decodes it, so FROST never reads past these
/// bytes. The length alone does not fix the count inside them;
/// [`ROUND1_COUNT_AT`] does.
pub(crate) const ROUND1_BLOB_LEN: usize = 5 + 1 + 2 * 33 + 33 + 32;
/// Where the coefficient count sits in that blob: right after FROST's
/// header (format version, 1, and ciphersuite ID, 4). frost-core 3.0.0
/// encodes with postcard, which writes a `Vec`'s length as a LEB128 varint,
/// so the one canonical encoding of 2 is the single byte
/// [`ROUND1_COUNT`].
pub(crate) const ROUND1_COUNT_AT: usize = 5;
/// The coefficient count of a 2-of-2 commitment, as its one varint byte.
const ROUND1_COUNT: u8 = 2;
/// Exact length of FROST's encoding of a round-2 package: header and one
/// scalar.
pub(crate) const ROUND2_BLOB_LEN: usize = 5 + 32;

fn exact_blob<'a>(r: &mut Reader<'a>, len: usize) -> Result<&'a [u8]> {
  let blob = r.blob(len)?;
  if blob.len() == len {
    Ok(blob)
  } else {
    Err(Error::Encoding("not a 2-of-2 DKG package"))
  }
}

impl Wire for Round1Package {
  const KIND: Kind = Kind::DkgRound1;
  const MAX_LEN: usize = HEADER_LEN + 2 + ROUND1_BLOB_LEN;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.blob(&self.serialize()?)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let blob = exact_blob(r, ROUND1_BLOB_LEN)?;
    // The count is ours to check before FROST reads it (issue #125): any
    // other byte is another count, or a varint that goes on, and FROST is
    // never handed it.
    if blob.get(ROUND1_COUNT_AT) != Some(&ROUND1_COUNT) {
      return Err(Error::Encoding("round 1 coefficient count is not 2"));
    }
    let package = Self::deserialize(blob)?;
    // Still checked on what FROST decoded (and the canonical re-encoding
    // below), in case its encoding moves the count.
    if package.commitment().coefficients().len() != 2 {
      return Err(Error::Encoding("a 2-of-2 commitment has two coefficients"));
    }
    canonical(blob, &package.serialize()?)?;
    Ok(package)
  }
}

impl Wire for Round2Package {
  const KIND: Kind = Kind::DkgRound2;
  const MAX_LEN: usize = HEADER_LEN + 2 + ROUND2_BLOB_LEN;

  fn write(&self, w: &mut Writer) -> Result<()> {
    let blob = Zeroizing::new(self.serialize()?);
    w.blob(&blob)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let blob = exact_blob(r, ROUND2_BLOB_LEN)?;
    let package = Self::deserialize(blob)?;
    canonical(blob, &Zeroizing::new(package.serialize()?))?;
    Ok(package)
  }
}

impl Wire for Commitment {
  const KIND: Kind = Kind::Commitment;
  const MAX_LEN: usize = HEADER_LEN + 1 + 33 + 33;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.role(self.role);
    w.bytes(&self.commitments.hiding().serialize()?);
    w.bytes(&self.commitments.binding().serialize()?);
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let role = r.role()?;
    let mut nonce = || -> Result<frost::round1::NonceCommitment> {
      let bytes = r.take(33)?;
      // Strict SEC1 first: FROST's own decoder is not ours to vouch for.
      point::decode_point(bytes)?;
      Ok(frost::round1::NonceCommitment::deserialize(bytes)?)
    };
    let hiding = nonce()?;
    let binding = nonce()?;
    Ok(Self {
      role,
      commitments: frost::round1::SigningCommitments::new(hiding, binding),
    })
  }
}

impl Wire for SignatureShare {
  const KIND: Kind = Kind::SignatureShare;
  const MAX_LEN: usize = HEADER_LEN + 1 + 32;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.role(self.role);
    w.bytes(&self.share.serialize());
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let role = r.role()?;
    let bytes = r.take(32)?;
    point::scalar_from_be(bytes)?;
    Ok(Self {
      role,
      share: frost::round2::SignatureShare::deserialize(bytes)?,
    })
  }
}

impl Partial {
  /// Longest encoding.
  pub const MAX_LEN: usize = HEADER_LEN + 33 + 64;

  /// Versioned encoding (header, partial point, proof) for transport.
  ///
  /// # Errors
  ///
  /// Fails only for the identity point, which a valid partial never is.
  pub fn to_bytes(&self) -> Result<Vec<u8>> {
    let mut w = Writer::new(Kind::EcdhPartial, Self::MAX_LEN);
    w.point(&self.point)?;
    w.bytes(&self.proof.serialize());
    Ok(w.finish().to_vec())
  }

  /// Parses [`Partial::to_bytes`] for the peer the caller asked about (the
  /// encoding does not name it).
  ///
  /// # Errors
  ///
  /// Fails on a wrong length or header, a non-canonical point or proof.
  pub fn from_bytes(peer: PublicKey, bytes: &[u8]) -> Result<Self> {
    let mut r = Reader::open(bytes, Kind::EcdhPartial, Self::MAX_LEN)?;
    let point = r.point()?;
    let proof = read_proof(&mut r)?;
    r.finish()?;
    Ok(Self { peer, point, proof })
  }
}

/// A one-generator DLEQ proof (`c ‖ s`, 64 bytes), canonical.
pub(crate) fn read_proof(r: &mut Reader<'_>) -> Result<DLEqProof<ProjectivePoint>> {
  let bytes = r.take(64)?;
  let mut cursor = bytes;
  let proof = DLEqProof::read(&mut cursor).map_err(|_| Error::Encoding("proof"))?;
  if !cursor.is_empty() {
    return Err(Error::Encoding("proof"));
  }
  canonical(bytes, &proof.serialize())?;
  Ok(proof)
}

pub(crate) const ENROLLMENT_CONTEXT_LEN: usize = 32 + 1 + 32 + 32 + 32 + 32 + 32;

impl Wire for EnrollmentContext {
  const KIND: Kind = Kind::EnrollmentContext;
  const MAX_LEN: usize = HEADER_LEN + ENROLLMENT_CONTEXT_LEN;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.account);
    w.purpose(self.purpose);
    w.bytes(&self.group_key.to_bytes());
    w.bytes(&self.source_pair.to_bytes());
    w.bytes(&self.enrollment_id);
    w.bytes(&self.new_device_key.to_bytes());
    w.bytes(&self.known_shares);
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      account: r.array()?,
      purpose: r.purpose()?,
      group_key: r.public_key()?,
      source_pair: r.pair_id()?,
      enrollment_id: r.array()?,
      new_device_key: r.public_key()?,
      known_shares: r.array()?,
    })
  }
}

impl Wire for ImportContext {
  const KIND: Kind = Kind::ImportContext;
  const MAX_LEN: usize = HEADER_LEN + 32 + 32 + 32;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.account);
    w.bytes(&self.enrollment_id);
    w.bytes(&self.group_key.to_bytes());
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      account: r.array()?,
      enrollment_id: r.array()?,
      group_key: r.public_key()?,
    })
  }
}

impl Wire for ForServerImport {
  const KIND: Kind = Kind::ForServerImport;
  const MAX_LEN: usize = HEADER_LEN + 96 + 32 + 33 + 33;

  fn write(&self, w: &mut Writer) -> Result<()> {
    self.ctx.write(w)?;
    w.scalar(&self.secret);
    w.point(&self.device_share)?;
    w.point(&self.server_share)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      ctx: ImportContext::read(r)?,
      secret: r.scalar()?,
      device_share: r.point()?,
      server_share: r.point()?,
    })
  }
}

impl Wire for ServerCommitment {
  const KIND: Kind = Kind::ServerCommitment;
  const MAX_LEN: usize = HEADER_LEN + 64;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.ctx_digest);
    w.bytes(&self.hash);
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      ctx_digest: r.array()?,
      hash: r.array()?,
    })
  }
}

impl Wire for ForNewDevice {
  const KIND: Kind = Kind::ForNewDevice;
  const MAX_LEN: usize =
    HEADER_LEN + ENROLLMENT_CONTEXT_LEN + 32 + 3 * 33 + 64 + 2 + MAX_KNOWN_SHARES * 33;

  fn write(&self, w: &mut Writer) -> Result<()> {
    self.ctx.write(w)?;
    w.scalar(&self.blinded);
    w.point(&self.delta_point)?;
    w.point(&self.source_device)?;
    w.point(&self.source_server)?;
    self.server_commitment.write(w)?;
    let count =
      u16::try_from(self.known_device_shares.len()).map_err(|_| Error::Encoding("too many"))?;
    w.u16(count);
    for share in &self.known_device_shares {
      w.bytes(share);
    }
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let ctx = EnrollmentContext::read(r)?;
    let blinded = r.scalar()?;
    let delta_point = r.point()?;
    let source_device = r.point()?;
    let source_server = r.point()?;
    let server_commitment = ServerCommitment::read(r)?;
    let count = usize::from(r.u16()?);
    if count > MAX_KNOWN_SHARES {
      return Err(Error::Encoding("too many known shares"));
    }
    if r.remaining() != count * 33 {
      return Err(Error::Encoding("known shares do not match their count"));
    }
    let mut known_device_shares = Vec::with_capacity(count);
    for _ in 0..count {
      let share: [u8; 33] = r.array()?;
      point::decode_point(&share)?;
      known_device_shares.push(share);
    }
    Ok(Self {
      ctx,
      blinded,
      delta_point,
      source_device,
      source_server,
      server_commitment,
      known_device_shares,
    })
  }
}

impl Wire for ForServer {
  const KIND: Kind = Kind::ForServer;
  const MAX_LEN: usize = HEADER_LEN + 32 + 32;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.ctx_digest);
    w.scalar(&self.delta);
    Ok(())
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      ctx_digest: r.array()?,
      delta: r.scalar()?,
    })
  }
}

impl Wire for ServerToNewDevice {
  const KIND: Kind = Kind::ServerToNewDevice;
  const MAX_LEN: usize = HEADER_LEN + 32 + 32 + 33;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.ctx_digest);
    w.scalar(&self.epsilon);
    w.point(&self.server_share)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      ctx_digest: r.array()?,
      epsilon: r.scalar()?,
      server_share: r.point()?,
    })
  }
}

const COMMITMENT_BODY: usize = Commitment::MAX_LEN - HEADER_LEN;
const SIGNATURE_SHARE_BODY: usize = SignatureShare::MAX_LEN - HEADER_LEN;
const CHALLENGE_BODY: usize = 32 + 32 + 32 + COMMITMENT_BODY;

impl Wire for StorageChallenge {
  const KIND: Kind = Kind::StorageChallenge;
  const MAX_LEN: usize = HEADER_LEN + CHALLENGE_BODY;

  fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.challenge_id);
    w.bytes(&self.ctx_digest);
    w.bytes(&self.result_pair.to_bytes());
    self.server.write(w)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      challenge_id: r.array()?,
      ctx_digest: r.array()?,
      result_pair: r.pair_id()?,
      server: Commitment::read(r)?,
    })
  }
}

impl Wire for StorageCheck {
  const KIND: Kind = Kind::StorageCheck;
  const MAX_LEN: usize =
    HEADER_LEN + CHALLENGE_BODY + 32 + 33 + 64 + COMMITMENT_BODY + SIGNATURE_SHARE_BODY;

  fn write(&self, w: &mut Writer) -> Result<()> {
    self.challenge.write(w)?;
    w.bytes(&self.confirmation.ctx_digest);
    w.point(&self.confirmation.device_share)?;
    w.bytes(&self.confirmation.proof.serialize());
    self.device.write(w)?;
    self.share.write(w)
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    let challenge = StorageChallenge::read(r)?;
    let confirmation = Confirmation {
      ctx_digest: r.array()?,
      device_share: r.point()?,
      proof: read_proof(r)?,
    };
    Ok(Self {
      challenge,
      confirmation,
      device: Commitment::read(r)?,
      share: SignatureShare::read(r)?,
    })
  }
}
