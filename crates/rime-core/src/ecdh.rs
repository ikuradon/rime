//! Cooperative ECDH with the user key A.
//!
//! For a peer public key `P` (x-only, lifted to even y), the server returns
//! `Q_S = λ_S·s·P` plus a Chaum-Pedersen DLEQ proof that `log_G(λ_S·S) =
//! log_P(Q_S)`, where `S` is the server's verifying share of this pair. The
//! device checks the proof, adds its own `λ_D·d·P` and takes the x coordinate
//! of the sum `x·P`, which equals the ordinary single-key ECDH result
//! (`peer_secret · A`). The x coordinate is the same for `P` and `-P` and for
//! `x` and `-x`, so neither the peer's y parity nor the even-y normalisation of
//! A changes the result.
//!
//! Only the device may complete the ECDH: the server never learns the shared
//! secret. The DLEQ proof comes from serai's `dleq` crate (audited); the
//! transcript layout below is ours (REVIEW).

use dleq::DLEqProof;
use flexible_transcript::{RecommendedTranscript, Transcript};
use k256::ProjectivePoint;
use k256::elliptic_curve::Group;
use rand_core::{CryptoRng, RngCore};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};

/// The x coordinate of the ECDH point (NIP-04 key / NIP-44 HKDF input),
/// tagged with the key it came from so that A's and B's results cannot be
/// used for each other's encryption paths.
pub struct SharedSecret {
  purpose: KeyPurpose,
  x: Zeroizing<[u8; 32]>,
}

impl SharedSecret {
  /// The raw x coordinate. Handle with care.
  pub fn x_coordinate(&self) -> &[u8; 32] {
    &self.x
  }

  /// The key (A or B) this secret was computed with.
  pub const fn purpose(&self) -> KeyPurpose {
    self.purpose
  }
}

impl std::fmt::Debug for SharedSecret {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("SharedSecret(<redacted>)")
  }
}

/// The server's partial ECDH point with its proof.
#[derive(Clone, Debug)]
pub struct Partial {
  peer: PublicKey,
  point: ProjectivePoint,
  proof: DLEqProof<ProjectivePoint>,
}

impl Partial {
  /// Encoded partial point (33 bytes) and proof (64 bytes) for transport.
  ///
  /// # Errors
  ///
  /// Fails only for the identity point, which a valid partial never is.
  pub fn to_bytes(&self) -> Result<Vec<u8>> {
    let mut out = point::encode_point(&self.point)?.to_vec();
    out.extend_from_slice(&self.proof.serialize());
    Ok(out)
  }

  /// Parses [`Partial::to_bytes`] for the given peer.
  ///
  /// # Errors
  ///
  /// Fails on a wrong length, an invalid point or an invalid proof encoding.
  pub fn from_bytes(peer: PublicKey, bytes: &[u8]) -> Result<Self> {
    if bytes.len() != 33 + 64 {
      return Err(Error::Encoding("partial length"));
    }
    let (p, mut rest) = bytes.split_at(33);
    let proof = DLEqProof::read(&mut rest).map_err(|_| Error::Encoding("proof"))?;
    Ok(Self {
      peer,
      point: point::decode_point(p)?,
      proof,
    })
  }
}

fn transcript(share: &PairShare, peer: PublicKey) -> RecommendedTranscript {
  let mut t = RecommendedTranscript::new(b"rime/ecdh-dleq/v1");
  t.append_message(b"purpose", share.purpose().label());
  t.append_message(b"group_key", share.public_key().to_bytes());
  t.append_message(b"peer", peer.to_bytes());
  t
}

/// Server side: `λ_S·s·P` with a DLEQ proof. Refuses on a device share.
///
/// # Errors
///
/// Fails on a device share or an invalid peer key.
pub fn server_partial<R: RngCore + CryptoRng>(
  share: &PairShare,
  peer: PublicKey,
  rng: &mut R,
) -> Result<Partial> {
  if share.role() != Role::Server {
    return Err(Error::WrongRole("only the server produces a partial"));
  }
  let p = peer.point()?;
  let weighted = Zeroizing::new(*share.secret_scalar()? * point::lagrange(Role::Server));
  let point = p * *weighted;
  let proof = DLEqProof::prove(
    rng,
    &mut transcript(share, peer),
    &[ProjectivePoint::GENERATOR, p],
    &weighted,
  );
  Ok(Partial { peer, point, proof })
}

/// Device side: checks the server's partial and completes the ECDH with
/// `expected_peer`, the peer the caller asked for (not the one the response
/// claims).
///
/// # Errors
///
/// Fails on a server share, a partial for another peer, an invalid proof
/// ([`Error::InvalidProof`]) or a degenerate result.
pub fn device_complete(
  share: &PairShare,
  expected_peer: PublicKey,
  server: &Partial,
) -> Result<SharedSecret> {
  if share.role() != Role::Device {
    return Err(Error::WrongRole("only the device completes the ECDH"));
  }
  if server.peer != expected_peer {
    return Err(Error::Policy("partial is for another peer"));
  }
  let p = server.peer.point()?;
  let server_public = share.verifying_point(Role::Server)? * point::lagrange(Role::Server);
  server
    .proof
    .verify(
      &mut transcript(share, server.peer),
      &[ProjectivePoint::GENERATOR, p],
      &[server_public, server.point],
    )
    .map_err(|_| Error::InvalidProof)?;
  let weighted = Zeroizing::new(*share.secret_scalar()? * point::lagrange(Role::Device));
  let shared = p * *weighted + server.point;
  if bool::from(shared.is_identity()) {
    return Err(Error::InvalidPublicKey);
  }
  Ok(SharedSecret {
    purpose: share.purpose(),
    x: Zeroizing::new(point::x_only(&shared)),
  })
}
