//! Conversions between FROST types and `k256` points/scalars, and the
//! Lagrange coefficients of the fixed 2-of-2 layout.
//!
//! REVIEW: small hand-written glue. FROST keeps its scalar/element accessors
//! behind the unstable `internals` feature, so everything goes through the
//! public (de)serialisation instead.

use frost_secp256k1_tr as frost;
use k256::elliptic_curve::PrimeField;
use k256::elliptic_curve::group::GroupEncoding;
use k256::elliptic_curve::point::AffineCoordinates;
use k256::elliptic_curve::sec1::ToEncodedPoint;
use k256::{ProjectivePoint, PublicKey, Scalar};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::share::Role;

/// The signing share as a `k256` scalar. The copy is zeroized on drop.
pub(crate) fn share_scalar(share: &frost::keys::SigningShare) -> Result<Zeroizing<Scalar>> {
  let bytes = Zeroizing::new(share.serialize());
  scalar_from_be(&bytes)
}

/// A `k256` scalar as a FROST signing share.
pub(crate) fn signing_share(scalar: &Scalar) -> Result<frost::keys::SigningShare> {
  let bytes = Zeroizing::new(scalar.to_bytes());
  Ok(frost::keys::SigningShare::deserialize(bytes.as_slice())?)
}

/// Big-endian bytes as a scalar, rejecting values `>= n`. The input is
/// borrowed (no named copy); `from_repr` takes its field bytes by value, and
/// that temporary is not wiped (best effort).
pub(crate) fn scalar_from_be(bytes: &[u8]) -> Result<Zeroizing<Scalar>> {
  if bytes.len() != 32 {
    return Err(Error::Encoding("scalar length"));
  }
  let repr = k256::FieldBytes::from_slice(bytes);
  Option::<Scalar>::from(Scalar::from_repr(*repr))
    .map(Zeroizing::new)
    .ok_or(Error::Encoding("scalar out of range"))
}

/// Compressed SEC1 encoding; the identity is rejected.
pub(crate) fn encode_point(point: &ProjectivePoint) -> Result<[u8; 33]> {
  if bool::from(k256::elliptic_curve::Group::is_identity(point)) {
    return Err(Error::InvalidPublicKey);
  }
  let encoded = point.to_affine().to_encoded_point(true);
  encoded
    .as_bytes()
    .try_into()
    .map_err(|_| Error::InvalidPublicKey)
}

/// Strict compressed SEC1: tag `0x02`/`0x03` only (k256 would also accept
/// the "compact" tag `0x05` for 33 bytes), a valid non-identity point, and
/// the bytes must be the point's canonical encoding.
pub(crate) fn decode_point(bytes: &[u8]) -> Result<ProjectivePoint> {
  let array: [u8; 33] = bytes.try_into().map_err(|_| Error::InvalidPublicKey)?;
  if !matches!(array[0], 0x02 | 0x03) {
    return Err(Error::InvalidPublicKey);
  }
  let point = Option::<ProjectivePoint>::from(ProjectivePoint::from_bytes(&array.into()))
    .filter(|p| !bool::from(k256::elliptic_curve::Group::is_identity(p)))
    .ok_or(Error::InvalidPublicKey)?;
  if encode_point(&point)? != array {
    return Err(Error::InvalidPublicKey);
  }
  Ok(point)
}

pub(crate) fn verifying_share_point(
  share: &frost::keys::VerifyingShare,
) -> Result<ProjectivePoint> {
  decode_point(&share.serialize()?)
}

pub(crate) fn verifying_share(point: &ProjectivePoint) -> Result<frost::keys::VerifyingShare> {
  Ok(frost::keys::VerifyingShare::deserialize(&encode_point(
    point,
  )?)?)
}

pub(crate) fn verifying_key_point(key: &frost::VerifyingKey) -> Result<ProjectivePoint> {
  decode_point(&key.serialize()?)
}

pub(crate) fn verifying_key(point: &ProjectivePoint) -> Result<frost::VerifyingKey> {
  Ok(frost::VerifyingKey::deserialize(&encode_point(point)?)?)
}

/// BIP-340 style tagged hash with length-prefixed parts:
/// `SHA256(SHA256(tag) || SHA256(tag) || (len32 || part)*)`.
pub(crate) fn tagged_hash(tag: &str, parts: &[&[u8]]) -> [u8; 32] {
  let tag_hash = Sha256::digest(tag.as_bytes());
  let mut h = Sha256::new();
  h.update(tag_hash);
  h.update(tag_hash);
  for part in parts {
    // Parts are at most a few hundred bytes.
    let len = u32::try_from(part.len()).unwrap_or(u32::MAX);
    h.update(len.to_be_bytes());
    h.update(part);
  }
  h.finalize().into()
}

/// BIP-340 `lift_x`: the point with this x coordinate and an even y.
pub(crate) fn lift_x(x: &[u8; 32]) -> Result<ProjectivePoint> {
  let mut sec1 = [0u8; 33];
  sec1[0] = 0x02;
  sec1[1..].copy_from_slice(x);
  PublicKey::from_sec1_bytes(&sec1)
    .map(|pk| pk.to_projective())
    .map_err(|_| Error::InvalidPublicKey)
}

pub(crate) fn x_only(point: &ProjectivePoint) -> [u8; 32] {
  point.to_affine().x().into()
}

pub(crate) fn has_even_y(point: &ProjectivePoint) -> bool {
  !bool::from(point.to_affine().y_is_odd())
}

/// Lagrange coefficient at zero of `role` for the participant set
/// {device, server}: `λ_i = x_j / (x_j - x_i)`.
pub(crate) fn lagrange(role: Role) -> Scalar {
  let me = Scalar::from(u64::from(role.id_u16()));
  let other = Scalar::from(u64::from(role.other().id_u16()));
  // `other - me` is ±1 for the fixed identifiers 1 and 2, never zero.
  let inv = Option::<Scalar>::from((other - me).invert()).unwrap_or(Scalar::ZERO);
  other * inv
}

#[cfg(test)]
mod tests {
  use k256::Scalar;

  use super::lagrange;
  use crate::share::Role;

  #[test]
  fn lagrange_interpolates_a_line_at_zero() {
    // f(z) = 7 + 5z; f(1) = 12, f(2) = 17.
    let f1 = Scalar::from(12u64);
    let f2 = Scalar::from(17u64);
    assert_eq!(
      lagrange(Role::Device) * f1 + lagrange(Role::Server) * f2,
      Scalar::from(7u64)
    );
    assert_eq!(lagrange(Role::Device), Scalar::from(2u64));
    assert_eq!(lagrange(Role::Server), -Scalar::ONE);
  }
}
