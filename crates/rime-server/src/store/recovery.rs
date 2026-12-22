use std::{
  fs::{File, OpenOptions},
  os::unix::fs::OpenOptionsExt as _,
  path::Path,
  time::Duration,
};

use anyhow::{Context as _, Result, ensure};
use rusqlite::{Connection, OptionalExtension as _, Transaction, backup::Backup, params};
use sha2::{Digest as _, Sha256};

use super::{Database, Id, Store, record_commit, sequence};
use crate::kms::random;

/// Counter families tracked independently across backup restores.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i64)]
pub enum CounterKind {
  /// Version of the device list.
  DeviceList = 1,
  /// Version of membership.
  Membership = 2,
  /// Most recently reserved kit generation.
  KitGeneration = 3,
  /// Version and identity of A's ownership.
  Ownership = 4,
  /// Sequence and hash of the permission log head.
  LogHead = 5,
  /// Consumed invite, keyed by its SHA-256 hash.
  Invite = 6,
  /// Account-level closure.
  Account = 7,
  /// Creating device closure.
  Creator = 8,
}

/// A function that may be closed independently during recovery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
  /// Account, invite digest or creator key, depending on the counter family.
  pub subject: Id,
  /// Counter family to check.
  pub kind: CounterKind,
}

/// One postcondition of a tracked write.
#[derive(Clone, Debug)]
pub struct CounterUpdate {
  /// Function this write affects.
  pub scope: Scope,
  /// Monotonically increasing version.
  pub version: i64,
  /// Identity or hash at this version, if any.
  pub value: Vec<u8>,
}

/// Durable revocation. A missing pair ID revokes the entire device.
#[derive(Clone, Copy, Debug)]
pub struct Tombstone {
  /// Owning account.
  pub account: Id,
  /// Device whose authority was revoked.
  pub device: Id,
  /// Pair to revoke, or the entire device if absent.
  pub pair: Option<Id>,
  /// Effective Unix timestamp.
  pub at: u64,
}

impl Store {
  /// Writes the given counter changes and advances the ratchet.
  /// # Errors
  /// An affected scope is closed, the store is restoring, or the write failed.
  pub async fn update_counters(&self, updates: Vec<CounterUpdate>) -> Result<()> {
    self
      .run(move |db| {
        ensure!(
          updates
            .iter()
            .all(|entry| (1..=5).contains(&(entry.scope.kind as i64))),
          "expected account counters"
        );
        db.tracked(&updates, |_| Ok(()))
      })
      .await
  }

  /// Checks whether any affected scope is closed by recovery or isolation.
  /// # Errors
  /// Returns an error if SQLite is unavailable.
  pub async fn scopes_closed(&self, scopes: Vec<Scope>) -> Result<bool> {
    self.run(move |db| db.scopes_closed(&scopes)).await
  }

  /// Commits a revocation locally, then applies it to the main database.
  /// # Errors
  /// The store is restoring, or a write failed. A committed tombstone stays effective.
  pub async fn revoke(&self, tombstone: Tombstone) -> Result<()> {
    self.run(move |db| db.revoke(tombstone)).await
  }

  /// Checks the durable tombstones before authorizing a pair operation.
  /// # Errors
  /// Returns an error if SQLite is unavailable.
  pub async fn pair_revoked(&self, account: Id, device: Id, pair: Id) -> Result<bool> {
    self
      .run(move |db| db.pair_revoked(&account, &device, &pair))
      .await
  }
}

type Point = (i64, Vec<u8>);

pub(super) struct LogIntent {
  operation: Id,
  base: i64,
  account: Id,
  old: Option<Point>,
}

pub(super) fn point(db: &Connection, scope: Scope) -> Result<Option<Point>> {
  Ok(
    db.query_row(
      "SELECT version, value FROM counters WHERE subject = ?1 AND kind = ?2",
      params![scope.subject, scope.kind as i64],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?,
  )
}

const UPSERT_COUNTER: &str = "
  INSERT INTO counters VALUES (?1, ?2, ?3, ?4)
  ON CONFLICT (subject, kind) DO UPDATE SET version = excluded.version, value = excluded.value
  WHERE excluded.version > counters.version";

const ADVANCE: &str = "UPDATE ratchet SET commit_seq = max(commit_seq, ?1) WHERE singleton = 1";

pub(super) fn ratchet_seq(db: &Connection) -> Result<i64> {
  Ok(db.query_row(
    "SELECT commit_seq FROM ratchet WHERE singleton = 1",
    [],
    |r| r.get(0),
  )?)
}

fn counter_divergence(
  main: &Connection,
  local: &Connection,
  include_isolated: bool,
) -> Result<Option<Id>> {
  let mut stmt = local.prepare(
    "SELECT subject, kind, version, value FROM counters AS c
     WHERE ?1 OR NOT EXISTS (SELECT 1 FROM isolation WHERE account_id = c.subject AND kind = c.kind)
     ORDER BY subject, kind",
  )?;
  let mut rows = stmt.query([include_isolated])?;
  let mut digest = None;
  while let Some(row) = rows.next()? {
    let subject: Id = row.get(0)?;
    let kind: i64 = row.get(1)?;
    let version: i64 = row.get(2)?;
    let value: Vec<u8> = row.get(3)?;
    let main_value: Option<Point> = main
      .query_row(
        "SELECT version, value FROM counters WHERE subject = ?1 AND kind = ?2",
        params![subject, kind],
        |r| Ok((r.get(0)?, r.get(1)?)),
      )
      .optional()?;
    let invite_unused = kind == CounterKind::Invite as i64
      && !main.query_row(
        "SELECT EXISTS (SELECT 1 FROM invites WHERE code_hash = ?1 AND consumed = 1)",
        params![subject],
        |r| r.get::<_, bool>(0),
      )?;
    if invite_unused || behind(main_value.as_ref(), version, &value) {
      let digest = digest.get_or_insert_with(Sha256::new);
      digest.update(subject);
      digest.update(kind.to_be_bytes());
      digest.update(version.to_be_bytes());
      digest.update(Sha256::digest(value));
      digest.update([u8::from(invite_unused), u8::from(main_value.is_some())]);
      if let Some((version, value)) = main_value {
        digest.update(version.to_be_bytes());
        digest.update(Sha256::digest(value));
      }
    }
  }
  Ok(digest.map(|digest| digest.finalize().into()))
}

fn insert_tombstone(local: &Connection, mark: Tombstone, actor: Option<Id>) -> Result<Option<Id>> {
  let operation: Id = random()?;
  let inserted = local.execute(
    "INSERT INTO tombstones VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (account_id, device_key, pair_id) DO NOTHING",
    params![
      operation,
      mark.account,
      mark.device,
      pair_bytes(&mark),
      mark.at
    ],
  )?;
  if inserted == 1 && mark.pair.is_none() {
    super::audit::Fact {
      account: mark.account,
      kind: "device_revoked",
      occurred_at: mark.at,
      actor,
      target: mark.device,
      identity: mark.device,
    }
    .record(local, None)?;
  }
  Ok((inserted == 1).then_some(operation))
}

fn mark_repair_tombstone(tx: &Connection, operation: Id) -> Result<()> {
  tx.execute(
    "INSERT INTO log_repair_tombstone_ops VALUES (?1)",
    [operation],
  )?;
  Ok(())
}

fn behind(main: Option<&Point>, version: i64, value: &[u8]) -> bool {
  main.is_none_or(|(v, data)| *v < version || (*v == version && data != value))
}

impl Database {
  pub(super) fn scopes_closed(&self, scopes: &[Scope]) -> Result<bool> {
    if self.safe_mode {
      return Ok(true);
    }
    Self::scopes_closed_in(&self.local, scopes)
  }

  pub(super) fn scopes_closed_in(local: &Connection, scopes: &[Scope]) -> Result<bool> {
    Self::scopes_closed_except_hold(local, scopes, None)
  }

  pub(super) fn scopes_closed_except_hold(
    local: &Connection,
    scopes: &[Scope],
    except_hold: Option<Id>,
  ) -> Result<bool> {
    for scope in scopes {
      // An account-wide mark applies to every operation in that account.
      let closed = local.query_row(
        "SELECT EXISTS (
          SELECT 1 FROM intent_targets WHERE subject = ?1 AND kind IN (?2, ?3)
          UNION ALL SELECT 1 FROM isolation WHERE account_id = ?1 AND kind = ?2
          UNION ALL SELECT 1 FROM log_repair_holds
            WHERE account_id = ?1 AND ?2 = ?4 AND account_id IS NOT ?5
        )",
        params![
          scope.subject,
          scope.kind as i64,
          CounterKind::Account as i64,
          CounterKind::LogHead as i64,
          except_hold
        ],
        |r| r.get::<_, bool>(0),
      )?;
      if closed {
        return Ok(true);
      }
    }
    Ok(false)
  }

  pub(super) fn tracked<T>(
    &mut self,
    updates: &[CounterUpdate],
    write: impl FnOnce(&Transaction<'_>) -> Result<T>,
  ) -> Result<T> {
    self.tracked_with_local(updates, |main, _| write(main))
  }

  pub(super) fn tracked_with_local<T>(
    &mut self,
    updates: &[CounterUpdate],
    write: impl FnOnce(&Transaction<'_>, &Connection) -> Result<T>,
  ) -> Result<T> {
    self.tracked_with_audit(updates, &[], &[], write)
  }

  pub(super) fn tracked_with_audit<T>(
    &mut self,
    updates: &[CounterUpdate],
    marks: &[(Id, Tombstone)],
    facts: &[super::audit::Fact],
    write: impl FnOnce(&Transaction<'_>, &Connection) -> Result<T>,
  ) -> Result<T> {
    self.tracked_write(updates, marks, facts, None, write)
  }

  // Keep the intent, known rollback, and commit ordering together.
  #[allow(clippy::too_many_lines)]
  pub(super) fn tracked_write<T>(
    &mut self,
    updates: &[CounterUpdate],
    marks: &[(Id, Tombstone)],
    facts: &[super::audit::Fact],
    repair: Option<super::sync::RepairWrite<'_>>,
    write: impl FnOnce(&Transaction<'_>, &Connection) -> Result<T>,
  ) -> Result<T> {
    ensure!(
      !self.safe_mode && !updates.is_empty(),
      "tracked writes unavailable"
    );
    let scopes: Vec<_> = updates.iter().map(|u| u.scope).collect();
    let except_hold = match &repair {
      Some(repair) => repair.hold_exception(&self.local)?,
      None => None,
    };
    ensure!(
      !Self::scopes_closed_except_hold(&self.local, &scopes, except_hold)?,
      "affected scope is closed"
    );
    let operation: Id = random()?;
    let base_seq = sequence(&self.main)?;
    let intent = self.local.transaction()?;
    intent.execute(
      "INSERT INTO intent VALUES (?1, ?2)",
      params![operation, base_seq],
    )?;
    super::storage::mark_intent(&intent, operation)?;
    for update in updates {
      let old = point(&self.main, update.scope)?;
      ensure!(
        old.as_ref().is_none_or(|(v, _)| *v < update.version),
        "counter must increase"
      );
      intent.execute(
        "INSERT INTO intent_targets VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
          operation,
          update.scope.subject,
          update.scope.kind as i64,
          old.as_ref().map(|(v, _)| *v),
          old.as_ref().map(|(_, v)| v),
          update.version,
          update.value
        ],
      )?;
    }
    let shared_account = updates
      .iter()
      .find(|update| {
        self.job_protocol == crate::config::JobProtocol::Shared
          && update.scope.kind == CounterKind::LogHead
      })
      .map(|update| update.scope.subject);
    if let Some(account) = shared_account {
      intent.execute(
        "INSERT INTO shared_log_intents VALUES (?1, ?2)",
        params![operation, account],
      )?;
    }
    if let Some(repair) = repair {
      repair.record(&intent, operation)?;
    }
    for fact in facts {
      fact.record(&intent, Some(operation))?;
    }
    intent.commit()?;
    #[cfg(test)]
    self.at("intent_committed");

    let tx = self.main.transaction()?;
    let written = (|| {
      let result = write(&tx, &self.local)?;
      if let Some(account) = shared_account {
        tx.execute(
          "INSERT OR IGNORE INTO shared_job_accounts VALUES (?1)",
          [account],
        )?;
      }
      for (id, mark) in marks {
        tx.execute(
          "INSERT INTO tombstones VALUES (?1, ?2, ?3, ?4, ?5)",
          params![id, mark.account, mark.device, pair_bytes(mark), mark.at],
        )?;
        tx.execute(
          "INSERT INTO batched_tombstones VALUES (?1, ?2)",
          params![operation, id],
        )?;
      }
      for update in updates {
        // Closure scopes don't represent values in the main database.
        if (update.scope.kind as i64) <= CounterKind::Invite as i64 {
          tx.execute(
            UPSERT_COUNTER,
            params![
              update.scope.subject,
              update.scope.kind as i64,
              update.version,
              update.value,
            ],
          )?;
        }
      }
      let seq = record_commit(&tx, &operation)?;
      Ok((result, seq))
    })();
    let (result, seq) = match written {
      Ok(value) => value,
      Err(error) => {
        // Only a confirmed rollback is evidence that nothing committed.
        tx.rollback()?;
        let local = self.local.transaction()?;
        super::audit::abort(&local, operation)?;
        local.execute(
          "DELETE FROM shared_log_intents WHERE operation = ?1",
          [operation],
        )?;
        retire_unapplied_intent(&local, operation)?;
        local.commit()?;
        return Err(error);
      }
    };
    #[cfg(test)]
    (self.checkpoint)("before_main_commit");
    tx.commit()?;
    #[cfg(test)]
    self.at("main_committed");
    self.advance_intent(&operation, seq)?;
    Ok(result)
  }

  pub(super) fn advance_intent(&mut self, operation: &Id, seq: i64) -> Result<()> {
    let local = self.local.transaction()?;
    let mut marks = self.main.prepare(
      "SELECT t.op_uuid, t.account_id, t.device_key, t.pair_id, t.revoked_at
       FROM batched_tombstones b JOIN tombstones t ON t.op_uuid = b.tombstone_id
       WHERE b.intent_id = ?1",
    )?;
    let mut rows = marks.query([operation])?;
    while let Some(row) = rows.next()? {
      local.execute(
        "INSERT INTO tombstones VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (account_id, device_key, pair_id) DO NOTHING",
        params![
          row.get::<_, Id>(0)?,
          row.get::<_, Id>(1)?,
          row.get::<_, Id>(2)?,
          row.get_ref(3)?.as_blob()?,
          row.get::<_, u64>(4)?
        ],
      )?;
    }
    local.execute(
      "INSERT INTO counters
       SELECT subject, kind, new_version, new_value FROM intent_targets
       WHERE op_uuid = ?1 AND kind <= ?2
       ON CONFLICT (subject, kind) DO UPDATE SET version = excluded.version, value = excluded.value
       WHERE excluded.version > counters.version",
      params![operation, CounterKind::Invite as i64],
    )?;
    local.execute(ADVANCE, [seq])?;
    super::audit::confirm(&local, *operation)?;
    let shared_account = local
      .query_row(
        "SELECT account_id FROM shared_log_intents WHERE operation = ?1",
        [operation],
        |row| row.get::<_, Id>(0),
      )
      .optional()?;
    if let Some(account) = shared_account {
      let applied = self.main.query_row(
        "SELECT EXISTS(SELECT 1 FROM shared_job_accounts WHERE account_id = ?1)",
        [account],
        |row| row.get::<_, bool>(0),
      )?;
      ensure!(applied, "shared log intent lost its mode marker");
      local.execute(
        "INSERT OR IGNORE INTO shared_job_accounts VALUES (?1)",
        [account],
      )?;
      local.execute(
        "DELETE FROM shared_log_intents WHERE operation = ?1",
        [operation],
      )?;
    }
    let repaired_account: Option<Id> = local
      .query_row(
        "DELETE FROM log_repair_publish_intents WHERE operation = ?1 RETURNING account_id",
        [operation],
        |row| row.get(0),
      )
      .optional()?;
    if let Some(account) = repaired_account {
      local.execute(
        "UPDATE log_repair_rounds SET ended = 1 WHERE account_id = ?1 AND ended = 0",
        [account],
      )?;
      local.execute(
        "DELETE FROM log_repair_kit_deadlines WHERE account_id = ?1",
        [account],
      )?;
    }
    local.execute("DELETE FROM intent WHERE op_uuid = ?1", params![operation])?;
    local.execute(
      "DELETE FROM intent_restore_marks WHERE operation = ?1",
      [operation],
    )?;
    local.commit()?;
    Ok(())
  }

  /// Intents that cover only the permission log of an account without a pending log repair, if no
  /// restore can have undone their write.
  pub(super) fn pending_log_intents(&self) -> Result<Vec<LogIntent>> {
    let mut stmt = self.local.prepare(
      "SELECT i.op_uuid, i.base_seq, t.subject, t.old_version, t.old_value
       FROM intent i JOIN intent_targets t USING (op_uuid)
       WHERE t.kind = ?1
         AND NOT EXISTS (SELECT 1 FROM intent_targets o WHERE o.op_uuid = i.op_uuid AND o.kind <> ?1)
         AND NOT EXISTS (SELECT 1 FROM log_repair_publish_intents p
                         WHERE p.operation = i.op_uuid OR p.account_id = t.subject)",
    )?;
    let intents = stmt
      .query_map([CounterKind::LogHead as i64], |row| {
        Ok(LogIntent {
          operation: row.get(0)?,
          base: row.get(1)?,
          account: row.get(2)?,
          old: row
            .get::<_, Option<i64>>(3)?
            .map(|version| Ok::<_, rusqlite::Error>((version, row.get(4)?)))
            .transpose()?,
        })
      })?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut pending = Vec::new();
    for intent in intents {
      if super::storage::unrestored(&self.local, intent.operation)? {
        pending.push(intent);
      }
    }
    Ok(pending)
  }

  /// Opens the permission logs that an interrupted append or publication closed.
  ///
  /// The reply to a device, reads of the log and its pushes all wait until `advance_intent` has
  /// removed the intent. So nobody has been told that a write with an intent succeeded. If the main
  /// database has the operation, the write is completed. If it has not, the intent is retired, but
  /// only if the log is where the write found it.
  /// The caller has made a commit on the main database.
  pub(super) fn settle_log_intents(&mut self) -> Result<usize> {
    let mut settled = 0;
    for intent in self.pending_log_intents()? {
      let applied: Option<i64> = self
        .main
        .query_row(
          "SELECT seq FROM applied_ops WHERE op_uuid = ?1",
          [intent.operation],
          |row| row.get(0),
        )
        .optional()?;
      if let Some(seq) = applied {
        ensure!(
          intent.base.checked_add(1) == Some(seq),
          "invalid applied operation sequence"
        );
        self.advance_intent(&intent.operation, seq)?;
      } else if sequence(&self.main)? >= intent.base
        && point(
          &self.main,
          Scope {
            subject: intent.account,
            kind: CounterKind::LogHead,
          },
        )? == intent.old
      {
        let local = self.local.transaction()?;
        Self::abort_log_intent(&local, intent.operation)?;
        local.commit()?;
      } else {
        continue;
      }
      settled += 1;
    }
    Ok(settled)
  }

  /// Keeps intents closed for good if the main database is behind the point where they were written.
  /// It was replaced by hand, and later writes would hide that.
  pub(super) fn hold_intents_ahead_of_main(&self) -> Result<()> {
    self.local.execute(
      "INSERT OR REPLACE INTO intent_restore_marks SELECT op_uuid, X'' FROM intent WHERE base_seq > ?1",
      [sequence(&self.main)?],
    )?;
    Ok(())
  }

  pub(super) fn warn_unfinished_intents(&self) -> Result<()> {
    let count: u64 = self
      .local
      .query_row("SELECT count(*) FROM intent", [], |row| row.get(0))?;
    if count > 0 {
      tracing::warn!(count, "unfinished writes keep their accounts closed");
    }
    Ok(())
  }

  pub(super) fn retry_repair_intent(&mut self, operation: &Id) -> Result<()> {
    // An unapplied repair intent can be retried on the live database. The
    // durable request and immutable candidate stay bound to the account.
    ensure!(
      !self.safe_mode,
      "repair publication unavailable during restore"
    );
    let base: Option<i64> = self
      .local
      .query_row(
        "SELECT base_seq FROM intent WHERE op_uuid = ?1",
        [operation],
        |row| row.get(0),
      )
      .optional()?;
    if let Some(base) = base {
      if sequence(&self.main)? < base
        || self.main.query_row(
          "SELECT EXISTS (SELECT 1 FROM applied_ops WHERE op_uuid = ?1)",
          [operation],
          |row| row.get::<_, bool>(0),
        )?
      {
        return Err(super::Rejection(rime_api::ErrorCode::Conflict, None).into());
      }
      let tx = self.local.transaction()?;
      Self::abort_log_intent(&tx, *operation)?;
      tx.commit()?;
    }
    Ok(())
  }

  pub(super) fn abort_log_intent(local: &Connection, operation: Id) -> Result<()> {
    super::audit::abort(local, operation)?;
    local.execute(
      "DELETE FROM shared_log_intents WHERE operation = ?1",
      [operation],
    )?;
    retire_unapplied_intent(local, operation)
  }

  pub(super) fn reconcile_intents(&mut self, now: u64) -> Result<Vec<Id>> {
    let reconciled_holds = self.reconcile_repair_publications(now)?;
    let intents = {
      // The account's LogHead is also a recovery link if the publication
      // row's operation ID is damaged. Keep both records for inspection.
      let mut stmt = self.local.prepare(
        "SELECT i.op_uuid, i.base_seq FROM intent i WHERE NOT EXISTS (
           SELECT 1 FROM log_repair_publish_intents p WHERE p.operation = i.op_uuid
           UNION ALL
           SELECT 1 FROM intent_targets t JOIN log_repair_publish_intents p
             ON p.account_id = t.subject WHERE t.op_uuid = i.op_uuid AND t.kind = ?1
         )",
      )?;
      stmt
        .query_map([CounterKind::LogHead as i64], |r| {
          Ok((r.get::<_, Id>(0)?, r.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (uuid, base) in intents {
      let applied: Option<i64> = self
        .main
        .query_row(
          "SELECT seq FROM applied_ops WHERE op_uuid = ?1",
          params![uuid],
          |r| r.get(0),
        )
        .optional()?;
      if let Some(seq) = applied {
        ensure!(
          base.checked_add(1) == Some(seq),
          "invalid applied operation sequence"
        );
        self.advance_intent(&uuid, seq)?;
      }
    }
    Ok(reconciled_holds)
  }

  pub(super) fn reconcile(&mut self, now: u64) -> Result<()> {
    super::audit::prune_gaps(&self.local, now)?;
    let mut missing_tombstones = Vec::new();
    for (id, mark) in self.pending_tombstones()? {
      let repair: bool = self.local.query_row(
        "SELECT EXISTS (SELECT 1 FROM log_repair_tombstone_ops WHERE op_uuid = ?1)",
        [id],
        |row| row.get(0),
      )?;
      if !repair {
        missing_tombstones.push((id, mark));
      }
    }
    let snapshot = self
      .main
      .query_row(
        "SELECT store_id, snapshot_id, commit_seq FROM snapshot",
        [],
        |r| Ok((r.get::<_, Id>(0)?, r.get::<_, Id>(1)?, r.get::<_, i64>(2)?)),
      )
      .optional()?;
    if let Some((store, _, _)) = snapshot {
      ensure!(store == self.id, "snapshot store identity mismatch");
    }
    let main_seq = sequence(&self.main)?;
    let local_seq = ratchet_seq(&self.local)?;
    let completed: (Option<Id>, Option<Id>) = self.main.query_row(
      "SELECT restored_run, restored_evidence FROM store_state WHERE singleton = 1",
      [],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let receipt: Option<(Id, Id, i64)> = self
      .local
      .query_row(
        "SELECT run_id, evidence, commit_seq FROM restore_receipt WHERE singleton = 1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
      )
      .optional()?;
    let confirmed = receipt.map_or(completed == (None, None), |(run, evidence, seq)| {
      completed == (Some(run), Some(evidence)) && main_seq >= seq
    });
    let divergence = counter_divergence(&self.main, &self.local, !confirmed)?;
    let progress: bool =
      self
        .main
        .query_row("SELECT EXISTS (SELECT 1 FROM restore_progress)", [], |r| {
          r.get(0)
        })?;
    if progress
      || snapshot.is_some()
      || main_seq < local_seq
      || divergence.is_some()
      || !confirmed
      || !missing_tombstones.is_empty()
    {
      self.safe_mode = true;
      if !progress {
        let evidence: Id = snapshot.map_or_else(
          || {
            let mut hash = Sha256::new();
            hash.update(self.id);
            hash.update(main_seq.to_be_bytes());
            hash.update(local_seq.to_be_bytes());
            hash.update([u8::from(!confirmed)]);
            hash.update([u8::from(divergence.is_some())]);
            if let Some(divergence) = divergence {
              hash.update(divergence);
            }
            for (id, _) in &missing_tombstones {
              hash.update(id);
            }
            hash.finalize().into()
          },
          |(_, id, _)| id,
        );
        self.begin_restore(evidence)?;
      }
      self.local.execute("DELETE FROM secret_nonces", [])?;
    } else {
      self.prune_nonces()?;
    }
    self.repair_holds_reconciled_on_startup = self.reconcile_intents(now)?;
    self.mark_unresolved_audit(now)?;
    if self.safe_mode {
      if self.retry_tombstones().is_err() {
        tracing::warn!("pending revocation could not be applied during restore");
      }
    } else {
      self.retry_tombstones()?;
    }
    if !self.safe_mode {
      self.advance_ratchet()?;
    }
    Ok(())
  }

  fn begin_restore(&mut self, evidence: Id) -> Result<()> {
    let run: Id = random()?;
    let main = self.main.transaction()?;
    main.execute(
      "INSERT INTO restore_progress VALUES (1, ?1, ?2, 0)",
      params![run, evidence],
    )?;
    main.execute(
      "UPDATE store_state SET nonce_epoch = ?1 WHERE singleton = 1",
      [run],
    )?;
    super::jobs::invalidate_leases(&main)?;
    main.execute("DELETE FROM nonce_refs", [])?;
    main.commit()?;
    Ok(())
  }

  /// Confirms that the main database has reached its present sequence. Intents stay as they are.
  pub(super) fn confirm_main_commits(&self) -> Result<()> {
    self.local.execute(ADVANCE, [sequence(&self.main)?])?;
    Ok(())
  }

  fn advance_ratchet(&mut self) -> Result<()> {
    let local = self.local.transaction()?;
    advance_ratchet(&self.main, &local)?;
    local.commit()?;
    Ok(())
  }

  pub(super) fn membership_tombstone_pending(&self, account: Id, now: u64) -> Result<bool> {
    if self.main.query_row(
      "SELECT EXISTS(SELECT 1 FROM devices WHERE account_id = ?1
       AND state = 'revocation_pending' AND revocation_at <= ?2)",
      params![account, now],
      |row| row.get::<_, bool>(0),
    )? {
      return Ok(true);
    }
    let mut statement = self
      .local
      .prepare("SELECT op_uuid FROM tombstones WHERE account_id = ?1 AND pair_id = X''")?;
    let mut marks = statement.query([account])?;
    while let Some(mark) = marks.next()? {
      let operation: Id = mark.get(0)?;
      let applied = self.main.query_row(
        "SELECT EXISTS (SELECT 1 FROM tombstones WHERE op_uuid = ?1)",
        [operation],
        |row| row.get::<_, bool>(0),
      )?;
      if !applied {
        return Ok(true);
      }
    }
    Ok(false)
  }

  fn pending_tombstones(&self) -> Result<Vec<(Id, Tombstone)>> {
    let mut stmt = self.local.prepare(
      "SELECT op_uuid, account_id, device_key, pair_id, revoked_at FROM tombstones ORDER BY op_uuid",
    )?;
    let mut rows = stmt.query([])?;
    let mut pending = Vec::new();
    while let Some(row) = rows.next()? {
      let operation: Id = row.get(0)?;
      let present = self.main.query_row(
        "SELECT EXISTS (SELECT 1 FROM tombstones WHERE op_uuid = ?1)",
        params![operation],
        |r| r.get::<_, bool>(0),
      )?;
      if !present {
        let pair: Vec<u8> = row.get(3)?;
        pending.push((
          operation,
          Tombstone {
            account: row.get(1)?,
            device: row.get(2)?,
            at: row.get(4)?,
            pair: if pair.is_empty() {
              None
            } else {
              Some(pair.as_slice().try_into()?)
            },
          },
        ));
      }
    }
    Ok(pending)
  }

  pub(super) fn retry_tombstones(&mut self) -> Result<()> {
    let result = self.apply_tombstones();
    self.needs_tombstone_retry = result.is_err();
    result
  }

  fn apply_tombstones(&mut self) -> Result<()> {
    for (operation, mark) in self.pending_tombstones()? {
      self.apply_enrollment_tombstone(&operation, mark)?;
    }
    if !self.safe_mode {
      self.advance_ratchet()?;
    }
    Ok(())
  }

  pub(super) fn revoke(&mut self, mark: Tombstone) -> Result<()> {
    self.revoke_by(mark, None)
  }

  pub(super) fn revoke_by(&mut self, mark: Tombstone, actor: Option<Id>) -> Result<()> {
    ensure!(!self.safe_mode, "revocation unavailable during restore");
    let tx = self.local.transaction()?;
    insert_tombstone(&tx, mark, actor)?;
    tx.commit()?;
    #[cfg(test)]
    self.at("tombstone_committed");
    self.retry_tombstones()
  }

  pub(super) fn revoke_due_kit(&mut self, mark: Tombstone) -> Result<()> {
    ensure!(!self.safe_mode, "revocation unavailable during restore");
    let repair = self.repair_blocked(mark.account)?;
    let tx = self.local.transaction()?;
    if let Some(id) = insert_tombstone(&tx, mark, None)?
      && repair
    {
      mark_repair_tombstone(&tx, id)?;
      tx.execute(
        "INSERT INTO log_repair_kit_deadlines VALUES (?1, ?2, ?3)
         ON CONFLICT (account_id, device_key) DO NOTHING",
        params![mark.account, mark.device, mark.at],
      )?;
    }
    tx.commit()?;
    self.retry_tombstones()
  }

  pub(super) fn revoke_repair_targets(
    &mut self,
    marks: &[Tombstone],
    actor: Id,
    confirm: impl FnOnce(&Connection) -> Result<()>,
  ) -> Result<()> {
    ensure!(!self.safe_mode, "revocation unavailable during restore");
    let tx = self.local.transaction()?;
    for mark in marks {
      if let Some(id) = insert_tombstone(&tx, *mark, Some(actor))? {
        mark_repair_tombstone(&tx, id)?;
      }
    }
    confirm(&tx)?;
    tx.commit()?;
    self.retry_tombstones()
  }

  pub(crate) fn device_revoked(&self, device: &Id) -> Result<bool> {
    Self::device_revoked_in(&self.local, device)
  }

  pub(super) fn device_revoked_in(local: &Connection, device: &Id) -> Result<bool> {
    Ok(local.query_row(
      "SELECT EXISTS (SELECT 1 FROM tombstones WHERE device_key = ?1 AND pair_id = X'')",
      params![device],
      |r| r.get(0),
    )?)
  }

  pub(crate) fn pair_revoked(&self, account: &Id, device: &Id, pair: &Id) -> Result<bool> {
    Self::pair_revoked_in(&self.local, account, device, pair)
  }

  pub(super) fn pair_revoked_in(
    local: &Connection,
    account: &Id,
    device: &Id,
    pair: &Id,
  ) -> Result<bool> {
    Ok(local.query_row(
      "SELECT EXISTS (SELECT 1 FROM tombstones
        WHERE (account_id = ?1 AND device_key = ?2 AND pair_id = X'') OR pair_id = ?3)",
      params![account, device, pair],
      |r| r.get(0),
    )?)
  }

  pub(super) fn backup(&self, path: &Path, now: u64) -> Result<()> {
    ensure!(!self.safe_mode, "finish restore before creating a backup");
    ensure!(
      !self.keys.rotation_pending(),
      "finish pending key rotation before creating a backup"
    );
    let parent = path
      .parent()
      .filter(|p| !p.as_os_str().is_empty())
      .unwrap_or_else(|| Path::new("."));
    let snapshot: Id = random()?;
    let name = rime_api::Hex32::from_bytes(&snapshot);
    let temporary = parent.join(format!(".rime-backup-{}", name.as_str()));
    OpenOptions::new()
      .write(true)
      .create_new(true)
      .mode(0o600)
      .open(&temporary)?;
    let result = (|| {
      let mut copy = Connection::open(&temporary)?;
      {
        let backup = Backup::new(&self.main, &mut copy)?;
        backup.run_to_completion(128, Duration::from_millis(5), None)?;
      }
      copy.pragma_update(None, "journal_mode", "DELETE")?;
      copy.pragma_update(None, "synchronous", "FULL")?;
      copy.execute(
        "INSERT INTO snapshot VALUES (1, ?1, ?2, ?3, ?4)",
        params![self.id, snapshot, sequence(&copy)?, now],
      )?;
      drop(copy);
      File::open(&temporary)?.sync_all()?;
      std::fs::hard_link(&temporary, path).context("publish backup to a new path")?;
      File::open(parent)?.sync_all()?;
      Ok(())
    })();
    let removed = std::fs::remove_file(temporary);
    result.and_then(|()| Ok(removed?))
  }

  pub(super) fn confirm_restore(&mut self, now: u64) -> Result<bool> {
    if !self.safe_mode {
      return Ok(false);
    }
    super::audit::prune_gaps(&self.local, now)?;
    self.retry_tombstones()?;
    self.reconcile_intents(now)?;
    self.rewrap_envelopes()?;
    let (run, evidence, repaired): (Id, Id, bool) = self.main.query_row(
      "SELECT run_id, evidence, repaired FROM restore_progress",
      [],
      |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if !repaired {
      self.repair_main(&run)?;
    }
    #[cfg(test)]
    self.at("restore_main_repaired");
    let seq = sequence(&self.main)?;
    let local = self.local.transaction()?;
    // A matching counter is insufficient if the snapshot lost entries or indexes.
    super::sync::isolate_unverified_logs(&self.main, &local)?;
    advance_ratchet(&self.main, &local)?;
    local.execute(
      "INSERT INTO restore_receipt VALUES (1, ?1, ?2, ?3)
       ON CONFLICT (singleton) DO UPDATE SET
       run_id = excluded.run_id, evidence = excluded.evidence, commit_seq = excluded.commit_seq",
      params![run, evidence, seq],
    )?;
    local.commit()?;
    #[cfg(test)]
    self.at("restore_local_confirmed");
    let main = self.main.transaction()?;
    main.execute(
      "UPDATE store_state SET restored_run = ?1, restored_evidence = ?2 WHERE singleton = 1",
      params![run, evidence],
    )?;
    main.execute("DELETE FROM snapshot", [])?;
    main.execute("DELETE FROM restore_progress", [])?;
    main.commit()?;
    self.safe_mode = false;
    self.reconcile_repair_publications(now)?;
    Ok(true)
  }

  fn repair_main(&mut self, run: &Id) -> Result<()> {
    let tx = self.main.transaction()?;
    let local = self.local.transaction()?;
    let ratchet_seq = ratchet_seq(&local)?;
    {
      let mut stmt = local
        .prepare("SELECT subject, kind, version, value FROM counters ORDER BY subject, kind")?;
      let mut rows = stmt.query([])?;
      while let Some(row) = rows.next()? {
        repair_counter(&tx, &local, row)?;
      }
    }
    tx.execute(
      "INSERT INTO counters (subject, kind, version)
       SELECT id, kind, 1 FROM accounts CROSS JOIN (SELECT 1 AS kind UNION ALL SELECT 2 UNION ALL SELECT 3)
       WHERE true
       ON CONFLICT (subject, kind) DO UPDATE SET version = excluded.version
       WHERE counters.version < excluded.version",
      [],
    )?;
    // Persist functional isolation before the repaired main can be exposed.
    local.commit()?;
    tx.execute(
      "UPDATE store_state SET commit_seq = max(commit_seq, ?1) WHERE singleton = 1",
      [ratchet_seq],
    )?;
    record_commit(&tx, run)?;
    tx.execute(
      "UPDATE restore_progress SET repaired = 1 WHERE singleton = 1",
      [],
    )?;
    tx.commit()?;
    Ok(())
  }
}

fn pair_bytes(mark: &Tombstone) -> &[u8] {
  mark.pair.as_ref().map_or(&[], |id| id.as_slice())
}

fn retire_unapplied_intent(local: &Connection, operation: Id) -> Result<()> {
  local.execute(
    "UPDATE log_repair_publish_intents SET rolled_back_operation = ?1 WHERE operation = ?1",
    [operation],
  )?;
  local.execute("DELETE FROM intent WHERE op_uuid = ?1", [operation])?;
  local.execute(
    "DELETE FROM intent_restore_marks WHERE operation = ?1",
    [operation],
  )?;
  Ok(())
}

fn advance_ratchet(main: &Connection, local: &Connection) -> Result<()> {
  let mut stmt =
    main.prepare("SELECT subject, kind, version, value FROM counters ORDER BY subject, kind")?;
  let mut rows = stmt.query([])?;
  while let Some(row) = rows.next()? {
    let subject: Id = row.get(0)?;
    let kind: i64 = row.get(1)?;
    if kind == CounterKind::LogHead as i64
      && local.query_row(
        "SELECT EXISTS (
           SELECT 1 FROM isolation WHERE account_id = ?1 AND kind = ?2
           UNION ALL SELECT 1 FROM log_repair_publish_intents WHERE account_id = ?1
           UNION ALL SELECT 1 FROM log_repair_holds WHERE account_id = ?1
         )",
        params![subject, kind],
        |r| r.get::<_, bool>(0),
      )?
    {
      continue;
    }
    local.execute(
      UPSERT_COUNTER,
      params![
        subject,
        kind,
        row.get::<_, i64>(2)?,
        row.get::<_, Vec<u8>>(3)?,
      ],
    )?;
  }
  local.execute(ADVANCE, [sequence(main)?])?;
  Ok(())
}

fn repair_counter(main: &Connection, local: &Connection, row: &rusqlite::Row<'_>) -> Result<()> {
  let subject: Id = row.get(0)?;
  let kind: i64 = row.get(1)?;
  let version: i64 = row.get(2)?;
  match kind {
    1..=3 => {
      let next = version.checked_add(1).context("counter exhausted")?;
      main.execute(UPSERT_COUNTER, params![subject, kind, next, &[] as &[u8]])?;
    }
    4 | 5 => {
      let current: Option<Point> = main
        .query_row(
          "SELECT version, value FROM counters WHERE subject = ?1 AND kind = ?2",
          params![subject, kind],
          |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
      if behind(current.as_ref(), version, &row.get::<_, Vec<u8>>(3)?) {
        local.execute(
          "INSERT OR IGNORE INTO isolation VALUES (?1, ?2)",
          params![subject, kind],
        )?;
      }
    }
    6 => {
      main.execute(
        "INSERT INTO invites VALUES (?1, 0, 1) ON CONFLICT (code_hash) DO UPDATE SET consumed = 1",
        params![subject],
      )?;
      main.execute(
        UPSERT_COUNTER,
        params![subject, kind, version, row.get::<_, Vec<u8>>(3)?],
      )?;
    }
    _ => anyhow::bail!("unknown ratchet counter family"),
  }
  Ok(())
}
