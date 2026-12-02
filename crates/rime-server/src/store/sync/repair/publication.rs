use std::fmt::Write as _;

use anyhow::{Context as _, ensure};

use super::*;
use crate::store::{Store, SystemClock, sequence};

#[cfg(test)]
mod tests;

const MAX_RETRY_DELAY: u64 = 300;

#[derive(Serialize, Deserialize)]
pub(super) struct PendingPublication {
  pub(super) repair_id: Id,
  pub(super) author: Id,
  pub(super) body: PublishEpoch,
  pub(super) op_hash: Id,
  pub(super) checked_at: u64,
}

#[derive(Clone, Copy)]
pub(super) struct Resume<'a> {
  pub(super) payload: &'a [u8],
  pub(super) releasing: bool,
}

pub(in crate::store) struct RepairWrite<'a> {
  pub(super) account: Id,
  pub(super) repair_id: Id,
  pub(super) author: Id,
  pub(super) payload: &'a [u8],
  pub(super) releasing: bool,
}

impl RepairWrite<'_> {
  pub(in crate::store) fn hold_exception(&self, local: &Connection) -> Result<Option<Id>> {
    if !self.releasing {
      return Ok(None);
    }
    let authorized = local.query_row(
      "SELECT EXISTS (
         SELECT 1 FROM log_repair_holds h JOIN log_repair_publish_intents p USING (account_id)
         WHERE h.account_id = ?1 AND h.state = 'releasing' AND h.stage = 'U'
           AND p.payload = ?2 AND p.repair_id = ?3 AND p.author = ?4
       )",
      params![self.account, self.payload, self.repair_id, self.author],
      |row| row.get::<_, bool>(0),
    )?;
    ensure!(
      authorized,
      "the repair release no longer matches the pending publication"
    );
    Ok(Some(self.account))
  }

  pub(in crate::store) fn record(&self, local: &Connection, operation: Id) -> Result<()> {
    ensure!(
      local.execute(
        "INSERT INTO log_repair_publish_intents
           (account_id, operation, payload, restore_run, repair_id, author)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (account_id) DO UPDATE SET
           operation = excluded.operation, rolled_back_operation = NULL
         WHERE payload = excluded.payload AND restore_run = excluded.restore_run
           AND repair_id = excluded.repair_id AND author = excluded.author",
        params![
          self.account,
          operation,
          self.payload,
          restore_run(local)?,
          self.repair_id,
          self.author
        ],
      )? == 1,
      "repair publication intent belongs to another candidate or restore run"
    );
    Ok(())
  }
}

fn restore_run(local: &Connection) -> Result<Vec<u8>> {
  Ok(
    local
      .query_row(
        "SELECT run_id FROM restore_receipt WHERE singleton = 1",
        [],
        |row| row.get(0),
      )
      .optional()?
      .unwrap_or_default(),
  )
}

pub(super) fn publish_operation(pending: &PendingPublication) -> Operation {
  Operation {
    method: "POST".into(),
    target: "/v1/sync/epochs".into(),
    body_hash: pending.op_hash,
  }
}

pub(super) struct Publication {
  pub(super) account: Id,
  pub(super) operation: Vec<u8>,
  pub(super) payload: Vec<u8>,
  restore_run: Option<Vec<u8>>,
  rolled_back_operation: Option<Vec<u8>>,
  repair_id: Option<Vec<u8>>,
  author: Option<Vec<u8>>,
}

enum Stage {
  Uncommitted(Box<PendingPublication>),
  Committed(i64),
  Indeterminate,
}

impl Stage {
  fn as_str(&self) -> &'static str {
    match self {
      Self::Uncommitted(_) => "U",
      Self::Committed(_) => "C",
      Self::Indeterminate => "X",
    }
  }
}

impl Publication {
  fn load(local: &Connection, account: Id) -> Result<Option<Self>> {
    Ok(
      local
        .query_row(
          "SELECT operation, payload, restore_run, rolled_back_operation, repair_id, author
       FROM log_repair_publish_intents WHERE account_id = ?1",
          [account],
          |row| {
            Ok(Self {
              account,
              operation: row.get(0)?,
              payload: row.get(1)?,
              restore_run: row.get(2)?,
              rolled_back_operation: row.get(3)?,
              repair_id: row.get(4)?,
              author: row.get(5)?,
            })
          },
        )
        .optional()?,
    )
  }

  fn stage(&self, db: &Database) -> Result<Stage> {
    let Ok(pending) = serde_json::from_slice::<PendingPublication>(&self.payload) else {
      return Ok(Stage::Indeterminate);
    };
    let body = &pending.body;
    let next = head_of(&body.checkpoint);
    let Ok(next_seq) = i64::try_from(next.seq) else {
      return Ok(Stage::Indeterminate);
    };
    if self.operation.len() != 32
      || body.base.seq.checked_add(1) != Some(next.seq)
      || i64::try_from(body.member_version).is_err()
      || body.checkpoint.prev_hash != body.base.hash
      || body.checkpoint.account_id.to_bytes() != self.account
      || body.checkpoint.author_key.to_bytes() != pending.author
      || self
        .repair_id
        .as_deref()
        .is_some_and(|id| id != pending.repair_id)
      || self
        .author
        .as_deref()
        .is_some_and(|key| key != pending.author)
    {
      return Ok(Stage::Indeterminate);
    }
    let base = self.generic_base(&db.local, &pending, &next)?;
    let applied: Option<i64> = db
      .main
      .query_row(
        "SELECT seq FROM applied_ops WHERE op_uuid = ?1",
        [&self.operation],
        |row| row.get(0),
      )
      .optional()?;
    let published: Option<(i64, Vec<u8>)> = db.main.query_row(
      "SELECT seq, evidence FROM log_repair_publications WHERE account_id = ?1 AND repair_id = ?2",
      params![self.account, pending.repair_id],
      |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    if let (Some(seq), Some((published_seq, evidence))) = (applied, published.as_ref()) {
      let valid_round = serde_json::from_slice::<(LogRepairRound, Vec<RepairEnrollment>)>(evidence)
        .is_ok_and(|(round, _)| {
          round.repair_id.to_bytes() == pending.repair_id
            && round.account_id.to_bytes() == self.account
            && round.range.head == body.base
        });
      if base.and_then(|base| base.checked_add(1)) == Some(seq)
        && *published_seq == next_seq
        && matches_head(&db.main, self.account, &next)?
        && valid_round
        && self.matches_publication(&db.main, &pending, &next)?
      {
        return Ok(Stage::Committed(seq));
      }
      return Ok(Stage::Indeterminate);
    }
    let rolled_back = self.rolled_back_operation.as_ref() == Some(&self.operation)
      && !db.local.query_row(
        "SELECT EXISTS (SELECT 1 FROM intent WHERE op_uuid = ?1
           UNION ALL SELECT 1 FROM intent_targets WHERE op_uuid = ?1)",
        [&self.operation],
        |row| row.get::<_, bool>(0),
      )?;
    let same_run = self.restore_run.as_ref() == Some(&restore_run(&db.local)?)
      && self
        .restore_run
        .as_ref()
        .is_some_and(|run| run.is_empty() || run.len() == 32);
    if applied.is_none()
      && published.is_none()
      && same_run
      && self.repair_id.is_some()
      && self.author.is_some()
      && (rolled_back
        || match base {
          Some(base) => sequence(&db.main)? >= base,
          None => false,
        })
      && matches_head(&db.main, self.account, &body.base)?
      && matches_head(&db.local, self.account, &body.base)?
    {
      return Ok(Stage::Uncommitted(Box::new(pending)));
    }
    Ok(Stage::Indeterminate)
  }

  fn generic_base(
    &self,
    local: &Connection,
    pending: &PendingPublication,
    next: &SyncHead,
  ) -> Result<Option<i64>> {
    // All targets belong to this operation and account. In particular, the
    // LogHead ratchet update must prove the same transition as the payload.
    let body = &pending.body;
    Ok(
      local
        .query_row(
          "SELECT i.base_seq FROM intent i
       WHERE i.op_uuid = ?1 AND i.base_seq >= 0
         AND (SELECT count(*) FROM log_repair_publish_intents WHERE operation = ?1) = 1
         AND (SELECT count(*) FROM intent_targets WHERE op_uuid = ?1) = 3
         AND (SELECT count(*) FROM intent_targets WHERE op_uuid = ?1 AND subject = ?2
           AND (kind IN (1, 2) AND new_value = X'' AND new_version = coalesce(old_version, 0) + 1
               AND (kind = 1 OR new_version = ?7)
             OR kind = 5 AND coalesce(old_version, 0) = ?3
               AND coalesce(old_value, zeroblob(32)) = ?4 AND new_version = ?5 AND new_value = ?6)
         ) = 3",
          params![
            self.operation,
            self.account,
            sql_seq(body.base.seq)?,
            body.base.hash.to_bytes(),
            sql_seq(next.seq)?,
            next.hash.to_bytes(),
            sql_seq(body.member_version)?,
          ],
          |row| row.get(0),
        )
        .optional()?,
    )
  }

  fn matches_publication(
    &self,
    main: &Connection,
    pending: &PendingPublication,
    next: &SyncHead,
  ) -> Result<bool> {
    let entry: Option<Vec<u8>> = main
      .query_row(
        "SELECT entry FROM sync_entries WHERE account_id = ?1 AND seq = ?2",
        params![self.account, next.seq],
        |row| row.get(0),
      )
      .optional()?;
    let reply: Option<Vec<u8>> = main
      .query_row(
        "SELECT result FROM operations WHERE device_key = ?1 AND op_id = ?2 AND body_hash = ?3
         AND method = 'POST' AND target = '/v1/sync/epochs'",
        params![
          pending.author,
          pending.body.op_id.to_bytes(),
          pending.op_hash
        ],
        |row| row.get(0),
      )
      .optional()?;
    Ok(
      entry.is_some_and(|entry| {
        matches!(serde_json::from_slice::<SyncEntry>(&entry),
        Ok(SyncEntry::Checkpoint { header, checkpoint })
        if header == pending.body.checkpoint && checkpoint == checkpoint_info(&pending.body))
      }) && reply.is_some_and(|reply| {
        serde_json::from_slice::<SyncHead>(&reply).is_ok_and(|head| head == *next)
      }),
    )
  }

  fn blocked_by_other_closures(&self, db: &Database) -> Result<bool> {
    Ok(
      db.safe_mode
        || db.local.query_row(
          "SELECT EXISTS (
         SELECT 1 FROM isolation WHERE account_id = ?1
         UNION ALL SELECT 1 FROM intent_targets WHERE subject = ?1 AND op_uuid != ?2
       )",
          params![self.account, self.operation],
          |row| row.get::<_, bool>(0),
        )?,
    )
  }
}

fn matches_head(db: &Connection, account: Id, head: &SyncHead) -> Result<bool> {
  Ok(match point(db, scope(account, CounterKind::LogHead))? {
    Some((seq, hash)) => seq == sql_seq(head.seq)? && hash == head.hash.to_bytes(),
    None => head.seq == 0 && head.hash.to_bytes() == [0; 32],
  })
}

// device_in calls this only for browsers with a repair-bound enrollment.
pub(in crate::store) fn unpublished_repair_browser(
  main: &Connection,
  local: &Connection,
  account: Id,
  key: Id,
) -> Result<bool> {
  let Some(publication) = Publication::load(local, account)? else {
    return Ok(false);
  };
  let payload = serde_json::from_slice::<PendingPublication>(&publication.payload).ok();
  let recorded_round = publication.repair_id.as_ref().filter(|id| id.len() == 32);
  let recorded_author = publication.author.as_ref().filter(|key| key.len() == 32);
  let bound = |round: &[u8]| {
    main.query_row(
      "SELECT EXISTS (SELECT 1 FROM enrollments
        WHERE account_id = ?1 AND recipient = ?2 AND log_repair_id = ?3)",
      params![account, key, round],
      |row| row.get::<_, bool>(0),
    )
  };
  if let Some(round) = recorded_round
    && recorded_author.is_none_or(|author| *author == key)
    && bound(round)?
  {
    return Ok(true);
  }
  if let Some(payload) = payload {
    return Ok(payload.author == key && bound(&payload.repair_id)?);
  }
  if let Some(round) = recorded_round {
    // The payload is unreadable. Keep every enrollment of the identified
    // round closed even when the author's identity is uncertain.
    return Ok(bound(round)?);
  }
  // Legacy, unreadable payload. Prefer the unfinished round, including a
  // round whose publication committed. Older, completed N keep their roles.
  let round: Option<Id> = local
    .query_row(
      "SELECT repair_id FROM log_repair_rounds WHERE account_id = ?1 AND ended = 0
     ORDER BY generation DESC LIMIT 1",
      [account],
      |row| row.get(0),
    )
    .optional()?;
  let round = match round {
    Some(round) => Some(round),
    None => main.query_row(
      "SELECT repair_id FROM log_repair_publications WHERE account_id = ?1 ORDER BY seq DESC LIMIT 1",
      [account], |row| row.get(0),
    ).optional()?,
  };
  Ok(match round {
    Some(round) => bound(&round)?,
    None => true,
  })
}

impl Database {
  pub(super) fn cancellable_repair_publication(
    &self,
    account: Id,
    round: &LogRepairRound,
  ) -> Result<Option<Id>> {
    let Some(publication) = Publication::load(&self.local, account)? else {
      return Ok(None);
    };
    let held = self.local.query_row(
      "SELECT EXISTS (SELECT 1 FROM log_repair_holds
       WHERE account_id = ?1 AND state = 'held' AND stage = 'U')",
      [account],
      |row| row.get(0),
    )?;
    require(
      held && !publication.blocked_by_other_closures(self)?,
      ErrorCode::Unavailable,
    )?;
    let Stage::Uncommitted(pending) = publication.stage(self)? else {
      return Err(rejection(ErrorCode::Unavailable).into());
    };
    require(
      pending.repair_id == round.repair_id.to_bytes() && pending.body.base == round.range.head,
      ErrorCode::Conflict,
    )?;
    Ok(Some(publication.operation.as_slice().try_into()?))
  }

  pub(in crate::store) fn uncommitted_repair_publication(&self, account: Id) -> Result<bool> {
    let Some(publication) = Publication::load(&self.local, account)? else {
      return Ok(false);
    };
    Ok(matches!(publication.stage(self)?, Stage::Uncommitted(_)))
  }

  pub(in crate::store) fn reconcile_repair_publications(&mut self, now: u64) -> Result<Vec<Id>> {
    let accounts = self
      .local
      .prepare("SELECT account_id FROM log_repair_publish_intents ORDER BY account_id")?
      .query_map([], |row| row.get::<_, Vec<u8>>(0))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut reconciled_holds = Vec::new();
    for account in accounts {
      let Ok(account) = account.as_slice().try_into() else {
        crate::observability::log_repair_attempt_unrecorded();
        continue;
      };
      match self.reconcile_repair_publication(account, now) {
        Ok(true) => reconciled_holds.push(account),
        Ok(false) => {}
        Err(_) => crate::observability::log_repair_attempt_unrecorded(),
      }
    }
    Ok(reconciled_holds)
  }

  // Reports whether a committed publication's hold was cleared by this pass.
  fn reconcile_repair_publication(&mut self, account: Id, now: u64) -> Result<bool> {
    let publication = Publication::load(&self.local, account)?.context("missing publication")?;
    let stage = publication.stage(self)?;
    let stage_name = stage.as_str();
    let hold = self.hold_stage(account)?;
    if matches!(stage, Stage::Indeterminate) {
      if !self.safe_mode && hold.as_deref() != Some("X") {
        self.record_repair_failure(account, now, stage_name, "indeterminate")?;
      }
      return Ok(false);
    }
    let next: Option<u64> = self
      .local
      .query_row(
        "SELECT next_at FROM log_repair_attempts WHERE account_id = ?1",
        [account],
        |row| row.get(0),
      )
      .optional()?;
    // A deadline further ahead than any delay we set predates a clock rollback.
    if next.is_some_and(|at| now < at && at <= now.saturating_add(MAX_RETRY_DELAY)) {
      return Ok(false);
    }
    let reconciled_hold = matches!(stage, Stage::Committed(_)) && hold.is_some();
    let result = match stage {
      Stage::Uncommitted(pending)
        if hold.is_none() && !publication.blocked_by_other_closures(self)? =>
      {
        self.resume_repair_publication(&publication, *pending, false)
      }
      Stage::Committed(seq) => {
        self.advance_intent(&publication.operation.as_slice().try_into()?, seq)
      }
      _ => return Ok(false),
    };
    let Err(error) = result else {
      return Ok(reconciled_hold);
    };
    if let Some(current) = Publication::load(&self.local, account)? {
      let stage = current.stage(self)?.as_str();
      let classification = if stage == "X" {
        "indeterminate"
      } else {
        failure_class(&error)
      };
      self.record_repair_failure(account, now, stage, classification)?;
    }
    Ok(false)
  }

  fn hold_stage(&self, account: Id) -> Result<Option<String>> {
    Ok(
      self
        .local
        .query_row(
          "SELECT stage FROM log_repair_holds WHERE account_id = ?1",
          [account],
          |row| row.get(0),
        )
        .optional()?,
    )
  }

  fn record_repair_failure(
    &mut self,
    account: Id,
    now: u64,
    stage: &str,
    classification: &str,
  ) -> Result<()> {
    let tx = self.local.transaction()?;
    let attempts = tx
      .query_row(
        "SELECT structural, attempts, first_at FROM log_repair_attempts WHERE account_id = ?1",
        [account],
        |row| {
          Ok((
            row.get::<_, u64>(0)?,
            row.get::<_, u64>(1)?,
            row.get::<_, u64>(2)?,
          ))
        },
      )
      .optional()?
      .unwrap_or((0, 0, now));
    let structural = attempts.0 + u64::from(classification != "temporary");
    let trials = attempts.1 + 1;
    let first = attempts.2;
    let next = now.saturating_add((1 << (trials - 1).min(9)).min(MAX_RETRY_DELAY));
    tx.execute(
      "INSERT INTO log_repair_attempts VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (account_id) DO UPDATE SET structural = excluded.structural,
         attempts = excluded.attempts, last_at = excluded.last_at, next_at = excluded.next_at,
         classification = excluded.classification, stage = excluded.stage",
      params![
        account,
        structural,
        trials,
        first,
        now,
        next,
        classification,
        stage
      ],
    )?;
    let mut held = false;
    if stage == "X" || structural >= 3 || trials >= 10 && now.saturating_sub(first) >= 1_800 {
      held = tx.execute(
        "INSERT INTO log_repair_holds VALUES (?1, 'held', ?2, ?3, ?4)
         ON CONFLICT (account_id) DO NOTHING",
        params![account, stage, classification, now],
      )? == 1;
    }
    if !held {
      tx.execute(
        "UPDATE log_repair_holds SET stage = ?2, classification = ?3 WHERE account_id = ?1",
        params![account, stage, classification],
      )?;
    }
    tx.commit()?;
    if held {
      crate::observability::log_repair_publication_held();
    }
    Ok(())
  }

  fn release_repair(&mut self, account: Id, now: u64) -> Result<bool> {
    if self.hold_stage(account)?.is_none() {
      ensure!(
        self.repair_holds_reconciled_on_startup.contains(&account)
          && !self.repair_publish_pending(account)?,
        "repair publication has no hold to release"
      );
      return Ok(true);
    }
    let publication = Publication::load(&self.local, account)?.context("missing publication")?;
    ensure!(
      !publication.blocked_by_other_closures(self)?,
      "confirm restore and resolve isolation or other writes first"
    );
    let stage = publication.stage(self)?;
    let Stage::Uncommitted(pending) = stage else {
      return match stage {
        Stage::Committed(seq) => self
          .advance_intent(&publication.operation.as_slice().try_into()?, seq)
          .map(|()| false),
        _ => anyhow::bail!("stage X: publication cannot be verified; use repair status"),
      };
    };
    recovery::verify_history(&self.main, account)?;
    let tx = self.local.transaction()?;
    tx.execute(
      "UPDATE log_repair_holds SET state = 'releasing', stage = 'U' WHERE account_id = ?1",
      [account],
    )?;
    tx.execute(
      "DELETE FROM log_repair_attempts WHERE account_id = ?1",
      [account],
    )?;
    tx.commit()?;
    #[cfg(test)]
    self.at("repair_releasing");
    if let Err(error) = self.resume_repair_publication(&publication, *pending, true)
      && let Some(current) = Publication::load(&self.local, account)?
    {
      let stage = current.stage(self)?.as_str();
      let classification = if stage == "X" {
        "indeterminate"
      } else {
        failure_class(&error)
      };
      self.local.execute(
        "UPDATE log_repair_holds SET state = 'held', stage = ?2, classification = ?3,
           held_at = ?4 WHERE account_id = ?1",
        params![account, stage, classification, now],
      )?;
      anyhow::bail!(
        "repair release failed (stage {stage}, {classification}); publication remains held"
      );
    }
    Ok(false)
  }

  fn repair_status(&self) -> Result<String> {
    let mut output = String::new();
    let mut stmt = self.local.prepare(
      "SELECT p.account_id, h.state, h.held_at, a.structural, a.attempts, a.first_at, a.last_at,
         a.next_at, coalesce(h.classification, a.classification, 'none')
       FROM log_repair_publish_intents p LEFT JOIN log_repair_holds h USING (account_id)
         LEFT JOIN log_repair_attempts a USING (account_id) ORDER BY p.account_id",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
      let account: Id = row.get(0)?;
      let hold_state: Option<String> = row.get(1)?;
      let held_at: Option<u64> = row.get(2)?;
      let structural: Option<u64> = row.get(3)?;
      let attempts: Option<u64> = row.get(4)?;
      let first: Option<u64> = row.get(5)?;
      let last: Option<u64> = row.get(6)?;
      let next: Option<u64> = row.get(7)?;
      let classification: String = row.get(8)?;
      let publication = Publication::load(&self.local, account)?.context("missing publication")?;
      let stage = publication.stage(self)?.as_str();
      let account = Hex32::from_bytes(&account);
      let hold_state = match hold_state.as_deref() {
        Some("releasing") => "releasing (interrupted)",
        Some("held") => "held",
        _ => "pending",
      };
      writeln!(
        output,
        "{} {hold_state} stage={stage} classification={classification} structural={} attempts={} held_at={} first_at={} last_at={} next_at={}",
        account.as_str(),
        structural.unwrap_or_default(),
        attempts.unwrap_or_default(),
        display_time(held_at),
        display_time(first),
        display_time(last),
        display_time(next)
      )?;
    }
    let mut stmt = self
      .local
      .prepare("SELECT account_id, kind FROM isolation ORDER BY account_id, kind")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
      let account = Hex32::from_bytes(&row.get::<_, Id>(0)?);
      let kind: i64 = row.get(1)?;
      writeln!(
        output,
        "{} restore isolation scope={kind}",
        account.as_str()
      )?;
    }
    if output.is_empty() {
      return Ok("No pending repair publications or restore isolation.".into());
    }
    output.pop();
    Ok(output)
  }
}

fn display_time(time: Option<u64>) -> String {
  time.map_or_else(|| "-".into(), |time| time.to_string())
}

fn failure_class(error: &anyhow::Error) -> &'static str {
  if error
    .downcast_ref::<Rejection>()
    .is_some_and(|rejection| rejection.0 == ErrorCode::Conflict)
    || error
      .downcast_ref::<serde_json::Error>()
      .is_some_and(|error| error.is_data() || error.is_syntax())
  {
    "structural"
  } else {
    "temporary"
  }
}

impl Store {
  /// Lists pending repair publications and restore isolation for a local operator.
  /// # Errors
  /// The store failed to read the current recovery state.
  pub async fn repair_status(&self) -> Result<String> {
    self.run(|db| db.repair_status()).await
  }

  /// Verifies and releases one held repair publication under the writer lock.
  /// Returns true if startup already reconciled the requested hold.
  /// # Errors
  /// The publication is held without sufficient evidence, or the attempt failed.
  pub async fn release_repair(&self, account: Id) -> Result<bool> {
    self
      .run(move |db| db.release_repair(account, SystemClock.now()))
      .await
  }
}
