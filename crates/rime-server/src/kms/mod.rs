//! Local key provider and versioned envelopes.

use std::{
  collections::BTreeMap,
  fs::{File, OpenOptions},
  io::{Read, Write as _},
  os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _},
  path::{Path, PathBuf},
};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use chacha20poly1305::{
  KeyInit as _, XChaCha20Poly1305, XNonce,
  aead::{Aead as _, Payload},
};
use rime_core::{OsRng, RngCore as _, Zeroizing};

const MAGIC: &[u8; 8] = b"RIMEKEY1";
const ENVELOPE_FORMAT: u8 = 1;
const WRAP_NONCE: std::ops::Range<usize> = 5..29;
const WRAPPED_DEK: std::ops::Range<usize> = 29..77;
const DATA_NONCE: std::ops::Range<usize> = 77..101;
const DATA_START: usize = 101;
const NEVER: u64 = u64::MAX;
pub(crate) const RETENTION_SECONDS: u64 = 30 * 24 * 60 * 60;

pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
  let mut bytes = [0; N];
  OsRng
    .try_fill_bytes(&mut bytes)
    .map_err(|_| anyhow!("OS random source failed"))?;
  Ok(bytes)
}

/// Unambiguous binding for an encrypted value. IDs must be stable across backups.
#[derive(Clone, Copy, Debug)]
pub struct Binding<'a> {
  /// SQL table or another fixed domain.
  pub table: &'a str,
  /// Stable row identifier.
  pub id: &'a [u8],
  /// Purpose within the table.
  pub purpose: &'a str,
}

/// Provider for durable encryption of server secrets.
pub trait KeyProvider {
  /// Encrypts a secret under the current key.
  /// # Errors
  /// Returns an error if encryption or random nonce generation fails.
  fn seal(&self, binding: Binding<'_>, bytes: &[u8]) -> Result<Vec<u8>>;

  /// Authenticates and decrypts a secret against its expected binding.
  /// # Errors
  /// Returns an error for an unknown version, invalid format, or authentication failure.
  fn open(&self, binding: Binding<'_>, envelope: &[u8]) -> Result<Zeroizing<Vec<u8>>>;
}

struct Key {
  bytes: Zeroizing<[u8; 32]>,
  retire_after: u64,
}

pub(crate) struct FileKeys {
  path: PathBuf,
  current: u32,
  entries: BTreeMap<u32, Key>,
  _lock: KeyFileLock,
}

struct KeyFileLock(File);

impl Drop for KeyFileLock {
  fn drop(&mut self) {
    // A concurrent fork can briefly inherit the open file description.
    // Unlock explicitly so that descriptor cannot delay the next load.
    if let Err(error) = self.0.unlock() {
      tracing::warn!(kind = ?error.kind(), "could not release the master key lock");
    }
  }
}

impl FileKeys {
  pub(crate) fn load(path: &Path) -> Result<Self> {
    let path = path
      .canonicalize()
      .context("master key file is inaccessible")?;
    let lock = OpenOptions::new()
      .write(true)
      .create(true)
      .truncate(false)
      .mode(0o600)
      .open(sidecar(&path, ".rime-key.lock"))
      .context("open master key lock")?;
    lock.try_lock().context("master key is already in use")?;
    let lock = KeyFileLock(lock);
    let mut file = File::open(&path).context("open master key file")?;
    let stat = file.metadata()?;
    ensure!(
      stat.is_file() && stat.permissions().mode() & 0o7777 == 0o600,
      "master key must be a regular file with mode 0600"
    );
    let mut bytes = Zeroizing::new(Vec::new());
    // One entry takes 44 bytes. The bound permits centuries of daily rotations.
    let limit = 4 * 1024 * 1024;
    Read::by_ref(&mut file)
      .take(limit + 1)
      .read_to_end(&mut bytes)?;
    ensure!(
      bytes.len() <= usize::try_from(limit)?,
      "invalid master key format"
    );
    let (current, entries) = Self::decode(&bytes)?;
    match std::fs::remove_file(sidecar(&path, ".rime-rotating")) {
      Ok(()) => {}
      Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
      Err(error) => return Err(error).context("remove interrupted key staging file"),
    }
    // A crashed rotation may have renamed the staging file before syncing its directory.
    sync_parent(&path)?;
    Ok(Self {
      path,
      current,
      entries,
      _lock: lock,
    })
  }

  fn decode(bytes: &[u8]) -> Result<(u32, BTreeMap<u32, Key>)> {
    if let Ok(key) = <[u8; 32]>::try_from(bytes) {
      return Ok((
        1,
        BTreeMap::from([(
          1,
          Key {
            bytes: Zeroizing::new(key),
            retire_after: NEVER,
          },
        )]),
      ));
    }
    let invalid = || anyhow!("invalid master key format");
    let rest = bytes.strip_prefix(MAGIC).ok_or_else(invalid)?;
    let (current, rest) = rest.split_first_chunk::<4>().ok_or_else(invalid)?;
    let current = u32::from_be_bytes(*current);
    let (chunks, remainder) = rest.as_chunks::<44>();
    ensure!(remainder.is_empty(), "invalid master key format");
    let mut entries = BTreeMap::new();
    for entry in chunks {
      let version = u32::from_be_bytes(entry[..4].try_into()?);
      let retire_after = u64::from_be_bytes(entry[4..12].try_into()?);
      let bytes = Zeroizing::new(entry[12..].try_into()?);
      ensure!(
        version > 0
          && version <= current
          && entries
            .insert(
              version,
              Key {
                bytes,
                retire_after
              }
            )
            .is_none(),
        "invalid master key format"
      );
    }
    ensure!(
      entries
        .get(&current)
        .is_some_and(|key| key.retire_after == NEVER),
      "invalid master key format"
    );
    Ok((current, entries))
  }

  fn save(&self, keep: impl Fn(u32, &Key) -> bool) -> Result<()> {
    let temporary = sidecar(&self.path, ".rime-rotating");
    let mut file = OpenOptions::new()
      .write(true)
      .create_new(true)
      .mode(0o600)
      .open(&temporary)?;
    let result = (|| -> Result<()> {
      file.write_all(MAGIC)?;
      file.write_all(&self.current.to_be_bytes())?;
      for (&version, key) in &self.entries {
        if keep(version, key) {
          file.write_all(&version.to_be_bytes())?;
          file.write_all(&key.retire_after.to_be_bytes())?;
          file.write_all(&*key.bytes)?;
        }
      }
      file.sync_all()?;
      std::fs::rename(&temporary, &self.path)?;
      #[cfg(test)]
      key_checkpoint("key_ring_renamed")?;
      sync_parent(&self.path)
    })();
    if result.is_err() {
      let _ = std::fs::remove_file(&temporary);
    }
    result.context("persist master key file")
  }

  pub(crate) fn current(&self) -> u32 {
    self.current
  }

  pub(crate) fn rotation_pending(&self) -> bool {
    self
      .entries
      .iter()
      .any(|(&version, key)| version != self.current && key.retire_after == NEVER)
  }

  pub(crate) fn begin_rotation(&mut self) -> Result<()> {
    if !self.rotation_pending() {
      let previous = self.current;
      let version = previous.checked_add(1).context("key version exhausted")?;
      let bytes = Zeroizing::new(random()?);
      self.entries.insert(
        version,
        Key {
          bytes,
          retire_after: NEVER,
        },
      );
      self.current = version;
      if let Err(error) = self.save(|_, _| true) {
        self.current = previous;
        self.entries.remove(&version);
        return Err(error);
      }
    }
    Ok(())
  }

  pub(crate) fn finish_rotation(&mut self, now: u64) -> Result<()> {
    let retire_after = now
      .checked_add(RETENTION_SECONDS)
      .context("retirement time out of range")?;
    let pending: Vec<_> = self
      .entries
      .iter()
      .filter_map(|(&version, key)| {
        (version != self.current && key.retire_after == NEVER).then_some(version)
      })
      .collect();
    for version in &pending {
      self
        .entries
        .get_mut(version)
        .context("missing pending key")?
        .retire_after = retire_after;
    }
    if let Err(error) = self.save(|_, _| true) {
      for version in pending {
        self
          .entries
          .get_mut(&version)
          .context("missing pending key")?
          .retire_after = NEVER;
      }
      return Err(error);
    }
    Ok(())
  }

  pub(crate) fn retire(&mut self, now: u64) -> Result<usize> {
    ensure!(
      !self.rotation_pending(),
      "finish pending key rotation first"
    );
    let keep = |version, key: &Key| version == self.current || key.retire_after >= now;
    self.save(keep)?;
    let before = self.entries.len();
    self.entries.retain(|version, key| keep(*version, key));
    Ok(before - self.entries.len())
  }

  fn cipher(&self, version: u32) -> Result<XChaCha20Poly1305> {
    let key = self
      .entries
      .get(&version)
      .context("envelope key version is unavailable")?;
    Ok(XChaCha20Poly1305::new((&*key.bytes).into()))
  }
}

#[cfg(test)]
mod tests {
  use std::os::unix::fs::DirBuilderExt as _;

  use super::*;

  #[test]
  fn dropping_file_keys_unlocks_even_if_another_descriptor_is_alive() -> Result<()> {
    let suffix = rime_api::Hex32::from_bytes(&random()?);
    let directory = std::env::temp_dir().join(format!("rime-key-lock-{}", suffix.as_str()));
    std::fs::DirBuilder::new().mode(0o700).create(&directory)?;
    let result = (|| {
      let path = directory.join("master.key");
      OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?
        .write_all(&[7; 32])?;
      let keys = FileKeys::load(&path)?;
      let FileKeys { _lock: lock, .. } = &keys;
      // Model a child that has forked and still holds its inherited descriptor.
      let inherited = lock.0.try_clone()?;
      ensure!(
        FileKeys::load(&path).is_err(),
        "live key provider lost exclusivity"
      );
      drop(keys);
      drop(FileKeys::load(&path)?);
      drop(inherited);
      Ok(())
    })();
    std::fs::remove_dir_all(directory)?;
    result
  }
}

fn sync_parent(path: &Path) -> Result<()> {
  let parent = path.parent().context("master key path has no parent")?;
  (|| {
    #[cfg(test)]
    key_checkpoint("key_parent_sync")?;
    File::open(parent)?.sync_all()
  })()
  .context("sync master key directory")
}

#[cfg(test)]
type KeyCheckpoint = fn(&str) -> std::io::Result<()>;

#[cfg(test)]
thread_local! {
  static KEY_CHECKPOINT: std::cell::Cell<KeyCheckpoint> = const { std::cell::Cell::new(|_| Ok(())) };
}

#[cfg(test)]
fn key_checkpoint(stage: &str) -> std::io::Result<()> {
  KEY_CHECKPOINT.get()(stage)
}

#[cfg(test)]
pub(crate) fn with_key_checkpoint<T>(checkpoint: KeyCheckpoint, action: impl FnOnce() -> T) -> T {
  let previous = KEY_CHECKPOINT.replace(checkpoint);
  let result = action();
  KEY_CHECKPOINT.set(previous);
  result
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
  let mut name = path.as_os_str().to_os_string();
  name.push(suffix);
  PathBuf::from(name)
}

pub(crate) fn envelope_version(envelope: &[u8]) -> Result<u32> {
  if envelope.len() < DATA_START + 16 || envelope[0] != ENVELOPE_FORMAT {
    bail!("invalid envelope format");
  }
  Ok(u32::from_be_bytes(envelope[1..5].try_into()?))
}

fn aad(binding: Binding<'_>, version: u32) -> Result<Vec<u8>> {
  let mut aad = b"rime/server/storage\x01".to_vec();
  aad.extend(version.to_be_bytes());
  for part in [
    binding.table.as_bytes(),
    binding.id,
    binding.purpose.as_bytes(),
  ] {
    aad.extend(u32::try_from(part.len())?.to_be_bytes());
    aad.extend(part);
  }
  Ok(aad)
}

impl KeyProvider for FileKeys {
  fn seal(&self, binding: Binding<'_>, bytes: &[u8]) -> Result<Vec<u8>> {
    let aad = aad(binding, self.current)?;
    let dek: Zeroizing<[u8; 32]> = Zeroizing::new(random()?);
    let wrap_nonce: [u8; 24] = random()?;
    let data_nonce: [u8; 24] = random()?;
    let wrapped = self
      .cipher(self.current)?
      .encrypt(
        &XNonce::from(wrap_nonce),
        Payload {
          msg: &*dek,
          aad: &aad,
        },
      )
      .map_err(|_| anyhow!("envelope encryption failed"))?;
    let ciphertext = XChaCha20Poly1305::new((&*dek).into())
      .encrypt(
        &XNonce::from(data_nonce),
        Payload {
          msg: bytes,
          aad: &aad,
        },
      )
      .map_err(|_| anyhow!("envelope encryption failed"))?;
    let mut output = vec![ENVELOPE_FORMAT];
    output.extend(self.current.to_be_bytes());
    output.extend(wrap_nonce);
    output.extend(wrapped);
    output.extend(data_nonce);
    output.extend(ciphertext);
    Ok(output)
  }

  fn open(&self, binding: Binding<'_>, envelope: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let version = envelope_version(envelope)?;
    let aad = aad(binding, version)?;
    let wrap_nonce: [u8; 24] = envelope[WRAP_NONCE].try_into()?;
    let data_nonce: [u8; 24] = envelope[DATA_NONCE].try_into()?;
    let invalid = || anyhow!("envelope authentication failed");
    let dek = Zeroizing::new(
      self
        .cipher(version)?
        .decrypt(
          &XNonce::from(wrap_nonce),
          Payload {
            msg: &envelope[WRAPPED_DEK],
            aad: &aad,
          },
        )
        .map_err(|_| invalid())?,
    );
    let dek: &[u8; 32] = dek.as_slice().try_into().map_err(|_| invalid())?;
    XChaCha20Poly1305::new(dek.into())
      .decrypt(
        &XNonce::from(data_nonce),
        Payload {
          msg: &envelope[DATA_START..],
          aad: &aad,
        },
      )
      .map(Zeroizing::new)
      .map_err(|_| invalid())
  }
}
