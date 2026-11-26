//! One party's half of a 2-of-2 pair.
//!
//! Every pair is its own FROST group with exactly two participants: the device
//! (identifier 1) and the server (identifier 2). Each device has its own pair
//! with the server; all pairs of one user share the same group key (A or B)
//! but have unrelated shares.

use std::collections::BTreeSet;
use std::fmt;

use frost::keys::EvenY;
use frost_secp256k1_tr as frost;
use k256::{ProjectivePoint, Scalar};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;

/// Which side of a pair this is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
  /// A user's device (or a recovery kit). FROST identifier 1.
  Device,
  /// The Rime server. FROST identifier 2.
  Server,
}

impl Role {
  pub(crate) const fn id_u16(self) -> u16 {
    match self {
      Self::Device => 1,
      Self::Server => 2,
    }
  }

  pub(crate) const fn other(self) -> Self {
    match self {
      Self::Device => Self::Server,
      Self::Server => Self::Device,
    }
  }

  pub(crate) fn identifier(self) -> frost::Identifier {
    // Both identifiers are non-zero constants.
    frost::Identifier::try_from(self.id_u16()).unwrap_or_else(|_| unreachable!())
  }

  const fn tag(self) -> u8 {
    self.id_u16().to_le_bytes()[0]
  }
}

/// Which of the user's two keys a pair belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyPurpose {
  /// A: the user's Nostr key. Signs the user's events and does NIP-44/NIP-04.
  User,
  /// B: the signer's NIP-46 transport key. Only signs kind 24133 events.
  Signer,
}

impl KeyPurpose {
  const fn tag(self) -> u8 {
    match self {
      Self::User => 1,
      Self::Signer => 2,
    }
  }

  pub(crate) const fn label(self) -> &'static [u8] {
    match self {
      Self::User => b"user",
      Self::Signer => b"signer",
    }
  }
}

/// A BIP-340 x-only public key (a Nostr `pubkey`).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct PublicKey([u8; 32]);

impl PublicKey {
  /// Parses a 32-byte x-only key.
  ///
  /// # Errors
  ///
  /// Fails if no curve point has this x.
  pub fn from_bytes(bytes: [u8; 32]) -> Result<Self> {
    point::lift_x(&bytes)?;
    Ok(Self(bytes))
  }

  /// Parses a 64-character hex key.
  ///
  /// # Errors
  ///
  /// Fails on bad hex or if no curve point has this x.
  pub fn from_hex(hex_str: &str) -> Result<Self> {
    let mut bytes = [0u8; 32];
    hex::decode_to_slice(hex_str, &mut bytes).map_err(|_| Error::InvalidPublicKey)?;
    Self::from_bytes(bytes)
  }

  /// The 32 bytes.
  pub const fn to_bytes(self) -> [u8; 32] {
    self.0
  }

  /// Lowercase hex, as used in Nostr events.
  pub fn to_hex(self) -> String {
    hex::encode(self.0)
  }

  /// The point with this x and an even y.
  pub(crate) fn point(self) -> Result<ProjectivePoint> {
    point::lift_x(&self.0)
  }
}

/// Identifies one pair (device + server) of one key: a tagged hash of the
/// purpose, the group key and both verifying shares. Public.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct PairId([u8; 32]);

impl PairId {
  /// A pair id from its 32 bytes (e.g. read back from the API or a store).
  /// Only an identifier: it names a pair, it proves nothing about it.
  pub const fn from_bytes(bytes: [u8; 32]) -> Self {
    Self(bytes)
  }

  /// The id of the pair with these public parts.
  pub(crate) fn derive(
    purpose: KeyPurpose,
    group_key: PublicKey,
    device_share: &ProjectivePoint,
    server_share: &ProjectivePoint,
  ) -> Result<Self> {
    Ok(Self(point::tagged_hash(
      "rime/pair-id/v1",
      &[
        purpose.label(),
        &group_key.0,
        &point::encode_point(device_share)?,
        &point::encode_point(server_share)?,
      ],
    )))
  }

  /// The 32 bytes.
  pub const fn to_bytes(self) -> [u8; 32] {
    self.0
  }
}

impl fmt::Debug for PairId {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "PairId({})", hex::encode(self.0))
  }
}

impl fmt::Debug for PublicKey {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "PublicKey({})", self.to_hex())
  }
}

/// One party's half of a 2-of-2 pair, normalised so the group key has an even
/// y (BIP-340). The secret share is zeroized on drop by FROST's `KeyPackage`.
#[derive(Clone)]
pub struct PairShare {
  purpose: KeyPurpose,
  role: Role,
  key_package: frost::keys::KeyPackage,
  public: frost::keys::PublicKeyPackage,
  public_key: PublicKey,
  pair_id: PairId,
}

impl fmt::Debug for PairShare {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("PairShare")
      .field("purpose", &self.purpose)
      .field("role", &self.role)
      .field("public_key", &self.public_key())
      .finish_non_exhaustive()
  }
}

const EXPORT_MAGIC: &[u8; 8] = b"rimeshr0";

impl PairShare {
  /// Builds a share from FROST packages, negating everything if the group key
  /// has an odd y, and checks that the packages are consistent.
  pub(crate) fn new(
    purpose: KeyPurpose,
    role: Role,
    key_package: frost::keys::KeyPackage,
    public: frost::keys::PublicKeyPackage,
  ) -> Result<Self> {
    let public = public.into_even_y(None);
    let group = point::verifying_key_point(public.verifying_key())?;
    let mut share = Self {
      purpose,
      role,
      key_package: key_package.into_even_y(None),
      public,
      public_key: PublicKey(point::x_only(&group)),
      pair_id: PairId([0; 32]),
    };
    share.validate()?;
    share.pair_id = PairId::derive(
      purpose,
      share.public_key,
      &share.verifying_point(Role::Device)?,
      &share.verifying_point(Role::Server)?,
    )?;
    Ok(share)
  }

  /// Builds a share from raw parts (used by resharing): the own secret
  /// scalar, both verifying shares and the group key.
  pub(crate) fn from_parts(
    purpose: KeyPurpose,
    role: Role,
    secret: &Scalar,
    device_share: &ProjectivePoint,
    server_share: &ProjectivePoint,
    group_key: &ProjectivePoint,
  ) -> Result<Self> {
    let verifying_key = point::verifying_key(group_key)?;
    let own = match role {
      Role::Device => device_share,
      Role::Server => server_share,
    };
    let key_package = frost::keys::KeyPackage::new(
      role.identifier(),
      point::signing_share(secret)?,
      point::verifying_share(own)?,
      verifying_key,
      2,
    );
    let shares = [
      (
        Role::Device.identifier(),
        point::verifying_share(device_share)?,
      ),
      (
        Role::Server.identifier(),
        point::verifying_share(server_share)?,
      ),
    ];
    let public = frost::keys::PublicKeyPackage::new(shares.into(), verifying_key, Some(2));
    if !point::has_even_y(group_key) {
      return Err(Error::InvalidShare("group key must have even y"));
    }
    Self::new(purpose, role, key_package, public)
  }

  fn validate(&self) -> Result<()> {
    let kp = &self.key_package;
    if *kp.identifier() != self.role.identifier() {
      return Err(Error::InvalidShare("identifier does not match role"));
    }
    if *kp.min_signers() != 2 || self.public.min_signers() != Some(2) {
      return Err(Error::InvalidShare("threshold must be 2"));
    }
    let ids: BTreeSet<_> = self.public.verifying_shares().keys().copied().collect();
    let expected: BTreeSet<_> = [Role::Device.identifier(), Role::Server.identifier()].into();
    if ids != expected {
      return Err(Error::InvalidShare(
        "participants must be exactly device and server",
      ));
    }
    if kp.verifying_key() != self.public.verifying_key() {
      return Err(Error::InvalidShare("group key mismatch"));
    }
    if self.public.verifying_shares().get(kp.identifier()) != Some(kp.verifying_share()) {
      return Err(Error::InvalidShare("verifying share mismatch"));
    }
    let secret = point::share_scalar(kp.signing_share())?;
    if ProjectivePoint::GENERATOR * *secret != point::verifying_share_point(kp.verifying_share())? {
      return Err(Error::InvalidShare("secret does not match verifying share"));
    }
    let group = self.group_point()?;
    if !point::has_even_y(&group) {
      return Err(Error::InvalidShare("group key must have even y"));
    }
    let sum = self.verifying_point(Role::Device)? * point::lagrange(Role::Device)
      + self.verifying_point(Role::Server)? * point::lagrange(Role::Server);
    if sum != group {
      return Err(Error::InvalidShare(
        "verifying shares do not interpolate to group key",
      ));
    }
    Ok(())
  }

  /// A or B.
  pub const fn purpose(&self) -> KeyPurpose {
    self.purpose
  }

  /// Device or server.
  pub const fn role(&self) -> Role {
    self.role
  }

  /// The group key as a Nostr public key (the same for every pair of a user).
  pub const fn public_key(&self) -> PublicKey {
    self.public_key
  }

  /// Which pair this is.
  pub const fn pair_id(&self) -> PairId {
    self.pair_id
  }

  /// The public verification point of either party in this pair.
  ///
  /// # Errors
  ///
  /// Fails only if the share is corrupt (checked at construction).
  pub fn verifying_share(&self, role: Role) -> Result<[u8; 33]> {
    point::encode_point(&self.verifying_point(role)?)
  }

  pub(crate) fn key_package(&self) -> &frost::keys::KeyPackage {
    &self.key_package
  }

  pub(crate) fn public_package(&self) -> &frost::keys::PublicKeyPackage {
    &self.public
  }

  pub(crate) fn group_point(&self) -> Result<ProjectivePoint> {
    point::verifying_key_point(self.public.verifying_key())
  }

  pub(crate) fn verifying_point(&self, role: Role) -> Result<ProjectivePoint> {
    let share = self
      .public
      .verifying_shares()
      .get(&role.identifier())
      .ok_or(Error::InvalidShare("missing verifying share"))?;
    point::verifying_share_point(share)
  }

  pub(crate) fn secret_scalar(&self) -> Result<Zeroizing<Scalar>> {
    point::share_scalar(self.key_package.signing_share())
  }

  /// Serialises this share including the secret, e.g. for a recovery kit or
  /// for local storage. The output is plaintext and holds this side's secret
  /// share: whoever reads it can act as this side of the pair, and can sign
  /// (or run ECDH) whenever the other side of the pair cooperates. On its own
  /// it is not the full key. See docs/crypto-spike.md for where it may live.
  /// Format (spike only):
  /// `"rimeshr0" | purpose | role | len32 | KeyPackage | len32 | PublicKeyPackage`.
  ///
  /// # Errors
  ///
  /// Fails if FROST cannot serialise the packages.
  pub fn export_secret(&self) -> Result<Zeroizing<Vec<u8>>> {
    let kp = Zeroizing::new(self.key_package.serialize()?);
    let public = self.public.serialize()?;
    let mut out = Zeroizing::new(Vec::with_capacity(18 + kp.len() + public.len()));
    out.extend_from_slice(EXPORT_MAGIC);
    out.push(self.purpose.tag());
    out.push(self.role.tag());
    for part in [kp.as_slice(), public.as_slice()] {
      let len = u32::try_from(part.len()).map_err(|_| Error::Encoding("too long"))?;
      out.extend_from_slice(&len.to_be_bytes());
      out.extend_from_slice(part);
    }
    Ok(out)
  }

  /// Inverse of [`PairShare::export_secret`]; re-runs every consistency check
  /// and checks the result against what the caller trusts: the purpose tag in
  /// the bytes is only a claim.
  ///
  /// # Errors
  ///
  /// Fails on malformed bytes, inconsistent packages, or a purpose or group
  /// key other than the expected ones.
  pub fn import_secret(
    bytes: &[u8],
    expected_purpose: KeyPurpose,
    expected_key: PublicKey,
  ) -> Result<Self> {
    let share = Self::decode_export(bytes)?;
    if share.purpose != expected_purpose {
      return Err(Error::PurposeMismatch);
    }
    if share.public_key != expected_key {
      return Err(Error::InvalidShare("not the expected group key"));
    }
    Ok(share)
  }

  /// The pair id of an exported share, with every consistency check but no
  /// expectations about purpose or key. Crate-private: used to see what a
  /// storage slot already holds, never to load a share for use.
  pub(crate) fn exported_pair_id(bytes: &[u8]) -> Result<PairId> {
    Self::decode_export(bytes).map(|share| share.pair_id)
  }

  fn decode_export(bytes: &[u8]) -> Result<Self> {
    let rest = bytes
      .strip_prefix(EXPORT_MAGIC)
      .ok_or(Error::Encoding("bad magic"))?;
    let (&[purpose, role], rest) = rest.split_first_chunk().ok_or(Error::Encoding("short"))?;
    let purpose = match purpose {
      1 => KeyPurpose::User,
      2 => KeyPurpose::Signer,
      _ => return Err(Error::Encoding("bad purpose")),
    };
    let role = match role {
      1 => Role::Device,
      2 => Role::Server,
      _ => return Err(Error::Encoding("bad role")),
    };
    let (kp, rest) = take_len_prefixed(rest)?;
    let (public, rest) = take_len_prefixed(rest)?;
    if !rest.is_empty() {
      return Err(Error::Encoding("trailing bytes"));
    }
    Self::new(
      purpose,
      role,
      frost::keys::KeyPackage::deserialize(kp)?,
      frost::keys::PublicKeyPackage::deserialize(public)?,
    )
  }
}

fn take_len_prefixed(bytes: &[u8]) -> Result<(&[u8], &[u8])> {
  let (len, rest) = bytes
    .split_first_chunk::<4>()
    .ok_or(Error::Encoding("short"))?;
  let len = usize::try_from(u32::from_be_bytes(*len)).map_err(|_| Error::Encoding("too long"))?;
  if rest.len() < len {
    return Err(Error::Encoding("short"));
  }
  Ok(rest.split_at(len))
}
