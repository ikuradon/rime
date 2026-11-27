use anyhow::{Context as _, Result, ensure};
use rime_core::{
  Zeroizing,
  server::{ConsumedCheckNonce, PersistedCheckNonce},
};
use rusqlite::{Connection, OptionalExtension as _, Transaction, params};

#[cfg(test)]
use super::Store;
use super::{Clock, Database, Id, Scope, jobs::JobNonceBinding};
use crate::kms::{Binding, FileKeys, KeyProvider, envelope_version, random};

const RECORDS: &str = "sealed_records";
const NONCES: &str = "secret_nonces";
pub(super) const STORAGE_CHECK_NONCE: &str = "enrollment-check";
pub(super) const JOB_NONCE_PREFIX: &str = "job-sign:";

pub(super) fn put(
  db: &Connection,
  keys: &FileKeys,
  id: &Id,
  purpose: &str,
  value: &[u8],
) -> Result<()> {
  put_envelope(db, id, purpose, &seal(keys, id, purpose, value)?)
}

pub(super) fn seal(keys: &FileKeys, id: &Id, purpose: &str, value: &[u8]) -> Result<Vec<u8>> {
  keys.seal(
    Binding {
      table: RECORDS,
      id,
      purpose,
    },
    value,
  )
}

pub(super) fn put_envelope(db: &Connection, id: &Id, purpose: &str, envelope: &[u8]) -> Result<()> {
  db.execute(
    "INSERT INTO sealed_records VALUES (?1, ?2, ?3)
     ON CONFLICT (id, purpose) DO UPDATE SET envelope = excluded.envelope",
    params![id, purpose, envelope],
  )?;
  Ok(())
}

pub(super) fn get(
  db: &Connection,
  keys: &FileKeys,
  id: &Id,
  purpose: &str,
) -> Result<Zeroizing<Vec<u8>>> {
  let envelope: Vec<u8> = db.query_row(
    "SELECT envelope FROM sealed_records WHERE id = ?1 AND purpose = ?2",
    params![id, purpose],
    |r| r.get(0),
  )?;
  keys.open(
    Binding {
      table: RECORDS,
      id,
      purpose,
    },
    &envelope,
  )
}

#[derive(PartialEq, Eq)]
pub(super) enum NonceWriter {
  Starting,
  Ready,
  ResetRequired,
}

/// State to recheck on the writer immediately before consuming a one-use nonce.
#[derive(Clone, Debug)]
pub(super) struct NonceGuard {
  /// Nonce epoch observed when the attempt was created.
  pub(super) epoch: Option<Id>,
  /// Scopes required by the attempt, including all affected accounts.
  pub(super) scopes: Vec<Scope>,
  /// Account, device and source pair whose tombstones would close the attempt.
  pub(super) source: Option<(Id, Id, Id)>,
}

#[cfg(test)]
impl Store {
  /// Publishes a new ID and encrypted one-use nonce for the target and purpose.
  /// # Errors
  /// Returns an error if the guard fails or either durable write fails.
  pub(super) async fn issue_nonce(
    &self,
    target: Id,
    purpose: String,
    guard: NonceGuard,
    value: Zeroizing<Vec<u8>>,
  ) -> Result<Id> {
    self
      .run(move |db| db.issue_nonce(&target, &purpose, &guard, &value))
      .await
  }

  /// Durably consumes a matching nonce before yielding its plaintext once.
  /// # Errors
  /// Returns an error if the attempt is closed, stale, already used or unavailable.
  pub(super) async fn consume_nonce(
    &self,
    target: Id,
    purpose: String,
    id: Id,
    guard: NonceGuard,
  ) -> Result<Zeroizing<Vec<u8>>> {
    self
      .run(move |db| db.consume_nonce(&target, &purpose, &id, &guard))
      .await
  }

  /// Stores an encrypted value bound to this record ID and purpose.
  /// # Errors
  /// The store is restoring, or wrapping or committing the record fails.
  pub(super) async fn write_secret(
    &self,
    id: Id,
    purpose: String,
    value: Zeroizing<Vec<u8>>,
  ) -> Result<()> {
    self
      .run(move |db| {
        ensure!(
          !db.in_safe_mode(),
          "secret writes unavailable during restore"
        );
        put(&db.main, &db.keys, &id, &purpose, &value)
      })
      .await
  }

  /// Opens a stored secret with the supplied record ID and purpose.
  /// # Errors
  /// The store is restoring or the row cannot be read and authenticated.
  pub(super) async fn read_secret(&self, id: Id, purpose: String) -> Result<Zeroizing<Vec<u8>>> {
    self
      .run(move |db| {
        ensure!(
          !db.in_safe_mode(),
          "secret reads unavailable during restore"
        );
        get(&db.main, &db.keys, &id, &purpose)
      })
      .await
  }
}

impl Database {
  pub(super) fn start_nonce_writer(&mut self) -> Result<()> {
    let unclean: bool = self.local.query_row(
      "SELECT nonce_writer_open FROM ratchet WHERE singleton = 1",
      [],
      |r| r.get(0),
    )?;
    if unclean && !self.in_safe_mode() {
      let has_refs = self
        .main
        .query_row("SELECT EXISTS (SELECT 1 FROM nonce_refs)", [], |r| {
          r.get::<_, bool>(0)
        })?;
      if has_refs {
        self.reset_nonce_attempts()?;
      }
    }
    // Establish the durable fallback before any T1 can run. A write failure
    // on both DBs may leave no record of the attempted consumption.
    self.local.execute(
      "UPDATE ratchet SET nonce_writer_open = 1 WHERE singleton = 1",
      [],
    )?;
    self.nonce_writer = NonceWriter::Ready;
    Ok(())
  }

  pub(super) fn close_nonce_writer(&self) {
    if self.nonce_writer == NonceWriter::Ready
      && !std::thread::panicking()
      && self
        .local
        .execute(
          "UPDATE ratchet SET nonce_writer_open = 0 WHERE singleton = 1",
          [],
        )
        .is_err()
    {
      tracing::warn!("could not record a clean nonce writer shutdown");
    }
  }

  fn reset_nonce_attempts(&mut self) -> Result<()> {
    let epoch: Id = random()?;
    let tx = self.main.transaction()?;
    tx.execute(
      "UPDATE store_state SET nonce_epoch = ?1 WHERE singleton = 1",
      [epoch],
    )?;
    super::jobs::invalidate_leases(&tx)?;
    tx.execute("DELETE FROM nonce_refs", [])?;
    tx.commit()?;
    self.local.execute("DELETE FROM secret_nonces", [])?;
    Ok(())
  }

  pub(super) fn nonce_epoch(&mut self) -> Result<Option<Id>> {
    ensure!(
      !self.in_safe_mode(),
      "nonce operations unavailable during restore"
    );
    if self.nonce_writer == NonceWriter::ResetRequired {
      self.reset_nonce_attempts()?;
      self.nonce_writer = NonceWriter::Ready;
    }
    Ok(
      self
        .main
        .query_row("SELECT nonce_epoch FROM store_state", [], |r| r.get(0))?,
    )
  }

  fn check_nonce_guard(&mut self, guard: &NonceGuard) -> Result<()> {
    ensure!(
      self.nonce_epoch()? == guard.epoch && !self.scopes_closed(&guard.scopes)?,
      "nonce attempt is closed"
    );
    if let Some((account, device, pair)) = guard.source {
      ensure!(
        !self.pair_revoked(&account, &device, &pair)?,
        "nonce source is revoked"
      );
    }
    Ok(())
  }

  #[cfg(test)]
  pub(super) fn issue_nonce(
    &mut self,
    target: &Id,
    purpose: &str,
    guard: &NonceGuard,
    value: &[u8],
  ) -> Result<Id> {
    check_test_nonce_purpose(purpose)?;
    self.issue_nonce_with(target, purpose, guard, value, |_, id| Ok(*id))
  }

  pub(super) fn issue_storage_check_nonce<T>(
    &mut self,
    enrollment: &Id,
    guard: &NonceGuard,
    nonce: &PersistedCheckNonce,
    publish: impl FnOnce(&Transaction<'_>, &Id) -> Result<T>,
  ) -> Result<T> {
    self.issue_nonce_with(
      enrollment,
      STORAGE_CHECK_NONCE,
      guard,
      nonce.as_bytes(),
      publish,
    )
  }

  pub(super) fn issue_job_nonce<T>(
    &mut self,
    binding: &JobNonceBinding,
    guard: &NonceGuard,
    value: &[u8],
    publish: impl FnOnce(&Transaction<'_>, &Id) -> Result<T>,
  ) -> Result<T> {
    self.issue_nonce_with(binding.target(), binding.purpose(), guard, value, publish)
  }

  fn issue_nonce_with<T>(
    &mut self,
    target: &Id,
    purpose: &str,
    guard: &NonceGuard,
    value: &[u8],
    publish: impl FnOnce(&Transaction<'_>, &Id) -> Result<T>,
  ) -> Result<T> {
    self.check_nonce_guard(guard)?;
    let id: Id = random()?;
    let envelope = self.keys.seal(
      Binding {
        table: NONCES,
        id: &id,
        purpose,
      },
      value,
    )?;
    let previous: Option<Id> = self
      .main
      .query_row(
        "SELECT nonce_id FROM nonce_refs WHERE target = ?1 AND purpose = ?2",
        params![target, purpose],
        |r| r.get(0),
      )
      .optional()?;
    self.local.execute(
      "INSERT INTO secret_nonces (id, purpose, envelope) VALUES (?1, ?2, ?3)",
      params![id, purpose, envelope],
    )?;
    let tx = self.main.transaction()?;
    tx.execute(
      "INSERT INTO nonce_refs VALUES (?1, ?2, ?3, 0)
       ON CONFLICT (target, purpose) DO UPDATE SET nonce_id = excluded.nonce_id, consumed = 0",
      params![target, purpose, id],
    )?;
    let result = publish(&tx, &id)?;
    tx.commit()?;
    if let Some(previous) = previous {
      self
        .local
        .execute("DELETE FROM secret_nonces WHERE id = ?1", [previous])?;
    }
    Ok(result)
  }

  pub(super) fn nonce_available(&self, target: &Id, purpose: &str, id: &Id) -> Result<bool> {
    let referenced = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM nonce_refs WHERE target = ?1 AND purpose = ?2 AND nonce_id = ?3 AND consumed = 0)",
      params![target, purpose, id], |r| r.get::<_, bool>(0),
    )?;
    Ok(referenced && self.local.query_row(
      "SELECT EXISTS (SELECT 1 FROM secret_nonces WHERE id = ?1 AND purpose = ?2 AND burning = 0)",
      params![id, purpose], |r| r.get::<_, bool>(0),
    )?)
  }

  #[cfg(test)]
  pub(super) fn consume_nonce(
    &mut self,
    target: &Id,
    purpose: &str,
    id: &Id,
    guard: &NonceGuard,
  ) -> Result<Zeroizing<Vec<u8>>> {
    check_test_nonce_purpose(purpose)?;
    self.consume_nonce_with(target, purpose, id, guard, |_| Ok(()))
  }

  pub(super) fn consume_storage_check_nonce(
    &mut self,
    enrollment: &Id,
    challenge: &Id,
    nonce_id: &Id,
    guard: &NonceGuard,
  ) -> Result<ConsumedCheckNonce> {
    let nonce =
      self.consume_nonce_with(enrollment, STORAGE_CHECK_NONCE, nonce_id, guard, |_| Ok(()))?;
    #[cfg(test)]
    self.at("enrollment_t1");
    Ok(PersistedCheckNonce::open(&nonce, enrollment, challenge)?)
  }

  pub(super) fn consume_job_nonce(
    &mut self,
    binding: &JobNonceBinding,
    id: &Id,
    guard: &NonceGuard,
    record: impl FnOnce(&Transaction<'_>) -> Result<()>,
  ) -> Result<Zeroizing<Vec<u8>>> {
    self.consume_nonce_with(binding.target(), binding.purpose(), id, guard, record)
  }

  fn consume_nonce_with(
    &mut self,
    target: &Id,
    purpose: &str,
    id: &Id,
    guard: &NonceGuard,
    record: impl FnOnce(&Transaction<'_>) -> Result<()>,
  ) -> Result<Zeroizing<Vec<u8>>> {
    self.check_nonce_guard(guard)?;
    let matches = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM nonce_refs
       WHERE target = ?1 AND purpose = ?2 AND nonce_id = ?3 AND consumed = 0)",
      params![target, purpose, id],
      |r| r.get::<_, bool>(0),
    )?;
    ensure!(matches, "nonce attempt is closed");

    let deleted = self.delete_nonce(id, purpose);

    #[cfg(test)]
    self.at("nonce_local_committed");

    let recorded = (|| -> Result<()> {
      let tx = self.main.transaction()?;
      let changed = tx.execute(
        "UPDATE nonce_refs SET consumed = 1 WHERE target = ?1 AND purpose = ?2 AND nonce_id = ?3 AND consumed = 0",
        params![target, purpose, id],
      )?;
      ensure!(changed == 1, "nonce attempt is closed");
      record(&tx)?;
      tx.commit()?;
      Ok(())
    })();
    if !matches!(deleted, Ok(Some(_))) && recorded.is_err() {
      self.nonce_writer = NonceWriter::ResetRequired;
    }
    recorded?;
    #[cfg(test)]
    self.at("nonce_main_committed");
    let envelope = deleted?.context("nonce attempt is closed")?;
    self.keys.open(
      Binding {
        table: NONCES,
        id,
        purpose,
      },
      &envelope,
    )
  }

  fn delete_nonce(&mut self, id: &Id, purpose: &str) -> Result<Option<Vec<u8>>> {
    // The durable burning mark prevents fallback to a usable row if deletion fails.
    let claim = self.local.transaction()?;
    let claimed = claim.execute(
      "UPDATE secret_nonces SET burning = 1 WHERE id = ?1 AND purpose = ?2 AND burning = 0",
      params![id, purpose],
    )?;
    #[cfg(test)]
    (self.checkpoint)("before_nonce_commit");
    claim.commit()?;
    if claimed != 1 {
      return Ok(None);
    }
    #[cfg(test)]
    self.at("nonce_burning");

    let tx = self.local.transaction()?;
    let envelope = tx.query_row(
      "DELETE FROM secret_nonces WHERE id = ?1 AND purpose = ?2 AND burning = 1 RETURNING envelope",
      params![id, purpose], |r| r.get(0),
    ).optional()?;
    tx.commit()?;
    Ok(envelope)
  }

  pub(super) fn prune_nonces(&mut self) -> Result<()> {
    self
      .local
      .execute("DELETE FROM secret_nonces WHERE burning = 1", [])?;
    let rows = {
      let mut stmt = self
        .local
        .prepare("SELECT id, purpose FROM secret_nonces")?;
      stmt
        .query_map([], |r| Ok((r.get::<_, Id>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let tx = self.local.transaction()?;
    for (id, purpose) in rows {
      let referenced = self.main.query_row(
        "SELECT EXISTS (SELECT 1 FROM nonce_refs WHERE nonce_id = ?1 AND purpose = ?2 AND consumed = 0)",
        params![id, purpose], |r| r.get::<_, bool>(0),
      )?;
      if !referenced {
        tx.execute("DELETE FROM secret_nonces WHERE id = ?1", [id])?;
      }
    }
    tx.commit()?;
    Ok(())
  }

  pub(super) fn rotate_keys(&mut self, clock: &dyn Clock) -> Result<()> {
    self.keys.begin_rotation()?;
    #[cfg(test)]
    self.at("key_ring_saved");
    self.rewrap_envelopes()?;
    self.keys.finish_rotation(clock.now())
  }

  pub(super) fn rewrap_envelopes(&mut self) -> Result<()> {
    rewrap(&mut self.main, &self.keys, RECORDS)?;
    #[cfg(test)]
    self.at("key_main_rewrapped");
    rewrap(&mut self.local, &self.keys, NONCES)?;
    rewrap(&mut self.local, &self.keys, super::audit::CURSOR_KEYS)
  }

  pub(super) fn retire_keys(&mut self, now: u64) -> Result<usize> {
    require_current(&self.main, &self.keys, RECORDS)?;
    require_current(&self.local, &self.keys, NONCES)?;
    require_current(&self.local, &self.keys, super::audit::CURSOR_KEYS)?;
    self.keys.retire(now)
  }
}

#[cfg(test)]
fn check_test_nonce_purpose(purpose: &str) -> Result<()> {
  ensure!(
    purpose != STORAGE_CHECK_NONCE && !purpose.starts_with(JOB_NONCE_PREFIX),
    "protocol nonces require their typed operation"
  );
  Ok(())
}

type Envelope = (Id, String, Vec<u8>);

fn envelopes(db: &Connection, table: &str) -> Result<Vec<Envelope>> {
  let mut stmt = db.prepare(&format!("SELECT id, purpose, envelope FROM {table}"))?;
  Ok(
    stmt
      .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
      .collect::<rusqlite::Result<_>>()?,
  )
}

fn require_current(db: &Connection, keys: &FileKeys, table: &str) -> Result<()> {
  for (id, purpose, envelope) in envelopes(db, table)? {
    keys.open(
      Binding {
        table,
        id: &id,
        purpose: &purpose,
      },
      &envelope,
    )?;
    ensure!(
      envelope_version(&envelope)? == keys.current(),
      "old key is still in use; rotate first"
    );
  }
  Ok(())
}

fn rewrap(db: &mut Connection, keys: &FileKeys, table: &str) -> Result<()> {
  let tx = db.transaction()?;
  let sql = format!("UPDATE {table} SET envelope = ?3 WHERE id = ?1 AND purpose = ?2");
  for (id, purpose, envelope) in envelopes(&tx, table)? {
    let binding = Binding {
      table,
      id: &id,
      purpose: &purpose,
    };
    let plaintext = keys.open(binding, &envelope)?;
    if envelope_version(&envelope)? != keys.current() {
      tx.execute(&sql, params![id, purpose, keys.seal(binding, &plaintext)?])?;
    }
  }
  tx.commit()?;
  Ok(())
}
