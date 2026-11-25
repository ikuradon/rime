//! NIP-04 (deprecated) encryption, kept only for compatibility with clients
//! that still use it. NIP-04 has no authentication; prefer NIP-44.
//!
//! REVIEW: AES-256-CBC with the raw ECDH x coordinate as the key, PKCS#7,
//! `base64(ciphertext) + "?iv=" + base64(iv)`. Checked against the `nostr`
//! crate in both directions.

use aes::Aes256;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use cbc::cipher::block_padding::Pkcs7;
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use rand_core::{CryptoRng, RngCore};
use zeroize::Zeroizing;

use crate::ecdh::SharedSecret;
use crate::error::{Error, Result};
use crate::share::KeyPurpose;

/// NIP-04 is only for the user's key A (legacy DM RPCs); key B's NIP-46
/// traffic uses NIP-44.
fn require_user(shared: &SharedSecret) -> Result<()> {
  if shared.purpose() == KeyPurpose::User {
    Ok(())
  } else {
    Err(Error::Policy("NIP-04 is only for key A"))
  }
}

/// Encrypts `plaintext` for the peer the shared secret was computed with.
///
/// # Errors
///
/// Fails for key B's shared secret.
pub fn encrypt<R: RngCore + CryptoRng>(
  shared: &SharedSecret,
  plaintext: &str,
  rng: &mut R,
) -> Result<String> {
  require_user(shared)?;
  let mut iv = [0u8; 16];
  rng.fill_bytes(&mut iv);
  let ciphertext = cbc::Encryptor::<Aes256>::new(shared.x_coordinate().into(), &iv.into())
    .encrypt_padded_vec_mut::<Pkcs7>(plaintext.as_bytes());
  Ok(format!(
    "{}?iv={}",
    BASE64.encode(ciphertext),
    BASE64.encode(iv)
  ))
}

/// Decrypts a NIP-04 `content`.
///
/// # Errors
///
/// Fails for key B's shared secret, on malformed content, wrong key (padding)
/// or non-UTF-8 plaintext. Callers must not expose which of these happened to
/// unauthenticated senders (CBC padding oracle).
pub fn decrypt(shared: &SharedSecret, content: &str) -> Result<String> {
  require_user(shared)?;
  let (ciphertext, iv) = content
    .split_once("?iv=")
    .ok_or(Error::Nip04("missing iv"))?;
  let ciphertext = BASE64
    .decode(ciphertext)
    .map_err(|_| Error::Nip04("invalid base64"))?;
  let iv: [u8; 16] = BASE64
    .decode(iv)
    .map_err(|_| Error::Nip04("invalid base64"))?
    .try_into()
    .map_err(|_| Error::Nip04("iv length"))?;
  let plaintext = Zeroizing::new(
    cbc::Decryptor::<Aes256>::new(shared.x_coordinate().into(), &iv.into())
      .decrypt_padded_vec_mut::<Pkcs7>(&ciphertext)
      .map_err(|_| Error::Nip04("invalid padding"))?,
  );
  // Check before copying, so a rejected plaintext is only in `plaintext`.
  let text = std::str::from_utf8(&plaintext).map_err(|_| Error::Nip04("plaintext is not UTF-8"))?;
  Ok(text.to_owned())
}
