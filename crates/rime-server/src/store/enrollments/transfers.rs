use anyhow::Context as _;
use rime_api::{TakeoverRequest, TakeoverTicket, TransferInfo, TransferList, TransferState};
use rime_core::server::{ImportContext, PreparedActivation, TakeoverProof};

use super::super::{Tombstone, secrets};
use super::*;
use crate::kms::FileKeys;

const COMPLETION_WINDOW: u64 = 24 * 60 * 60;
const RETRY_INTERVAL: u64 = 120;
const TRANSFERS: &str = "SELECT id, enrollment_id, old_account, new_account, user_key,
  ownership_version, state, requested_at, effective_at, expires_at FROM transfers";

struct Transfer {
  enrollment: Id,
  old: Id,
  new: Id,
  ownership_version: i64,
  info: TransferInfo,
}

impl Transfer {
  fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
    Ok(Self {
      enrollment: row.get(1)?,
      old: row.get(2)?,
      new: row.get(3)?,
      ownership_version: row.get(5)?,
      info: TransferInfo {
        transfer_id: hex(row.get(0)?),
        user_key: hex(row.get(4)?),
        state: match row.get_ref(6)?.as_str()? {
          "pending" => TransferState::Pending,
          "completed" => TransferState::Completed,
          "cancelled" => TransferState::Cancelled,
          _ => TransferState::Expired,
        },
        requested_at: row.get(7)?,
        effective_at: row.get(8)?,
        expires_at: row.get(9)?,
      },
    })
  }

  fn audit_facts(
    &self,
    row: &Enrollment,
    activates_device: bool,
    now: u64,
  ) -> Vec<crate::store::audit::Fact> {
    let group = self.info.user_key.to_bytes();
    let identity = self.info.transfer_id.to_bytes();
    let mut facts = vec![
      crate::store::audit::Fact {
        account: self.old,
        kind: "transfer_out",
        occurred_at: now,
        actor: None,
        target: group,
        identity,
      },
      crate::store::audit::Fact {
        account: self.new,
        kind: "transfer_in",
        occurred_at: now,
        actor: Some(row.initiator),
        target: group,
        identity,
      },
    ];
    if activates_device {
      facts.push(crate::store::audit::Fact {
        account: row.account,
        kind: "device_added",
        occurred_at: now,
        actor: Some(row.initiator),
        target: row.recipient,
        identity: row.recipient,
      });
    }
    facts
  }

  fn lookup(db: &Connection, column: &str, id: &Id) -> Result<Self> {
    db.query_row(
      &format!("{TRANSFERS} WHERE {column} = ?1"),
      [id],
      Self::read,
    )
    .optional()?
    .ok_or_else(|| Rejection(ErrorCode::NotFound, None).into())
  }
}

pub(super) fn owner_of(db: &Connection, group: &Id) -> Result<Option<Id>> {
  Ok(
    db.query_row(
      "SELECT account_id FROM account_keys WHERE purpose = 'user' AND public_key = ?1",
      [group],
      |r| r.get(0),
    )
    .optional()?,
  )
}

fn ownership(account: Id) -> Scope {
  Scope {
    subject: account,
    kind: CounterKind::Ownership,
  }
}

impl Database {
  pub(super) fn transfer_pending(&self, enrollment: &Id) -> Result<bool> {
    Ok(self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM transfers WHERE enrollment_id = ?1 AND state = 'pending')",
      [enrollment],
      |r| r.get(0),
    )?)
  }

  fn transfer_ready(&self, enrollment: &Id) -> Result<bool> {
    Ok(self.main.query_row(
      "SELECT count(*) = 2 FROM sealed_records WHERE id = ?1 AND purpose IN (?2, ?3)",
      params![enrollment, TRANSFER_RECORD, TRANSFER_SHARE],
      |r| r.get(0),
    )?)
  }

  pub(super) fn save_transfer_ready(
    &mut self,
    row: &Enrollment,
    attempt: Id,
    hash: Id,
    record: &ServerEnrollment,
    prepared: &PreparedActivation,
  ) -> Result<EnrollmentReply> {
    let tx = self.main.transaction()?;
    secrets::put(
      &tx,
      &self.keys,
      &row.id,
      TRANSFER_RECORD,
      &record.active_record_bytes(prepared)?,
    )?;
    secrets::put(
      &tx,
      &self.keys,
      &row.id,
      TRANSFER_SHARE,
      &prepared.storage_bytes()?,
    )?;
    activation::decide(&tx, &attempt, &hash, "key_in_use")?;
    tx.commit()?;
    reject(ErrorCode::KeyInUse)
  }

  pub(super) fn takeover(
    &mut self,
    key: Id,
    id: Id,
    request: &TakeoverRequest,
    operation: &Operation,
    origin: &str,
    now: u64,
  ) -> Result<TakeoverTicket> {
    let row = self.find_enrollment(&id)?;
    if row.initiator != key || row.kind != Kind::Import {
      return reject(ErrorCode::Forbidden);
    }
    let op = request.op_id.to_bytes();
    if let Some(ticket) = retry(&self.main, &key, &op, operation)? {
      return Ok(ticket);
    }
    self.enrollment_open(&row, now)?;
    if row.phase != Phase::Pending || !self.transfer_ready(&id)? {
      return reject(ErrorCode::Conflict);
    }
    if request.expires_at < now || request.expires_at > now.saturating_add(LIFETIME) {
      return reject(ErrorCode::BadRequest);
    }
    let public = self.load_record(&id, TRANSFER_RECORD)?.info().group_key;
    let group = public.to_bytes();
    let context = ImportContext {
      account: row.account,
      enrollment_id: id,
      group_key: public,
    };
    input::<TakeoverProof>(&request.proof)?
      .verify(origin, &context, request.expires_at, now)
      .map_err(|_| Rejection(ErrorCode::CheckFailed, None))?;
    let Some(old) = owner_of(&self.main, &group)?.filter(|old| *old != row.account) else {
      return reject(ErrorCode::Conflict);
    };
    if self.repair_blocked(old)?
      || self.repair_blocked(row.account)?
      || self.scopes_closed(&[ownership(old), ownership(row.account)])?
      || activation::ownership_frozen(&self.local, &row.account, &group)?
    {
      return reject(ErrorCode::Unavailable);
    }
    let transfer_exists: bool = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM transfers WHERE enrollment_id = ?1)",
      [id],
      |r| r.get(0),
    )?;
    if transfer_exists {
      return reject(ErrorCode::Conflict);
    }
    let has_active_device = self.has_active_device(&old, now)?;
    let version = counter(&self.main, ownership(old))?;
    let effective_at = if has_active_device {
      now.saturating_add(kits::GRACE)
    } else {
      now
    };
    let expires_at = effective_at.saturating_add(COMPLETION_WINDOW);
    let transfer_id = random()?;
    let ticket = TakeoverTicket {
      enrollment_id: hex(id),
      transfer: TransferInfo {
        transfer_id: hex(transfer_id),
        user_key: hex(group),
        state: TransferState::Pending,
        requested_at: now,
        effective_at,
        expires_at,
      },
    };
    let tx = self.main.transaction()?;
    tx.execute(
      "INSERT INTO transfers VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?8, ?9, ?8)",
      params![
        transfer_id,
        id,
        old,
        row.account,
        group,
        version,
        now,
        effective_at,
        expires_at
      ],
    )?;
    tx.execute(
      "UPDATE enrollments SET expires_at = ?2 WHERE id = ?1",
      params![id, expires_at],
    )?;
    kits::devices_changed(&tx, &old, now)?;
    remember(&tx, &key, &op, operation, &ticket)?;
    tx.commit()?;
    Ok(ticket)
  }

  fn has_active_device(&self, account: &Id, now: u64) -> Result<bool> {
    let mut stmt = self
      .main
      .prepare("SELECT device_key FROM devices WHERE account_id = ?1 AND state = 'active'")?;
    for key in stmt.query_map([account], |r| r.get(0))? {
      if self.device(&key?, now)? == Device::Active {
        return Ok(true);
      }
    }
    Ok(false)
  }

  pub(super) fn transfers(&self, key: &Id) -> Result<TransferList> {
    let account = account(&self.main, key)?;
    if self.scopes_closed(&[ownership(account)])? {
      return reject(ErrorCode::Unavailable);
    }
    let mut stmt = self.main.prepare(&format!(
      "{TRANSFERS} WHERE old_account = ?1 OR new_account = ?1 ORDER BY requested_at, id",
    ))?;
    let mut list = TransferList {
      outgoing: Vec::new(),
      incoming: Vec::new(),
    };
    for row in stmt.query_map([account], Transfer::read)? {
      let transfer = row?;
      self.check_transfer_ownership(&transfer)?;
      if transfer.old == account {
        list.outgoing.push(transfer.info);
      } else {
        list.incoming.push(transfer.info);
      }
    }
    Ok(list)
  }

  pub(super) fn cancel_transfer(&mut self, key: &Id, id: &Id, now: u64) -> Result<TransferInfo> {
    let transfer = Transfer::lookup(&self.main, "id", id)?;
    if account(&self.main, key)? != transfer.old {
      return reject(ErrorCode::Forbidden);
    }
    self.check_transfer_ownership(&transfer)?;
    if transfer.info.state == TransferState::Cancelled {
      return Ok(transfer.info);
    }
    if transfer.info.state != TransferState::Pending || now >= transfer.info.effective_at {
      return reject(ErrorCode::Conflict);
    }
    self.close_transfer(transfer, TransferState::Cancelled)
  }

  pub(super) fn enrollment_transfer(
    &mut self,
    key: &Id,
    id: &Id,
    now: u64,
    complete: bool,
  ) -> Result<TransferInfo> {
    let enrollment = self.find_enrollment(id)?;
    if enrollment.initiator != *key || enrollment.kind != Kind::Import {
      return reject(ErrorCode::Forbidden);
    }
    let transfer = Transfer::lookup(&self.main, "enrollment_id", id)?;
    if complete {
      self.complete_transfer(transfer, now)
    } else {
      self.check_transfer_ownership(&transfer)?;
      Ok(transfer.info)
    }
  }

  pub(super) fn maintain_transfers(&mut self, now: u64) -> Result<()> {
    let due = {
      let mut stmt = self.main.prepare(&format!(
        "{TRANSFERS} WHERE state = 'pending' AND next_attempt_at <= ?1 ORDER BY next_attempt_at, id",
      ))?;
      stmt
        .query_map([now], Transfer::read)?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut result = Ok(());
    for transfer in due {
      let id = transfer.info.transfer_id.to_bytes();
      let expires = transfer.info.expires_at;
      match self.complete_transfer(transfer, now) {
        Ok(info) if info.state != TransferState::Pending => continue,
        Ok(_) => {}
        Err(error) => result = Err(error),
      }
      let next = if now < expires {
        expires.min(now.saturating_add(RETRY_INTERVAL))
      } else {
        now.saturating_add(RETRY_INTERVAL)
      };
      self.main.execute(
        "UPDATE transfers SET next_attempt_at = ?2 WHERE id = ?1",
        params![id, next],
      )?;
    }
    result
  }

  fn close_transfer(
    &mut self,
    mut transfer: Transfer,
    state: TransferState,
  ) -> Result<TransferInfo> {
    let tx = self.main.transaction()?;
    let name = if state == TransferState::Cancelled {
      "cancelled"
    } else {
      "expired"
    };
    tx.execute(
      "UPDATE transfers SET state = ?2 WHERE id = ?1",
      params![transfer.info.transfer_id.to_bytes(), name],
    )?;
    close(&tx, &transfer.enrollment)?;
    tx.commit()?;
    self.prune_nonces()?;
    transfer.info.state = state;
    Ok(transfer.info)
  }

  fn complete_transfer(&mut self, mut transfer: Transfer, now: u64) -> Result<TransferInfo> {
    self.check_transfer_ownership(&transfer)?;
    if transfer.info.state != TransferState::Pending || now < transfer.info.effective_at {
      return Ok(transfer.info);
    }
    let group = transfer.info.user_key.to_bytes();
    let row = self.find_enrollment(&transfer.enrollment)?;
    if now >= transfer.info.expires_at
      || row.phase != Phase::Pending
      || Database::device_revoked_in(&self.local, &row.recipient)?
      || owner_of(&self.main, &group)? != Some(transfer.old)
      || counter(&self.main, ownership(transfer.old))? != transfer.ownership_version
      || key_for(&self.main, &transfer.new, KeyPurpose::User)?.is_some()
    {
      return self.close_transfer(transfer, TransferState::Expired);
    }
    if self.scopes_closed(&row.scopes())?
      || activation::ownership_frozen(&self.local, &transfer.new, &group)?
    {
      return reject(ErrorCode::Unavailable);
    }
    if !self.transfer_ready(&row.id)? {
      return Ok(transfer.info);
    }
    self.commit_transfer(&transfer, &row, now)?;
    transfer.info.state = TransferState::Completed;
    Ok(transfer.info)
  }

  fn check_transfer_ownership(&self, transfer: &Transfer) -> Result<()> {
    if self.repair_blocked(transfer.old)?
      || self.repair_blocked(transfer.new)?
      || self.scopes_closed(&[ownership(transfer.old), ownership(transfer.new)])?
    {
      return reject(ErrorCode::Unavailable);
    }
    Ok(())
  }

  fn commit_transfer(&mut self, transfer: &Transfer, row: &Enrollment, now: u64) -> Result<()> {
    let group = transfer.info.user_key.to_bytes();
    let mut updates = Vec::new();
    for subject in [transfer.old, transfer.new] {
      updates.push(bump(
        &self.main,
        subject,
        CounterKind::Ownership,
        group.to_vec(),
      )?);
      updates.push(bump(
        &self.main,
        subject,
        CounterKind::DeviceList,
        Vec::new(),
      )?);
      // Both accounts stay closed after a crash whose commit outcome cannot be established.
      updates.push(CounterUpdate {
        scope: Scope {
          subject,
          kind: CounterKind::Account,
        },
        version: 1,
        value: Vec::new(),
      });
    }
    let activates_device = kits::forms_member(&self.main, &self.local, row)?;
    if activates_device {
      updates.push(bump(
        &self.main,
        row.account,
        CounterKind::Membership,
        Vec::new(),
      )?);
    }
    let revocations = self.transfer_revocations(transfer.old, now)?;
    let marks = revocations
      .iter()
      .map(|(id, revocation)| (*id, revocation.mark))
      .collect::<Vec<_>>();
    let sealed = TransferShare::load(&self.main, &self.keys, &row.id)?;
    let facts = transfer.audit_facts(row, activates_device, now);
    self.tracked_with_audit(&updates, &marks, &facts, |tx, local| {
      if counter(tx, ownership(transfer.old))? != transfer.ownership_version
        || Database::device_revoked_in(local, &row.recipient)?
      {
        return reject(ErrorCode::Conflict);
      }
      kits::admit(tx, row, DeviceKind::Browser, now)?;
      for (_, revocation) in &revocations {
        revocation.apply(tx, false)?;
      }
      ensure!(
        tx.execute(
          "UPDATE account_keys SET account_id = ?2, list_version = 1
        WHERE account_id = ?1 AND purpose = 'user' AND public_key = ?3",
          params![transfer.old, transfer.new, group]
        )? == 1,
        "transfer owner disappeared"
      );
      sealed.activate(tx, &row.id)?;
      activation::record_activation(tx, row, activates_device)?;
      if activates_device {
        kits::activate_member(tx, row, now)?;
      }
      ensure!(
        tx.execute(
          "UPDATE transfers SET state = 'completed' WHERE id = ?1 AND state = 'pending'",
          [transfer.info.transfer_id.to_bytes()],
        )? == 1,
        "transfer was superseded"
      );
      kits::devices_changed(tx, &transfer.old, now)?;
      kits::devices_changed(tx, &transfer.new, now)
    })?;
    for (_, revocation) in &revocations {
      self.finish_revocation(revocation)?;
    }
    self.prune_nonces()
  }

  fn transfer_revocations(&self, account: Id, now: u64) -> Result<Vec<(Id, devices::Revocation)>> {
    let mut stmt = self.main.prepare(
      "SELECT recipient, pair_id FROM enrollments
      WHERE account_id = ?1 AND purpose = 'user' AND phase = 'active'",
    )?;
    let mut rows = stmt.query([account])?;
    let mut revocations = Vec::new();
    while let Some(row) = rows.next()? {
      let mark = Tombstone {
        account,
        device: row.get(0)?,
        pair: Some(row.get(1)?),
        at: now,
      };
      revocations.push((random()?, self.prepare_revocation(mark, None)?));
    }
    Ok(revocations)
  }
}

struct TransferShare {
  record: Vec<u8>,
  share: Vec<u8>,
}

impl TransferShare {
  fn load(db: &Connection, keys: &FileKeys, id: &Id) -> Result<Self> {
    let record = secrets::get(db, keys, id, TRANSFER_RECORD)?;
    let share = secrets::get(db, keys, id, TRANSFER_SHARE)?;
    ServerEnrollment::from_bytes(&record)?
      .open_stored(&share)
      .context("invalid transfer share")?;
    Ok(Self {
      record: secrets::seal(keys, id, ACTIVE_RECORD, &record)?,
      share: secrets::seal(keys, id, SHARE, &share)?,
    })
  }

  fn activate(&self, tx: &Connection, id: &Id) -> Result<()> {
    secrets::put_envelope(tx, id, ACTIVE_RECORD, &self.record)?;
    secrets::put_envelope(tx, id, SHARE, &self.share)?;
    delete_pending_records(tx, id)?;
    ensure!(
      tx.execute(
        "UPDATE enrollments SET phase = 'active' WHERE id = ?1 AND phase = 'pending'",
        [id]
      )? == 1,
      "transfer enrollment is not pending"
    );
    tx.execute("UPDATE storage_attempts SET decision = 'active' WHERE enrollment_id = ?1 AND decision = 'key_in_use'",
      [id])?;
    Ok(())
  }
}
