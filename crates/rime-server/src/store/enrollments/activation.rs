use anyhow::Context as _;
use rime_core::server::{
  Activation, ConsumedCheckNonce, IssuedChallenge, PersistedCheckNonce, PreparedActivation,
  StorageChallenge, StorageCheck,
};

use super::super::{CounterUpdate, NonceGuard, secrets};
use super::*;

const FAILURE_LIMIT: u32 = 5;

struct Attempt {
  nonce: Id,
  epoch: Option<Id>,
  challenge: Vec<u8>,
  answer_hash: Option<Id>,
  decision: Option<String>,
}

pub(super) enum CheckWork {
  Decided(EnrollmentReply),
  Verify(Box<CheckProof>),
}

pub(super) struct CheckProof {
  enrollment: Id,
  attempt: Id,
  epoch: Option<Id>,
  check: StorageCheck,
  nonce: ConsumedCheckNonce,
  hash: Id,
}

impl Attempt {
  fn load(db: &Connection, enrollment: &Id, id: &Id) -> Result<Option<Self>> {
    Ok(
      db.query_row(
        "SELECT nonce_id, epoch, challenge, answer_hash, decision FROM storage_attempts
       WHERE enrollment_id = ?1 AND id = ?2",
        params![enrollment, id],
        |r| {
          Ok(Self {
            nonce: r.get(0)?,
            epoch: r.get(1)?,
            challenge: r.get(2)?,
            answer_hash: r.get(3)?,
            decision: r.get(4)?,
          })
        },
      )
      .optional()?,
    )
  }

  fn guard(&self, row: &Enrollment) -> NonceGuard {
    NonceGuard {
      epoch: self.epoch,
      scopes: row.scopes(),
      source: row.source.map(|pair| (row.account, row.initiator, pair)),
    }
  }
}

impl Database {
  pub(super) fn storage_challenge(
    &mut self,
    row: &Enrollment,
    op: Id,
    operation: &Operation,
    now: u64,
  ) -> Result<EnrollmentReply> {
    let previous = retry::<Id>(&self.main, &row.recipient, &op, operation)?;
    if row.phase == Phase::Active {
      return Ok(EnrollmentReply::Active {
        pair_id: hex(row.pair.context("active pair absent")?),
      });
    }
    if row.phase != Phase::Pending {
      return reject(ErrorCode::Conflict);
    }
    if let Some(id) = previous {
      let Some(attempt) = Attempt::load(&self.main, &row.id, &id)? else {
        return reject(ErrorCode::Conflict);
      };
      if row.challenge != Some(id)
        || self.nonce_epoch()? != attempt.epoch
        || !self.nonce_available(&row.id, NONCE, &attempt.nonce)?
      {
        return reject(ErrorCode::Conflict);
      }
      let challenge = B64::try_from(URL_SAFE_NO_PAD.encode(attempt.challenge))?;
      return Ok(EnrollmentReply::StorageChallenge {
        challenge_id: hex(id),
        challenge,
      });
    }
    let id = random()?;
    let mut record = self.load_record(&row.id, PENDING_RECORD)?;
    let registry = Registry {
      local: &self.local,
      row,
      now,
    };
    let issued = record.issue_storage_challenge(&registry, id, &mut OsRng)?;
    let IssuedChallenge::Check { challenge, nonce } = issued else {
      anyhow::bail!("pending record is not pending");
    };
    let encoded = challenge.to_bytes()?;
    let guard = NonceGuard {
      epoch: self.nonce_epoch()?,
      scopes: row.scopes(),
      source: row.source.map(|pair| (row.account, row.initiator, pair)),
    };
    self.issue_nonce_with(&row.id, NONCE, &guard, nonce.as_bytes(), |tx, nonce_id| {
      tx.execute(
        "INSERT INTO storage_attempts (id, enrollment_id, nonce_id, epoch, challenge) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, row.id, nonce_id, guard.epoch, &*encoded],
      )?;
      tx.execute("UPDATE enrollments SET challenge_id = ?2 WHERE id = ?1", params![row.id, id])?;
      remember(tx, &row.recipient, &op, operation, &id)
    })?;
    Ok(EnrollmentReply::StorageChallenge {
      challenge_id: hex(id),
      challenge: B64::try_from(URL_SAFE_NO_PAD.encode(&*encoded))?,
    })
  }

  pub(super) fn begin_storage_check(
    &mut self,
    key: Id,
    enrollment: Id,
    id: Id,
    check: &B64,
    hash: Id,
    now: u64,
  ) -> Result<CheckWork> {
    if self.in_safe_mode() {
      return reject(ErrorCode::Unavailable);
    }
    self.expire_enrollments(now)?;
    match self.device(&key, now)? {
      Device::Unknown => return reject(ErrorCode::Unauthorized),
      Device::Revoked => return reject(ErrorCode::Forbidden),
      _ => {}
    }
    let row = self.find_enrollment(&enrollment)?;
    if row.recipient != key {
      return reject(ErrorCode::Forbidden);
    }
    let Some(attempt) = Attempt::load(&self.main, &row.id, &id)? else {
      self.enrollment_open(&row, now)?;
      return reject(ErrorCode::CheckFailed);
    };
    if let Some(decision) = attempt.decision.as_deref() {
      if !matches!(decision, "conflict" | "rate_limited") {
        self.enrollment_open(&row, now)?;
      }
      if attempt.answer_hash != Some(hash) {
        return reject(ErrorCode::CheckFailed);
      }
      return decided(&row, decision).map(CheckWork::Decided);
    }
    self.enrollment_open(&row, now)?;
    if row.phase != Phase::Pending
      || row.challenge != Some(id)
      || self.nonce_epoch()? != attempt.epoch
      || !self.nonce_available(&row.id, NONCE, &attempt.nonce)?
    {
      return reject(ErrorCode::CheckFailed);
    }
    let check: StorageCheck = input(check)?;
    let challenge = StorageChallenge::from_bytes(&attempt.challenge)?;
    if !check.answers(&challenge) {
      return reject(ErrorCode::CheckFailed);
    }
    let nonce = self.consume_nonce(&row.id, NONCE, &attempt.nonce, &attempt.guard(&row))?;
    #[cfg(test)]
    self.at("enrollment_t1");
    let nonce = PersistedCheckNonce::open(&nonce, &row.id, &id)?;
    Ok(CheckWork::Verify(Box::new(CheckProof {
      enrollment,
      attempt: id,
      epoch: attempt.epoch,
      check,
      nonce,
      hash,
    })))
  }

  pub(super) fn verify_storage_check(
    &mut self,
    proof: CheckProof,
    clock: &dyn crate::store::Clock,
  ) -> Result<EnrollmentReply> {
    let now = clock.now();
    let CheckProof {
      enrollment,
      attempt: id,
      epoch,
      check,
      nonce,
      hash,
    } = proof;
    let current = self.find_enrollment(&enrollment)?;
    self.enrollment_open(&current, now)?;
    if current.phase != Phase::Pending
      || current.challenge != Some(id)
      || self.nonce_epoch()? != epoch
    {
      decide(&self.main, &id, &hash, "check_failed")?;
      return reject(ErrorCode::CheckFailed);
    }
    let mut record = self.load_record(&current.id, PENDING_RECORD)?;
    let result = record.activate_with(
      &check,
      nonce,
      &Registry {
        local: &self.local,
        row: &current,
        now,
      },
    );
    self.enrollment_open(&current, clock.now())?;
    match result {
      Ok(Activation::Prepared(prepared)) => {
        self.finish_activation(&current, id, hash, record, *prepared, clock)
      }
      Ok(Activation::AlreadyActive(_)) => anyhow::bail!("pending record is already active"),
      Err(rime_core::Error::Check(_) | rime_core::Error::InvalidProof) => {
        self.failed_check(&current, id, hash)
      }
      Err(error) => Err(error.into()),
    }
  }

  fn failed_check(&mut self, row: &Enrollment, id: Id, hash: Id) -> Result<EnrollmentReply> {
    let exhausted = row.failures.saturating_add(1) >= FAILURE_LIMIT;
    let decision = if exhausted {
      "rate_limited"
    } else {
      "check_failed"
    };
    let tx = self.main.transaction()?;
    tx.execute(
      "UPDATE enrollments SET failures = failures + 1 WHERE id = ?1",
      [row.id],
    )?;
    decide(&tx, &id, &hash, decision)?;
    if exhausted {
      close(&tx, &row.id)?;
    }
    tx.commit()?;
    if exhausted {
      self.enrollment_rounds.remove(&row.id);
    }
    decided(row, decision)
  }

  fn finish_activation(
    &mut self,
    row: &Enrollment,
    id: Id,
    hash: Id,
    mut record: ServerEnrollment,
    prepared: PreparedActivation,
    clock: &dyn crate::store::Clock,
  ) -> Result<EnrollmentReply> {
    let group = record.info().group_key.to_bytes();
    let pair = prepared.pair_id().to_bytes();
    let purpose = purpose_name(row.purpose);
    let list = Scope {
      subject: row.account,
      kind: CounterKind::DeviceList,
    };
    let old_version = counter(&self.main, list)?;
    let new_version = old_version
      .checked_add(1)
      .context("device list version exhausted")?;
    let owns_key = key_for(&self.main, &row.account, row.purpose)?;
    if owns_key.is_some_and(|owned| owned != group) {
      return reject(ErrorCode::Conflict);
    }
    let mut updates = vec![CounterUpdate {
      scope: list,
      version: new_version,
      value: Vec::new(),
    }];
    if row.purpose == KeyPurpose::User && owns_key.is_none() {
      let scope = Scope {
        subject: row.account,
        kind: CounterKind::Ownership,
      };
      let version = counter(&self.main, scope)?
        .checked_add(1)
        .context("ownership version exhausted")?;
      updates.push(CounterUpdate {
        scope,
        version,
        value: group.to_vec(),
      });
    }
    let active = secrets::seal(
      &self.keys,
      &row.id,
      ACTIVE_RECORD,
      &record.active_record_bytes(&prepared)?,
    )?;
    let share = secrets::seal(&self.keys, &row.id, SHARE, &prepared.storage_bytes()?)?;
    let committed = self.tracked_with_local(&updates, |tx, local| {
      ensure_current(tx, local, &row.id, id, clock.now())?;
      if row.purpose == KeyPurpose::User && ownership_frozen(local, &row.account, &group)? {
        return reject(ErrorCode::Unavailable);
      }
      // Unique A ownership is acquired by the same commit that makes the pair usable.
      let inserted = tx.execute(
        "INSERT INTO account_keys (account_id, purpose, public_key) VALUES (?1, ?2, ?3)
         ON CONFLICT (public_key) WHERE purpose = 'user' DO NOTHING
         ON CONFLICT (account_id, purpose) DO NOTHING",
        params![row.account, purpose, group],
      )?;
      if inserted == 0 && key_for(tx, &row.account, row.purpose)? != Some(group) {
        return reject(ErrorCode::KeyInUse);
      }
      tx.execute(
        "UPDATE account_keys SET list_version = list_version + 1 WHERE account_id = ?1 AND purpose = ?2",
        params![row.account, purpose],
      )?;
      secrets::put_envelope(tx, &row.id, ACTIVE_RECORD, &active)?;
      secrets::put_envelope(tx, &row.id, SHARE, &share)?;
      tx.execute("DELETE FROM sealed_records WHERE id = ?1 AND purpose = ?2", params![row.id, PENDING_RECORD])?;
      ensure!(tx.execute(
        "UPDATE enrollments SET phase = 'active' WHERE id = ?1 AND phase = 'pending' AND challenge_id = ?2",
        params![row.id, id],
      )? == 1, "activation was superseded");
      decide(tx, &id, &hash, "active")?;
      tx.execute(
        "UPDATE devices SET state = 'active' WHERE device_key = ?1 AND state = 'enrolling'
         AND (SELECT count(DISTINCT purpose) FROM enrollments WHERE recipient = ?1 AND phase = 'active') = 2",
        [row.recipient],
      )?;
      Ok(())
    });
    if let Err(error) = &committed {
      match error
        .downcast_ref::<Rejection>()
        .map(|rejection| rejection.0)
      {
        Some(ErrorCode::KeyInUse) => decide(&self.main, &id, &hash, "key_in_use")?,
        Some(ErrorCode::Conflict) => {
          let tx = self.main.transaction()?;
          decide(&tx, &id, &hash, "conflict")?;
          close(&tx, &row.id)?;
          tx.commit()?;
          self.enrollment_rounds.remove(&row.id);
        }
        _ => {}
      }
    }
    committed?;
    if row.kind == Kind::Reshare {
      self.enrollment_rounds.remove(&row.id);
    }
    let _share = record.mark_stored(prepared)?;
    Ok(EnrollmentReply::Active { pair_id: hex(pair) })
  }
}

fn ensure_current(
  main: &Connection,
  local: &Connection,
  enrollment: &Id,
  attempt: Id,
  now: u64,
) -> Result<()> {
  let row = Enrollment::load(main, enrollment)?.context("activation enrollment is absent")?;
  let status = Registry {
    local,
    row: &row,
    now,
  }
  .read()?;
  if status.enrollment_cancelled || status.source_revoked || status.result_revoked {
    return reject(ErrorCode::EnrollmentClosed);
  }
  if row.phase != Phase::Pending || row.challenge != Some(attempt) {
    return reject(ErrorCode::CheckFailed);
  }
  if row.kind == Kind::Reshare
    && row.version != devices::purpose_version(main, &row.account, row.purpose)?
  {
    return reject(ErrorCode::Conflict);
  }
  Ok(())
}

fn decide(db: &Connection, id: &Id, hash: &Id, decision: &str) -> Result<()> {
  ensure!(db.execute(
    "UPDATE storage_attempts SET answer_hash = ?2, decision = ?3 WHERE id = ?1 AND decision IS NULL",
    params![id, hash, decision],
  )? == 1, "storage attempt was already decided");
  Ok(())
}

fn ownership_frozen(local: &Connection, account: &Id, group: &Id) -> Result<bool> {
  // A restored main database can lack the previous owner's row. A key
  // mentioned by an isolated owner or any unresolved ownership intent still
  // cannot be claimed by another account.
  Ok(local.query_row(
    "SELECT EXISTS (
       SELECT 1 FROM isolation i CROSS JOIN counters c
        WHERE i.kind = ?1 AND c.subject = i.account_id AND c.kind = i.kind AND c.value = ?2
       UNION ALL SELECT 1 FROM intent_targets
        WHERE kind = ?1 AND subject <> ?3 AND (old_value = ?2 OR new_value = ?2)
     )",
    params![CounterKind::Ownership as i64, group, account],
    |r| r.get(0),
  )?)
}

fn decided(row: &Enrollment, decision: &str) -> Result<EnrollmentReply> {
  match decision {
    "active" => Ok(EnrollmentReply::Active {
      pair_id: hex(row.pair.context("active pair absent")?),
    }),
    "key_in_use" => reject(ErrorCode::KeyInUse),
    "rate_limited" => Err(Rejection(ErrorCode::RateLimited, Some(LIFETIME * 1000)).into()),
    "conflict" => reject(ErrorCode::Conflict),
    _ => reject(ErrorCode::CheckFailed),
  }
}
