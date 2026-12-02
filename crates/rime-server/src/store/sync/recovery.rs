use anyhow::{Context as _, Result, ensure};
use rime_api::{Hex32, SyncEntry, SyncKeyWrap};
use rime_core::{
  device::{TrustAnchor, Wire as _},
  sync::{RepairCheckpoint, RepairRound},
};
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{
  CounterKind, Database, Id, checkpoint_wraps, ciphertext_hash, first_anchor, head, point,
  read_many, scope, sql_seq,
};

impl crate::store::Store {
  /// Releases log isolation after the operator restores a snapshot with the
  /// complete, ratchet-confirmed history. Run after confirming the restore.
  ///
  /// # Errors
  /// The log is incomplete, inconsistent, or affected by an unresolved write.
  pub async fn recover_sync_log(&self, account: Id) -> Result<bool> {
    self.run(move |db| db.recover_sync_log(account)).await
  }
}

impl Database {
  fn recover_sync_log(&mut self, account: Id) -> Result<bool> {
    ensure!(!self.safe_mode, "confirm the store restore first");
    let log = scope(account, CounterKind::LogHead);
    if !is_log_isolated(&self.local, account)? {
      return Ok(false);
    }
    let unresolved: bool = self.local.query_row(
      "SELECT EXISTS (SELECT 1 FROM intent_targets WHERE subject = ?1 AND kind IN (?2, ?3))",
      params![account, log.kind as i64, CounterKind::Account as i64],
      |r| r.get(0),
    )?;
    ensure!(!unresolved, "an unverified write still affects this log");
    let expected = point(&self.local, log)?.context("missing log ratchet")?;
    ensure!(
      point(&self.main, log)?.as_ref() == Some(&expected),
      "snapshot does not contain the ratchet-confirmed log head"
    );
    verify_history(&self.main, account)?;
    self.local.execute(
      "DELETE FROM isolation WHERE account_id = ?1 AND kind = ?2",
      params![account, log.kind as i64],
    )?;
    Ok(true)
  }
}

fn is_log_isolated(local: &Connection, account: Id) -> Result<bool> {
  Ok(local.query_row(
    "SELECT EXISTS (SELECT 1 FROM isolation WHERE account_id = ?1 AND kind = ?2)",
    params![account, CounterKind::LogHead as i64],
    |r| r.get(0),
  )?)
}

pub(in crate::store) fn isolate_unverified_logs(
  main: &Connection,
  local: &Connection,
) -> Result<()> {
  let kind = CounterKind::LogHead as i64;
  let mut stmt = main.prepare("SELECT subject FROM counters WHERE kind = ?1 ORDER BY subject")?;
  for account in stmt.query_map([kind], |r| r.get::<_, Id>(0))? {
    let account = account?;
    if !is_log_isolated(local, account)? && verify_history(main, account).is_err() {
      local.execute(
        "INSERT INTO isolation VALUES (?1, ?2)",
        params![account, kind],
      )?;
      tracing::warn!("restored permission log failed history verification");
    }
  }
  Ok(())
}

pub(super) fn verify_history(db: &Connection, account: Id) -> Result<()> {
  let mut anchor = first_anchor(db, account)?;
  let mut entries =
    db.prepare("SELECT seq, entry FROM sync_entries WHERE account_id = ?1 ORDER BY seq")?;
  let mut rows = entries.query([account])?;
  let mut tags = 0i64;
  let mut epochs = 0u64;
  let mut members = Vec::new();
  while let Some(row) = rows.next()? {
    let seq: u64 = row.get(0)?;
    let entry = serde_json::from_slice(row.get_ref(1)?.as_blob()?)?;
    match entry {
      SyncEntry::Record { record } => {
        ensure!(
          record.header.seq == seq
            && ciphertext_hash(&record.ciphertext)? == record.header.ciphertext_hash.to_bytes(),
          "invalid restored record"
        );
        check_tags(db, account, seq, &record.header.unique_tags)?;
        tags += i64::try_from(record.header.unique_tags.len())?;
        anchor = anchor.extend(&[record.header], Some(&members))?;
      }
      SyncEntry::Checkpoint { header, checkpoint } => {
        ensure!(header.seq == seq, "misplaced checkpoint");
        let db_seq = sql_seq(seq)?;
        let parts: Vec<rime_api::EpochPart> = read_many(
          db,
          "SELECT body FROM sync_parts WHERE account_id = ?1 AND seq = ?2 ORDER BY part_index",
          params![account, db_seq],
        )?;
        let wraps = checkpoint_wraps(db, account, db_seq)?;
        check_piece_indexes(db, account, db_seq, &parts, &wraps)?;
        anchor = follow_published_checkpoint(
          db,
          account,
          &anchor,
          RepairCheckpoint {
            header: &header,
            info: &checkpoint,
            parts: &parts,
            wraps: &wraps,
          },
        )?;
        let stored: (u64, u64, Vec<u8>) = db.query_row(
          "SELECT epoch, member_version, anchor FROM sync_epochs WHERE account_id = ?1 AND seq = ?2",
          params![account, seq], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        ensure!(
          stored
            == (
              checkpoint.epoch,
              checkpoint.member_version,
              anchor.to_bytes()?.to_vec()
            ),
          "invalid restored epoch state"
        );
        members = wraps
          .iter()
          .map(|wrap| rime_core::PublicKey::from_bytes(wrap.recipient_key.to_bytes()))
          .collect::<rime_core::Result<_>>()?;
        for part in parts {
          check_tags(db, account, seq, &part.unique_tags)?;
          tags += i64::try_from(part.unique_tags.len())?;
        }
        epochs += 1;
      }
    }
  }
  ensure!(
    *anchor.head() == head(db, account)?,
    "restored log has gaps or a different head"
  );
  let indexed_tags: i64 = db.query_row(
    "SELECT count(*) FROM sync_tags WHERE account_id = ?1",
    [account],
    |r| r.get(0),
  )?;
  let indexed_epochs: u64 = db.query_row(
    "SELECT count(*) FROM sync_epochs WHERE account_id = ?1",
    [account],
    |r| r.get(0),
  )?;
  ensure!(
    indexed_tags == tags && indexed_epochs == epochs,
    "invalid restored log indexes"
  );
  Ok(())
}

fn follow_published_checkpoint(
  db: &Connection,
  account: Id,
  anchor: &TrustAnchor,
  cp: RepairCheckpoint<'_>,
) -> Result<TrustAnchor> {
  let evidence: Option<Vec<u8>> = db
    .query_row(
      "SELECT evidence FROM log_repair_publications WHERE account_id = ?1 AND seq = ?2",
      params![account, cp.header.seq],
      |row| row.get(0),
    )
    .optional()?;
  let Some(evidence) = evidence else {
    return Ok(anchor.follow(cp.header, cp.info, cp.parts, cp.wraps)?);
  };
  let (round, registrations): (rime_api::LogRepairRound, Vec<rime_api::RepairEnrollment>) =
    serde_json::from_slice(&evidence)?;
  ensure!(
    round.account_id.to_bytes() == account && round.range.head == cp.info.base,
    "repair evidence does not match checkpoint"
  );
  let (verified, stored) = super::repair::repair_evidence(db, &round)?;
  ensure!(
    stored == registrations,
    "repair registration evidence changed"
  );
  Ok(verified.follow(
    cp,
    &RepairRound {
      store: round.store,
      repair_id: round.repair_id,
      generation: round.generation,
    },
  )?)
}

fn check_tags(db: &Connection, account: Id, seq: u64, tags: &[Hex32]) -> Result<()> {
  if !tags.is_empty() {
    let indexed: usize = db.query_row(
      "SELECT count(*) FROM sync_tags JOIN json_each(?3) ON tag = json_each.value
       WHERE account_id = ?1 AND seq = ?2",
      params![account, seq, serde_json::to_string(tags)?],
      |r| r.get(0),
    )?;
    ensure!(
      indexed == tags.len() && !super::has_duplicate(tags),
      "missing restored log tags"
    );
  }
  Ok(())
}

fn check_piece_indexes(
  db: &Connection,
  account: Id,
  seq: i64,
  parts: &[rime_api::EpochPart],
  wraps: &[SyncKeyWrap],
) -> Result<()> {
  let mut stmt = db.prepare(
    "SELECT part_index FROM sync_parts WHERE account_id = ?1 AND seq = ?2 ORDER BY part_index",
  )?;
  let indexes = stmt.query_map(params![account, seq], |r| r.get::<_, u32>(0))?;
  for (index, part) in indexes.zip(parts) {
    ensure!(index? == part.index, "invalid restored part index");
  }
  let mut stmt = db.prepare(
    "SELECT recipient FROM sync_wraps WHERE account_id = ?1 AND seq = ?2 ORDER BY recipient",
  )?;
  let recipients = stmt.query_map(params![account, seq], |r| r.get::<_, Id>(0))?;
  for (recipient, wrap) in recipients.zip(wraps) {
    ensure!(
      recipient? == wrap.recipient_key.to_bytes(),
      "invalid restored wrap recipient"
    );
  }
  Ok(())
}
