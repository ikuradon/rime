use std::{
  fs::{File, OpenOptions},
  io::{Read as _, Write as _},
  os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _},
  path::Path,
};

use anyhow::{Context as _, Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::{
  SecretKey,
  ecdsa::{Signature, SigningKey, signature::Signer as _},
  elliptic_curve::{rand_core::OsRng, sec1::ToEncodedPoint as _},
};
use url::Url;
use zeroize::Zeroizing;

pub(super) struct Vapid {
  signing: SigningKey,
  public: String,
  subject: String,
}

impl Vapid {
  pub(super) fn load(path: &Path, public: &str, subject: &str) -> Result<Self> {
    rime_api::auth::check_origin(subject)
      .map_err(|_| anyhow::anyhow!("invalid RIME_PUBLIC_ORIGIN"))?;
    ensure!(
      subject.starts_with("https://"),
      "RIME_PUBLIC_ORIGIN must use HTTPS for VAPID"
    );
    let path = path
      .canonicalize()
      .context("VAPID key file is inaccessible")?;
    // Check the same file kind and mode as the master key before reading any bytes.
    let stat = path.metadata()?;
    ensure!(
      stat.is_file() && stat.permissions().mode() & 0o7777 == 0o600,
      "VAPID key must be a regular file with mode 0600"
    );
    let file = File::open(path).context("open VAPID key file")?;
    let stat = file.metadata()?;
    ensure!(
      stat.is_file() && stat.permissions().mode() & 0o7777 == 0o600,
      "VAPID key must be a regular file with mode 0600"
    );
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(33).read_to_end(&mut bytes)?;
    ensure!(bytes.len() == 32, "invalid VAPID key format");
    let secret =
      SecretKey::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid VAPID key format"))?;
    ensure!(
      public_key(&secret) == public,
      "RIME_VAPID_PUBLIC_KEY does not match the VAPID private key"
    );
    Ok(Self {
      signing: SigningKey::from(secret),
      public: public.into(),
      subject: subject.into(),
    })
  }

  pub(super) fn authorization(&self, endpoint: &Url, now: u64) -> Result<String> {
    let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&serde_json::json!({
      "aud": endpoint.origin().ascii_serialization(),
      "exp": now.saturating_add(12 * 3600),
      "sub": self.subject,
    }))?);
    let signed = format!("{header}.{claims}");
    let signature: Signature = self.signing.try_sign(signed.as_bytes())?;
    let signature = URL_SAFE_NO_PAD.encode(signature.to_bytes());
    Ok(format!("vapid t={signed}.{signature}, k={}", self.public))
  }
}

/// Creates the raw 32-byte VAPID key file with mode 0600 and returns its public key.
///
/// # Errors
/// The file already exists or could not be written and synced.
pub fn generate(path: &Path) -> Result<String> {
  let secret = SecretKey::random(&mut OsRng);
  let mut file = OpenOptions::new()
    .write(true)
    .create_new(true)
    .mode(0o600)
    .open(path)?;
  file.write_all(&Zeroizing::new(secret.to_bytes())[..])?;
  file.sync_all()?;
  let parent = path
    .parent()
    .filter(|parent| !parent.as_os_str().is_empty())
    .unwrap_or_else(|| Path::new("."));
  File::open(parent)?.sync_all()?;
  Ok(public_key(&secret))
}

fn public_key(secret: &SecretKey) -> String {
  URL_SAFE_NO_PAD.encode(secret.public_key().to_encoded_point(false).as_bytes())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use p256::ecdsa::{VerifyingKey, signature::Verifier as _};

  use super::*;

  #[test]
  fn vapid_jwt_and_key_file() {
    let path = std::env::temp_dir().join(format!(
      "rime-vapid-{}",
      rime_api::Hex32::from_bytes(&crate::kms::random().unwrap()).as_str()
    ));
    let public = generate(&path).unwrap();
    assert!(generate(&path).is_err());
    assert!(Vapid::load(&path, "wrong", "https://rime.example").is_err());
    assert!(Vapid::load(&path, &public, "http://localhost").is_err());
    let key = Vapid::load(&path, &public, "https://rime.example").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
    assert!(Vapid::load(&path, &public, "https://rime.example").is_err());
    std::fs::remove_file(path).unwrap();

    let url = Url::parse("https://example.com:8443/capability?q=private").unwrap();
    let auth = key.authorization(&url, 100).unwrap();
    let (jwt, advertised) = auth
      .strip_prefix("vapid t=")
      .unwrap()
      .split_once(", k=")
      .unwrap();
    assert_eq!(advertised, public);
    let (signed, sig) = jwt.rsplit_once('.').unwrap();
    let (header, claims) = signed.split_once('.').unwrap();
    let decode = |value| URL_SAFE_NO_PAD.decode(value).unwrap();
    let decode_json = |value| serde_json::from_slice::<serde_json::Value>(&decode(value)).unwrap();
    assert_eq!(
      decode_json(header),
      serde_json::json!({"alg":"ES256","typ":"JWT"})
    );
    assert_eq!(
      decode_json(claims),
      serde_json::json!({
        "aud": "https://example.com:8443", "sub":"https://rime.example", "exp": 100 + 12 * 3600,
      })
    );
    let verifying = VerifyingKey::from_sec1_bytes(&decode(advertised)).unwrap();
    verifying
      .verify(
        signed.as_bytes(),
        &Signature::from_slice(&decode(sig)).unwrap(),
      )
      .unwrap();
  }
}
