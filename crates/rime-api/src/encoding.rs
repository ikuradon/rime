//! Checked string encodings used on the wire.

use std::fmt;

use serde::{Deserialize, Serialize};

/// A string that is not in the expected encoding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncodingError(&'static str);

impl fmt::Display for EncodingError {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str(self.0)
  }
}

impl std::error::Error for EncodingError {}

/// `N` bytes as `2N` lowercase hex digits.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Hex<const N: usize>(String);

/// 32 bytes: x-only public keys, ids (account, enrollment, job, pair, lease),
/// digests.
pub type Hex32 = Hex<32>;
/// 33 bytes: compressed SEC1 points (verifying shares).
pub type Hex33 = Hex<33>;
/// 64 bytes: BIP-340 signatures.
pub type Hex64 = Hex<64>;

impl<const N: usize> Hex<N> {
  /// Encodes `bytes`.
  pub fn from_bytes(bytes: &[u8; N]) -> Self {
    use fmt::Write as _;
    let mut out = String::with_capacity(2 * N);
    for b in bytes {
      let _ = write!(out, "{b:02x}");
    }
    Self(out)
  }

  /// Decodes to bytes.
  pub fn to_bytes(&self) -> [u8; N] {
    let mut out = [0; N];
    for (slot, &[hi, lo]) in out.iter_mut().zip(self.0.as_bytes().as_chunks::<2>().0) {
      *slot = (nibble(hi) << 4) | nibble(lo);
    }
    out
  }

  /// The hex string.
  pub fn as_str(&self) -> &str {
    &self.0
  }
}

/// Value of a lowercase hex digit (checked in `try_from`).
fn nibble(c: u8) -> u8 {
  if c.is_ascii_digit() {
    c - b'0'
  } else {
    c - b'a' + 10
  }
}

impl<const N: usize> TryFrom<String> for Hex<N> {
  type Error = EncodingError;

  fn try_from(s: String) -> Result<Self, Self::Error> {
    if s.len() != 2 * N {
      return Err(EncodingError("hex string has the wrong length"));
    }
    if !s
      .bytes()
      .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
      return Err(EncodingError("not lowercase hex"));
    }
    Ok(Self(s))
  }
}

impl<const N: usize> From<Hex<N>> for String {
  fn from(h: Hex<N>) -> Self {
    h.0
  }
}

impl<const N: usize> fmt::Debug for Hex<N> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "Hex({})", self.0)
  }
}

/// Opaque bytes as unpadded, canonical base64url (RFC 4648 §5): no `=`,
/// and the unused low bits of the last character are zero, so every byte
/// string has exactly one accepted form (a lenient and a strict decoder
/// accept the same strings). Used for `rime-core` messages; some of them are
/// secret (see the field docs), so the `Debug` output only shows the length.
/// Length limits per message are applied by the `rime-core` decoders (U1).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct B64(String);

impl B64 {
  /// The base64url string.
  pub fn as_str(&self) -> &str {
    &self.0
  }
}

impl TryFrom<String> for B64 {
  type Error = EncodingError;

  fn try_from(s: String) -> Result<Self, Self::Error> {
    if s.is_empty() {
      return Err(EncodingError("empty base64url"));
    }
    if s.len() % 4 == 1 {
      return Err(EncodingError("base64url has an impossible length"));
    }
    let mut last = 0;
    for c in s.bytes() {
      last = sextet(c).ok_or(EncodingError("not unpadded base64url"))?;
    }
    // 2 characters carry 8 bits (4 unused), 3 carry 16 (2 unused).
    let unused_mask = match s.len() % 4 {
      2 => 0b1111,
      3 => 0b11,
      _ => 0,
    };
    if last & unused_mask != 0 {
      return Err(EncodingError("base64url is not canonical"));
    }
    Ok(Self(s))
  }
}

/// Value of a base64url character.
fn sextet(c: u8) -> Option<u8> {
  match c {
    b'A'..=b'Z' => Some(c - b'A'),
    b'a'..=b'z' => Some(c - b'a' + 26),
    b'0'..=b'9' => Some(c - b'0' + 52),
    b'-' => Some(62),
    b'_' => Some(63),
    _ => None,
  }
}

/// For optional fields: absent means `None`, but an explicit `null` is
/// refused (use with `#[serde(default, deserialize_with = "...")]`). Senders
/// leave optional fields out; accepting `null` too would let the two sides
/// disagree on what a valid message is.
///
/// # Errors
///
/// Whatever `T` reports, including for `null`.
pub fn no_null<'de, D, T>(de: D) -> Result<Option<T>, D::Error>
where
  D: serde::Deserializer<'de>,
  T: Deserialize<'de>,
{
  T::deserialize(de).map(Some)
}

impl From<B64> for String {
  fn from(b: B64) -> Self {
    b.0
  }
}

impl fmt::Debug for B64 {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "B64(<{} chars>)", self.0.len())
  }
}

#[cfg(test)]
mod tests {
  use super::{B64, Hex32, Hex33};

  #[test]
  fn hex_round_trips_and_refuses_other_forms() {
    let bytes = [0xab; 32];
    let hex = Hex32::from_bytes(&bytes);
    assert_eq!(hex.as_str(), "ab".repeat(32));
    assert_eq!(hex.to_bytes(), bytes);
    assert!(Hex32::try_from("AB".repeat(32)).is_err());
    assert!(Hex32::try_from("ab".repeat(31)).is_err());
    assert!(Hex33::try_from("ab".repeat(32)).is_err());
    assert!(Hex32::try_from(format!("{}zz", "ab".repeat(31))).is_err());
  }

  #[test]
  fn base64url_refuses_padding_and_other_alphabets() {
    assert!(B64::try_from("AQID".to_owned()).is_ok());
    assert!(B64::try_from("-_8".to_owned()).is_ok());
    assert!(B64::try_from("AA".to_owned()).is_ok());
    // Non-zero unused bits: "AB" and "AAB" decode to the same bytes as "AA"
    // and "AAA" in a lenient decoder.
    assert!(B64::try_from("AB".to_owned()).is_err());
    assert!(B64::try_from("AAB".to_owned()).is_err());
    assert!(B64::try_from("AAE".to_owned()).is_ok());
    assert!(B64::try_from("AQ==".to_owned()).is_err());
    assert!(B64::try_from("+/8".to_owned()).is_err());
    assert!(B64::try_from("A".to_owned()).is_err());
    assert!(B64::try_from(String::new()).is_err());
    assert_eq!(
      format!("{:?}", B64::try_from("c2VjcmV0".to_owned())),
      "Ok(B64(<8 chars>))"
    );
  }
}
