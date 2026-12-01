use anyhow::Result;
use rime_api::{
  EpochPart, EpochStaged, EpochWraps, ErrorCode, MAX_EPOCH_PART_BYTES, MAX_EPOCH_PART_TAGS,
  MAX_EPOCH_PARTS, MAX_EPOCH_WRAPS, MAX_EPOCH_WRAPS_PER_REQUEST, MAX_WRAP_SEALED_BYTES, SyncHead,
  SyncKeyWrap, part_digest, wrap_digest,
};
use rime_core::sync::max_checkpoint_ciphertext;
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{
  CounterKind, Database, Id, Session, counter, epoch_state, head, read_many, require, scope,
};

const LIFETIME: u64 = 3600;
const CANDIDATES_PER_AUTHOR: u32 = 4;

pub(super) struct Candidate<'a> {
  session: &'a Session,
  id: Id,
  epoch: u64,
  version: u64,
  base: &'a SyncHead,
}

impl<'a> Candidate<'a> {
  pub(super) fn new(
    session: &'a Session,
    id: Id,
    epoch: u64,
    version: u64,
    base: &'a SyncHead,
  ) -> Self {
    Self {
      session,
      id,
      epoch,
      version,
      base,
    }
  }

  pub(super) fn check_next(&self, db: &Connection) -> Result<()> {
    let account = self.session.account;
    let epoch = epoch_state(db, account)?.map_or(0, |state| state.epoch);
    require(
      epoch.checked_add(1) == Some(self.epoch)
        && head(db, account)? == *self.base
        && u64::try_from(counter(db, scope(account, CounterKind::Membership))?)?
          .checked_add(u64::from(self.session.repair.is_some()))
          == Some(self.version),
      ErrorCode::Conflict,
    )
  }

  pub(super) fn exists(&self, db: &Connection) -> Result<bool> {
    let row: Option<(u64, u64, u64, Id, u64)> = db
      .query_row(
        "SELECT epoch, member_version, base_seq, base_hash, expires_at FROM sync_candidates
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3",
        self.key(),
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
      )
      .optional()?;
    let Some((epoch, version, seq, hash, expiry)) = row else {
      return Ok(false);
    };
    if expiry <= self.session.now {
      return Ok(false);
    }
    require(
      (epoch, version, seq, hash)
        == (
          self.epoch,
          self.version,
          self.base.seq,
          self.base.hash.to_bytes(),
        ),
      ErrorCode::Conflict,
    )?;
    Ok(true)
  }

  fn reserve(&self, db: &Connection) -> Result<()> {
    if !self.exists(db)? {
      let Session {
        account, key, now, ..
      } = *self.session;
      let count: u32 = db.query_row(
        "SELECT count(*) FROM sync_candidates WHERE account_id = ?1 AND author = ?2",
        params![account, key],
        |r| r.get(0),
      )?;
      require(count < CANDIDATES_PER_AUTHOR, ErrorCode::RateLimited)?;
      db.execute(
        "INSERT INTO sync_candidates VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
          account,
          key,
          self.id,
          self.epoch,
          self.version,
          self.base.seq,
          self.base.hash.to_bytes(),
          now.saturating_add(LIFETIME)
        ],
      )?;
    }
    Ok(())
  }

  fn key(&self) -> [&Id; 3] {
    [&self.session.account, &self.session.key, &self.id]
  }

  pub(super) fn pieces(&self, db: &Connection) -> Result<(Vec<EpochPart>, Vec<SyncKeyWrap>)> {
    let parts = read_many(
      db,
      "SELECT body FROM sync_staged_parts
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3 ORDER BY part_index",
      self.key(),
    )?;
    let wraps = read_many(
      db,
      "SELECT body FROM sync_staged_wraps
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3 ORDER BY recipient",
      self.key(),
    )?;
    Ok((parts, wraps))
  }

  pub(super) fn promote(&self, db: &Connection, seq: u64) -> Result<()> {
    let account = self.session.account;
    let key = self.session.key;
    db.execute(
      "INSERT INTO sync_parts
       SELECT account_id, ?4, part_index, body FROM sync_staged_parts
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3",
      params![account, key, self.id, seq],
    )?;
    db.execute(
      "INSERT INTO sync_wraps
       SELECT account_id, ?4, recipient, body FROM sync_staged_wraps
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3",
      params![account, key, self.id, seq],
    )?;
    Ok(())
  }

  fn put_part(&self, db: &Connection, part: &EpochPart) -> Result<()> {
    let Session { account, key, .. } = *self.session;
    let row: Option<Vec<u8>> = db
      .query_row(
        "SELECT body FROM sync_staged_parts
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3 AND part_index = ?4",
        params![account, key, self.id, part.index],
        |r| r.get(0),
      )
      .optional()?;
    if let Some(row) = row {
      let existing = serde_json::from_slice(&row)?;
      return require(
        part_digest(&existing) == part_digest(part),
        ErrorCode::Conflict,
      );
    }
    let (total, bytes): (Option<u32>, usize) = db.query_row(
      "SELECT min(total), coalesce(sum(data_bytes), 0) FROM sync_staged_parts
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3",
      self.key(),
      |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    require(
      total.is_none_or(|total| total == part.total),
      ErrorCode::Conflict,
    )?;
    let data_bytes = decoded_len(part.data.as_str());
    require(
      bytes + data_bytes <= max_checkpoint_ciphertext(),
      ErrorCode::BadRequest,
    )?;
    db.execute(
      "INSERT INTO sync_staged_parts VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      params![
        account,
        key,
        self.id,
        part.index,
        part.total,
        data_bytes,
        serde_json::to_vec(part)?
      ],
    )?;
    Ok(())
  }

  fn put_wrap(&self, db: &Connection, wrap: &SyncKeyWrap) -> Result<()> {
    let Session { account, key, .. } = *self.session;
    let recipient = wrap.recipient_key.to_bytes();
    let row: Option<Vec<u8>> = db
      .query_row(
        "SELECT body FROM sync_staged_wraps
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3 AND recipient = ?4",
        params![account, key, self.id, recipient],
        |r| r.get(0),
      )
      .optional()?;
    if let Some(row) = row {
      let existing = serde_json::from_slice(&row)?;
      return require(
        wrap_digest(&existing) == wrap_digest(wrap),
        ErrorCode::Conflict,
      );
    }
    db.execute(
      "INSERT INTO sync_staged_wraps VALUES (?1, ?2, ?3, ?4, ?5)",
      params![account, key, self.id, recipient, serde_json::to_vec(wrap)?],
    )?;
    Ok(())
  }

  fn staged(&self, db: &Connection) -> Result<EpochStaged> {
    let mut stmt = db.prepare(
      "SELECT part_index, total FROM sync_staged_parts
       WHERE account_id = ?1 AND author = ?2 AND candidate = ?3 ORDER BY part_index",
    )?;
    let mut rows = stmt.query(self.key())?;
    let (mut total, mut next, mut parts_received) = (0, 0, 0);
    let mut parts_missing = Vec::new();
    while let Some(row) = rows.next()? {
      let index: u32 = row.get(0)?;
      total = row.get(1)?;
      extend_missing(&mut parts_missing, next..index);
      next = index + 1;
      parts_received += 1;
    }
    extend_missing(&mut parts_missing, next..total);
    Ok(EpochStaged {
      candidate: rime_api::Hex32::from_bytes(&self.id),
      parts_received,
      parts_missing,
      wraps_received: db.query_row(
        "SELECT count(*) FROM sync_staged_wraps
         WHERE account_id = ?1 AND author = ?2 AND candidate = ?3",
        self.key(),
        |r| r.get(0),
      )?,
    })
  }
}

fn extend_missing(out: &mut Vec<u32>, range: std::ops::Range<u32>) {
  out.extend(range.take(256 - out.len()));
}

fn decoded_len(value: &str) -> usize {
  value.len() * 3 / 4
}

impl Database {
  pub(in crate::store) fn prune_sync_candidates(&self, now: u64) -> Result<()> {
    if !self.safe_mode {
      let mut stmt = self
        .main
        .prepare("SELECT DISTINCT account_id FROM sync_candidates WHERE expires_at <= ?1")?;
      for account in stmt.query_map([now], |row| row.get::<_, Id>(0))? {
        let account = account?;
        if !self.repair_publish_pending(account)? {
          self.main.execute(
            "DELETE FROM sync_candidates WHERE account_id = ?1 AND expires_at <= ?2",
            params![account, now],
          )?;
        }
      }
    }
    Ok(())
  }

  fn check_staging(&self, candidate: &Candidate<'_>) -> Result<()> {
    require(
      !self.scopes_closed(&[scope(candidate.session.account, CounterKind::Membership)])?,
      ErrorCode::Unavailable,
    )?;
    candidate.check_next(&self.main)?;
    self.prune_sync_candidates(candidate.session.now)?;
    self.main.execute(
      "DELETE FROM sync_candidates WHERE account_id = ?1 AND member_version <> ?2",
      params![candidate.session.account, candidate.version],
    )?;
    Ok(())
  }

  pub(super) fn stage_part(
    &mut self,
    session: &Session,
    epoch: u64,
    part: &EpochPart,
  ) -> Result<EpochStaged> {
    require(
      epoch == part.epoch
        && part.total <= MAX_EPOCH_PARTS
        && part.index < part.total
        && part.unique_tags.len() <= MAX_EPOCH_PART_TAGS
        && decoded_len(part.data.as_str()) <= MAX_EPOCH_PART_BYTES,
      ErrorCode::BadRequest,
    )?;
    let candidate = Candidate::new(
      session,
      part.candidate.to_bytes(),
      epoch,
      part.member_version,
      &part.base,
    );
    self.check_staging(&candidate)?;
    let tx = self.main.transaction()?;
    candidate.reserve(&tx)?;
    candidate.put_part(&tx, part)?;
    let staged = candidate.staged(&tx)?;
    tx.commit()?;
    Ok(staged)
  }

  pub(super) fn stage_wraps(
    &mut self,
    session: &Session,
    epoch: u64,
    body: &EpochWraps,
  ) -> Result<EpochStaged> {
    require(
      epoch == body.epoch
        && !body.wraps.is_empty()
        && body.wraps.len() <= MAX_EPOCH_WRAPS_PER_REQUEST
        && body.wraps.iter().all(|wrap| {
          wrap.epoch == epoch
            && wrap.sender_key.to_bytes() == session.key
            && decoded_len(wrap.sealed.as_str()) <= MAX_WRAP_SEALED_BYTES
        }),
      ErrorCode::BadRequest,
    )?;
    let candidate = Candidate::new(
      session,
      body.candidate.to_bytes(),
      epoch,
      body.member_version,
      &body.base,
    );
    self.check_staging(&candidate)?;
    let tx = self.main.transaction()?;
    candidate.reserve(&tx)?;
    for wrap in &body.wraps {
      candidate.put_wrap(&tx, wrap)?;
    }
    let staged = candidate.staged(&tx)?;
    require(
      staged.wraps_received <= MAX_EPOCH_WRAPS,
      ErrorCode::BadRequest,
    )?;
    tx.commit()?;
    Ok(staged)
  }
}
