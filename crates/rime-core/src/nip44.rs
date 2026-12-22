//! NIP-44 version 2 encryption on top of the cooperative ECDH.
//!
//! REVIEW: written from the NIP-44 spec (including the extended 6-byte length
//! prefix for plaintexts of 65536 bytes or more) with `RustCrypto` primitives
//! (HKDF-SHA256, `ChaCha20`, HMAC-SHA256), and checked against the official test
//! vectors (`tests/vectors/nip44.vectors.json` plus the extended-prefix table in
//! NIP-44) and the `nostr` crate.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20::ChaCha20;
use chacha20::cipher::{KeyIvInit, StreamCipher};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand_core::{CryptoRng, RngCore};
use sha2::Sha256;
use zeroize::{Zeroize as _, Zeroizing};

use crate::ecdh::SharedSecret;
use crate::error::{Error, Result};
use crate::share::KeyPurpose;
use crate::share::PublicKey;

const VERSION: u8 = 2;
const MIN_PLAINTEXT: usize = 1;
/// Plaintexts of this length or more use the 6-byte prefix `[0, 0, u32]`.
pub(crate) const EXTENDED_PREFIX_THRESHOLD: usize = 65536;
/// Rime's own cap (NIP-44 allows up to 2^32 - 1 bytes and asks implementations
/// to pick a limit). NIP-46 messages and DMs are far smaller.
pub const MAX_PLAINTEXT: usize = 4 * 1024 * 1024;
/// Base64 length of a payload carrying [`MAX_PLAINTEXT`] bytes.
const MAX_PAYLOAD: usize = (1 + 32 + 6 + MAX_PLAINTEXT + 32).div_ceil(3) * 4;

/// The NIP-44 v2 conversation key: `HKDF-extract(salt = "nip44-v2", ikm = x)`.
///
/// It remembers which key (A or B) it came from: A's keys only work with the
/// `*_rpc` functions (NIP-44 RPCs for the user), B's only with the `*_nip46`
/// functions (content of kind 24133 events).
pub struct ConversationKey {
  purpose: KeyPurpose,
  key: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for ConversationKey {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("ConversationKey(<redacted>)")
  }
}

impl ConversationKey {
  /// Derives the conversation key from a cooperative ECDH result.
  pub fn derive(shared: &SharedSecret) -> Self {
    let (mut prk, _) = Hkdf::<Sha256>::extract(Some(b"nip44-v2"), shared.x_coordinate());
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&prk);
    prk.as_mut_slice().zeroize();
    Self {
      purpose: shared.purpose(),
      key,
    }
  }

  /// Derives the stable NIP-46 request key and digest without exporting key material.
  ///
  /// The digest covers the canonical `id`, `method` and `params`. A request
  /// whose method or params have the wrong type has no canonical form here
  /// and can only be refused; its digest covers the exact plaintext under
  /// another domain, so different requests never share one.
  ///
  /// # Errors
  ///
  /// Fails for a user conversation key, or if the request ID is not readable
  /// and valid or a request field is repeated.
  pub fn response_binding(
    &self,
    account: &[u8; 32],
    signer: PublicKey,
    client: PublicKey,
    plaintext: &str,
  ) -> Result<[[u8; 32]; 2]> {
    self.require(KeyPurpose::Signer)?;
    let request = crate::nip46::wire_request(plaintext)?;
    let hk =
      Hkdf::<Sha256>::from_prk(self.key.as_slice()).map_err(|_| Error::Nip44("prk length"))?;
    let mut key = Zeroizing::new([0u8; 32]);
    hk.expand(b"rime/nip46/response-binding/v1", key.as_mut_slice())
      .map_err(|_| Error::Nip44("hkdf expand"))?;
    let tag = |domain: u8, canonical: &str| -> Result<[u8; 32]> {
      let mut mac = Hmac::<Sha256>::new_from_slice(key.as_slice())
        .map_err(|_| Error::Nip44("binding key length"))?;
      mac.update(&[domain]);
      mac.update(canonical.as_bytes());
      Ok(mac.finalize().into_bytes().into())
    };
    // A canonical envelope is strings and an array of strings. The JSON
    // serializer's string escaping and this fixed field order give JCS.
    let identity = Zeroizing::new(
      serde_json::json!([
        hex::encode(account),
        signer.to_hex(),
        client.to_hex(),
        &request.id
      ])
      .to_string(),
    );
    let Some(call) = request.call else {
      return Ok([tag(0, &identity)?, tag(2, plaintext)?]);
    };
    let id = Zeroizing::new(serde_json::Value::String(request.id).to_string());
    let method = Zeroizing::new(serde_json::Value::String(call.method).to_string());
    let params = Zeroizing::new(call.params);
    let params_json = Zeroizing::new(
      serde_json::to_string(&*params)
        .map_err(|_| Error::Policy("invalid NIP-46 binding request"))?,
    );
    let body = Zeroizing::new(format!(
      "{{\"id\":{},\"method\":{},\"params\":{}}}",
      *id, *method, *params_json
    ));
    Ok([tag(0, &identity)?, tag(1, &body)?])
  }

  #[cfg(all(test, not(target_arch = "wasm32")))]
  pub(crate) fn from_bytes_for_tests(purpose: KeyPurpose, bytes: [u8; 32]) -> Self {
    Self {
      purpose,
      key: Zeroizing::new(bytes),
    }
  }

  #[cfg(all(test, not(target_arch = "wasm32")))]
  pub(crate) fn as_bytes(&self) -> &[u8; 32] {
    &self.key
  }

  fn require(&self, purpose: KeyPurpose) -> Result<()> {
    if self.purpose == purpose {
      Ok(())
    } else {
      Err(Error::Policy("conversation key is for the other key's use"))
    }
  }
}

/// `ChaCha20` key, `ChaCha20` nonce and HMAC key for one message.
pub(crate) struct MessageKeys {
  pub(crate) chacha_key: Zeroizing<[u8; 32]>,
  pub(crate) chacha_nonce: Zeroizing<[u8; 12]>,
  pub(crate) hmac_key: Zeroizing<[u8; 32]>,
}

#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) fn message_keys(key: &ConversationKey, nonce: &[u8; 32]) -> Result<MessageKeys> {
  message_keys_from_prk(&key.key, nonce)
}

/// NIP-44 v2 `get_message_keys` from a 32-byte pseudorandom key (a NIP-44
/// conversation key, or one of Rime's own keys of the same shape: the
/// device channel and the permission log reuse the construction with keys
/// derived under their own labels).
pub(crate) fn message_keys_from_prk(prk: &[u8; 32], nonce: &[u8; 32]) -> Result<MessageKeys> {
  let hk = Hkdf::<Sha256>::from_prk(prk.as_slice()).map_err(|_| Error::Nip44("prk length"))?;
  let mut okm = Zeroizing::new([0u8; 76]);
  hk.expand(nonce, okm.as_mut_slice())
    .map_err(|_| Error::Nip44("hkdf expand"))?;
  let mut keys = MessageKeys {
    chacha_key: Zeroizing::new([0; 32]),
    chacha_nonce: Zeroizing::new([0; 12]),
    hmac_key: Zeroizing::new([0; 32]),
  };
  keys.chacha_key.copy_from_slice(&okm[0..32]);
  keys.chacha_nonce.copy_from_slice(&okm[32..44]);
  keys.hmac_key.copy_from_slice(&okm[44..76]);
  Ok(keys)
}

/// Padded length for an unpadded plaintext length (NIP-44 `calc_padded_len`).
/// Uses 64-bit arithmetic: the result can exceed `u32::MAX` (and wasm32's
/// `usize`).
/// Length of [`seal_raw`]'s output for a plaintext of `len` bytes (nonce,
/// length prefix of 2 or 6 bytes, padded plaintext, MAC). Writers and
/// readers size their bounds with this, so the extended prefix of large
/// plaintexts is counted on both sides.
pub(crate) fn sealed_len(len: usize) -> usize {
  let prefix = if len >= EXTENDED_PREFIX_THRESHOLD {
    6
  } else {
    2
  };
  let padded = usize::try_from(padded_len(len_u64(len))).unwrap_or(usize::MAX);
  32usize
    .saturating_add(prefix)
    .saturating_add(padded)
    .saturating_add(32)
}

pub(crate) fn padded_len(unpadded: u64) -> u64 {
  if unpadded <= 32 {
    return 32;
  }
  // 1 << (floor(log2(unpadded - 1)) + 1)
  let next_power = 1u64 << (unpadded - 1).bit_width();
  let chunk = if next_power <= 256 {
    32
  } else {
    next_power / 8
  };
  chunk * ((unpadded - 1) / chunk + 1)
}

fn len_u64(len: usize) -> u64 {
  // usize is at most 64 bits on every supported target.
  u64::try_from(len).unwrap_or(u64::MAX)
}

fn pad(plaintext: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
  let len = plaintext.len();
  if !(MIN_PLAINTEXT..=MAX_PLAINTEXT).contains(&len) {
    return Err(Error::Nip44("invalid plaintext length"));
  }
  let padded = usize::try_from(padded_len(len_u64(len))).map_err(|_| Error::Nip44("too long"))?;
  let mut out = Zeroizing::new(Vec::with_capacity(6 + padded));
  if len >= EXTENDED_PREFIX_THRESHOLD {
    let len32 = u32::try_from(len).map_err(|_| Error::Nip44("invalid plaintext length"))?;
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(&len32.to_be_bytes());
  } else {
    let len16 = u16::try_from(len).map_err(|_| Error::Nip44("invalid plaintext length"))?;
    out.extend_from_slice(&len16.to_be_bytes());
  }
  let prefix = out.len();
  out.extend_from_slice(plaintext);
  out.resize(prefix + padded, 0);
  Ok(out)
}

fn unpad(padded: &[u8]) -> Result<&[u8]> {
  const BAD: Error = Error::Nip44("invalid padding");
  let (first, rest) = padded.split_first_chunk::<2>().ok_or(BAD)?;
  let (len, prefix, rest) = match u16::from_be_bytes(*first) {
    0 => {
      let (len, rest) = rest.split_first_chunk::<4>().ok_or(BAD)?;
      let len = u64::from(u32::from_be_bytes(*len));
      if len < len_u64(EXTENDED_PREFIX_THRESHOLD) {
        return Err(BAD);
      }
      (len, 6u64, rest)
    }
    len => (u64::from(len), 2u64, rest),
  };
  let ulen = usize::try_from(len).map_err(|_| BAD)?;
  if rest.len() < ulen || len_u64(padded.len()) != prefix + padded_len(len) {
    return Err(BAD);
  }
  Ok(&rest[..ulen])
}

fn mac(hmac_key: &[u8; 32], nonce: &[u8; 32], ciphertext: &[u8]) -> Result<Hmac<Sha256>> {
  let mut mac =
    <Hmac<Sha256> as Mac>::new_from_slice(hmac_key).map_err(|_| Error::Nip44("hmac key"))?;
  mac.update(nonce);
  mac.update(ciphertext);
  Ok(mac)
}

/// Encrypts with a random nonce.
///
/// # Errors
///
/// Fails if the plaintext is empty or longer than [`MAX_PLAINTEXT`].
pub(crate) fn encrypt<R: RngCore + CryptoRng>(
  key: &ConversationKey,
  plaintext: &str,
  rng: &mut R,
) -> Result<String> {
  let mut nonce = [0u8; 32];
  rng.fill_bytes(&mut nonce);
  encrypt_with_nonce(key, plaintext, &nonce)
}

/// Encrypts with the given nonce. Only for test vectors: a nonce must never be
/// reused with the same conversation key.
pub(crate) fn encrypt_with_nonce(
  key: &ConversationKey,
  plaintext: &str,
  nonce: &[u8; 32],
) -> Result<String> {
  let sealed = seal_raw(&key.key, plaintext.as_bytes(), nonce)?;
  let mut payload = Zeroizing::new(Vec::with_capacity(1 + sealed.len()));
  payload.push(VERSION);
  payload.extend_from_slice(&sealed);
  Ok(BASE64.encode(payload.as_slice()))
}

/// The NIP-44 v2 construction on bytes, without the version byte and the
/// base64: `nonce ‖ ChaCha20(pad(plaintext)) ‖ HMAC-SHA256(nonce ‖
/// ciphertext)` with the message keys of `prk` and `nonce`. Shared by
/// NIP-44 and by Rime's own channels (`channel`, `sync`), which use their
/// own keys, framing and limits.
pub(crate) fn seal_raw(
  prk: &[u8; 32],
  plaintext: &[u8],
  nonce: &[u8; 32],
) -> Result<Zeroizing<Vec<u8>>> {
  let keys = message_keys_from_prk(prk, nonce)?;
  let mut buffer = pad(plaintext)?;
  ChaCha20::new(
    keys.chacha_key.as_ref().into(),
    keys.chacha_nonce.as_ref().into(),
  )
  .apply_keystream(&mut buffer);
  let tag = mac(&keys.hmac_key, nonce, &buffer)?.finalize().into_bytes();
  let mut out = Zeroizing::new(Vec::with_capacity(32 + buffer.len() + 32));
  out.extend_from_slice(nonce);
  out.extend_from_slice(&buffer);
  out.extend_from_slice(&tag);
  Ok(out)
}

/// Inverse of [`seal_raw`]: checks the MAC (constant time) before
/// decrypting, then the padding. The plaintext is returned in a wiped
/// buffer.
pub(crate) fn open_raw(prk: &[u8; 32], data: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
  // nonce, at least 32 bytes of padded plaintext (2-byte prefix included), MAC.
  if data.len() < 32 + 2 + 32 + 32 {
    return Err(Error::Nip44("invalid data size"));
  }
  let nonce: &[u8; 32] = data[..32].try_into().map_err(|_| Error::Nip44("nonce"))?;
  let (ciphertext, tag) = data[32..].split_at(data.len() - 32 - 32);
  let keys = message_keys_from_prk(prk, nonce)?;
  mac(&keys.hmac_key, nonce, ciphertext)?
    .verify_slice(tag)
    .map_err(|_| Error::Nip44("invalid MAC"))?;
  let mut buffer = Zeroizing::new(ciphertext.to_vec());
  ChaCha20::new(
    keys.chacha_key.as_ref().into(),
    keys.chacha_nonce.as_ref().into(),
  )
  .apply_keystream(&mut buffer);
  let plaintext = unpad(&buffer)?;
  Ok(Zeroizing::new(plaintext.to_vec()))
}

/// Decrypts a NIP-44 v2 payload.
///
/// # Errors
///
/// Fails on an unknown version, a bad size, bad base64, a bad MAC, bad padding or non-UTF-8 plaintext.
pub(crate) fn decrypt(key: &ConversationKey, payload: &str) -> Result<String> {
  if payload.is_empty() || payload.starts_with('#') {
    return Err(Error::Nip44("unknown version"));
  }
  if !(132..=MAX_PAYLOAD).contains(&payload.len()) {
    return Err(Error::Nip44("invalid payload size"));
  }
  let data = BASE64
    .decode(payload)
    .map_err(|_| Error::Nip44("invalid base64"))?;
  if data.len() < 99 {
    return Err(Error::Nip44("invalid data size"));
  }
  if data[0] != VERSION {
    return Err(Error::Nip44("unknown version"));
  }
  let plaintext = open_raw(&key.key, &data[1..])?;
  // Check before copying, so a rejected plaintext is only in the wiped buffer.
  let text = std::str::from_utf8(&plaintext).map_err(|_| Error::Nip44("plaintext is not UTF-8"))?;
  Ok(text.to_owned())
}

/// Encrypts a NIP-44 message for one of the user's RPCs (key A only).
///
/// # Errors
///
/// Fails for a key B conversation key, or on an invalid plaintext length.
pub fn encrypt_rpc<R: RngCore + CryptoRng>(
  key: &ConversationKey,
  plaintext: &str,
  rng: &mut R,
) -> Result<String> {
  key.require(KeyPurpose::User)?;
  encrypt(key, plaintext, rng)
}

/// Decrypts a NIP-44 message for one of the user's RPCs (key A only).
///
/// # Errors
///
/// Fails for a key B conversation key, or if decryption fails.
pub fn decrypt_rpc(key: &ConversationKey, payload: &str) -> Result<String> {
  key.require(KeyPurpose::User)?;
  decrypt(key, payload)
}

/// Coarse shape check only: a JSON object with a string `id`. It does not
/// check that this is a valid NIP-46 request or response (method, params,
/// result, error) or that it fits the event it came in; the NIP-46 service
/// must check the event's kind, signature, `p` tag and author, the method,
/// the request id and the parameters. Parsing allocates a copy of the `id`
/// that is not zeroized.
fn check_nip46_message(text: &str) -> Result<()> {
  crate::nip46::message_id(text).map(drop)
}

/// Encrypts the content of a kind 24133 (NIP-46) event (key B only).
///
/// A primitive with a purpose check, not a NIP-46 implementation: the caller
/// builds and validates the message and the event.
///
/// # Errors
///
/// Fails for a key A conversation key, or if `message` is not a NIP-46
/// request/response object.
pub fn encrypt_nip46<R: RngCore + CryptoRng>(
  key: &ConversationKey,
  message: &str,
  rng: &mut R,
) -> Result<String> {
  key.require(KeyPurpose::Signer)?;
  check_nip46_message(message)?;
  encrypt(key, message, rng)
}

/// Decrypts the content of a kind 24133 (NIP-46) event (key B only).
///
/// A primitive with a purpose check, not a NIP-46 implementation: the caller
/// must first verify the event (kind 24133, signature, `p` tag = B, sender
/// = the expected client) and afterwards validate the request itself.
///
/// # Errors
///
/// Fails for a key A conversation key, if decryption fails, or if the
/// plaintext is not a NIP-46 request/response object.
pub fn decrypt_nip46(key: &ConversationKey, payload: &str) -> Result<String> {
  key.require(KeyPurpose::Signer)?;
  let text = Zeroizing::new(decrypt(key, payload)?);
  check_nip46_message(&text)?;
  Ok(text.to_string())
}
