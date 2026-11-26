use aes_gcm::{Aes128Gcm, KeyInit as _, Nonce, aead::Aead as _};
use anyhow::{Result, anyhow, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use p256::{
  PublicKey, SecretKey,
  ecdh::diffie_hellman,
  elliptic_curve::{rand_core::OsRng, sec1::ToEncodedPoint as _},
};
use rime_api::PushKeys;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::kms::random;

const RECORD_SIZE: u32 = 4096;
const HEADER_SIZE: usize = 16 + 4 + 1 + 65;
const TAG_SIZE: usize = 16;

pub(super) fn encrypt(keys: &PushKeys, plaintext: &[u8]) -> Result<Vec<u8>> {
  let point = URL_SAFE_NO_PAD.decode(keys.p256dh.as_str())?;
  ensure!(
    point.len() == 65 && point[0] == 4,
    "invalid recipient point"
  );
  let recipient =
    PublicKey::from_sec1_bytes(&point).map_err(|_| anyhow!("invalid recipient point"))?;
  let auth = Zeroizing::new(URL_SAFE_NO_PAD.decode(keys.auth.as_str())?);
  let auth = <&[u8; 16]>::try_from(auth.as_slice())?;
  encrypt_record(
    &SecretKey::random(&mut OsRng),
    &recipient,
    auth,
    random()?,
    plaintext,
  )
}

fn encrypt_record(
  sender: &SecretKey,
  recipient: &PublicKey,
  auth: &[u8; 16],
  salt: [u8; 16],
  plaintext: &[u8],
) -> Result<Vec<u8>> {
  ensure!(
    plaintext.len() < RECORD_SIZE as usize - HEADER_SIZE - TAG_SIZE,
    "push payload exceeds the supported record size"
  );
  let sender_point = sender.public_key().to_encoded_point(false);
  let recipient_point = recipient.to_encoded_point(false);
  let shared = diffie_hellman(sender.to_nonzero_scalar(), recipient.as_affine());
  let mut info = b"WebPush: info\0".to_vec();
  info.extend_from_slice(recipient_point.as_bytes());
  info.extend_from_slice(sender_point.as_bytes());
  let mut ikm = Zeroizing::new([0; 32]);
  Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes())
    .expand(&info, ikm.as_mut())
    .map_err(|_| anyhow!("invalid RFC 8291 key length"))?;
  let content = Hkdf::<Sha256>::new(Some(&salt), ikm.as_ref());
  let mut key = Zeroizing::new([0; 16]);
  let mut nonce = Zeroizing::new([0; 12]);
  content
    .expand(b"Content-Encoding: aes128gcm\0", key.as_mut())
    .and_then(|()| content.expand(b"Content-Encoding: nonce\0", nonce.as_mut()))
    .map_err(|_| anyhow!("invalid RFC 8188 key or nonce length"))?;
  let mut record = Vec::with_capacity(plaintext.len() + 1);
  record.extend_from_slice(plaintext);
  record.push(2);
  let ciphertext = Aes128Gcm::new_from_slice(key.as_ref())?
    .encrypt(Nonce::from_slice(nonce.as_ref()), record.as_ref())
    .map_err(|_| anyhow!("push encryption failed"))?;
  let mut body = Vec::with_capacity(HEADER_SIZE + ciphertext.len());
  body.extend_from_slice(&salt);
  body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
  body.push(65);
  body.extend_from_slice(sender_point.as_bytes());
  body.extend_from_slice(&ciphertext);
  Ok(body)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use super::*;

  #[test]
  fn rfc8291_appendix_a() {
    let decode = |value| URL_SAFE_NO_PAD.decode(value).unwrap();
    let private =
      SecretKey::from_slice(&decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")).unwrap();
    let recipient = PublicKey::from_sec1_bytes(&decode(concat!(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx",
      "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    )))
    .unwrap();
    let salt = decode("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap();
    let auth = decode("BTBZMqHH6r4Tts7J_aSIgg").try_into().unwrap();
    let plaintext = decode("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24");
    let body = encrypt_record(&private, &recipient, &auth, salt, &plaintext).unwrap();
    assert_eq!(
      &body[..HEADER_SIZE],
      decode(concat!(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml",
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
      ))
    );
    assert_eq!(
      &body[HEADER_SIZE..],
      decode(concat!(
        "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs",
        "bI_0LpXMuGvnzQ"
      ))
    );
  }
}
