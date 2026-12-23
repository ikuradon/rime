use anyhow::Context as _;
use rime_api::{DeviceState, RevokeDeviceResponse};
use rime_core::sync::{SlotKind, admit as admit_slot};

use super::super::Tombstone;
use super::*;

pub(super) const GRACE: u64 = 72 * 60 * 60;

pub(in crate::store) fn generation(db: &Connection, key: &Id) -> Result<Option<u64>> {
  Ok(
    db.query_row(
      "SELECT kit_generation FROM devices WHERE device_key = ?1",
      [key],
      |r| r.get(0),
    )
    .optional()?
    .flatten(),
  )
}

pub(super) fn kind(db: &Connection, key: &Id) -> Result<DeviceKind> {
  Ok(if generation(db, key)?.is_some() {
    DeviceKind::RecoveryKit
  } else {
    DeviceKind::Browser
  })
}

/// Whether the device still has an enrollment that can become active.
pub(super) fn enrollment_open(db: &Connection, key: &Id, now: u64) -> Result<bool> {
  Ok(db.query_row(
    "SELECT EXISTS (SELECT 1 FROM enrollments
     WHERE recipient = ?1 AND phase IN ('protocol', 'pending') AND expires_at > ?2)",
    params![key, now],
    |r| r.get(0),
  )?)
}

pub(super) fn admit(db: &Connection, row: &Enrollment, kind: DeviceKind, now: u64) -> Result<()> {
  let kit = kind == DeviceKind::RecoveryKit;
  let mut stmt = db.prepare(
    "SELECT d.device_key, d.revocation_at FROM devices d
     WHERE d.account_id = ?1 AND (d.kit_generation IS NOT NULL) = ?2
     AND (d.state = 'active' OR (d.state = 'revocation_pending' AND d.revocation_at > ?3)
       OR (d.state = 'enrolling' AND EXISTS (SELECT 1 FROM enrollments e
           WHERE e.recipient = d.device_key AND
           (e.phase = 'active' OR (e.phase IN ('protocol', 'pending') AND e.expires_at > ?3)))))",
  )?;
  let mut keys = Vec::new();
  let mut earliest = None;
  let mut rows = stmt.query(params![row.account, kit, now])?;
  while let Some(entry) = rows.next()? {
    keys.push(PublicKey::from_bytes(entry.get(0)?)?);
    if let Some(at) = entry.get::<_, Option<u64>>(1)? {
      earliest = Some(earliest.map_or(at, |previous: u64| previous.min(at)));
    }
  }
  let key =
    PublicKey::from_bytes(row.recipient).map_err(|_| Rejection(ErrorCode::BadRequest, None))?;
  if admit_slot(
    if kit {
      SlotKind::Kit
    } else {
      SlotKind::Browser
    },
    &keys,
    key,
  )
  .is_err()
  {
    return if kit {
      Err(
        Rejection(
          ErrorCode::RateLimited,
          earliest.map(|at| at.saturating_sub(now).saturating_mul(1000)),
        )
        .into(),
      )
    } else {
      reject(ErrorCode::Conflict)
    };
  }
  Ok(())
}

pub(super) fn forms_member(
  main: &Connection,
  local: &Connection,
  row: &Enrollment,
) -> Result<bool> {
  let counterpart: Option<Id> = main
    .query_row(
      "SELECT e.pair_id FROM enrollments e JOIN devices d ON d.device_key = e.recipient
     WHERE d.device_key = ?1 AND d.state = 'enrolling' AND e.purpose <> ?2 AND e.phase = 'active'",
      params![row.recipient, purpose_name(row.purpose)],
      |r| r.get(0),
    )
    .optional()?;
  match counterpart {
    Some(pair) => Ok(!Database::pair_revoked_in(
      local,
      &row.account,
      &row.recipient,
      &pair,
    )?),
    None => Ok(false),
  }
}

pub(super) fn activate_member(db: &Connection, row: &Enrollment, now: u64) -> Result<()> {
  ensure!(
    db.execute(
      "UPDATE devices SET state = 'active' WHERE device_key = ?1 AND state = 'enrolling'",
      [row.recipient]
    )? == 1,
    "enrolling device disappeared"
  );
  if generation(db, &row.recipient)?.is_some() {
    db.execute(
      "UPDATE devices SET state = 'revocation_pending', revocation_at = ?3
       WHERE account_id = ?1 AND device_key <> ?2 AND kit_generation IS NOT NULL AND state = 'active'",
      params![row.account, row.recipient, now.saturating_add(GRACE)],
    )?;
    super::super::jobs::close_pending_kit_leases(db, row.account, now)?;
    devices_changed(db, &row.account, now)?;
  }
  Ok(())
}

pub(in crate::store) fn devices_changed(db: &Connection, account: &Id, now: u64) -> Result<()> {
  db.execute(
    "INSERT INTO devices_changed (account_id, created_at) VALUES (?1, ?2)",
    params![account, now],
  )?;
  Ok(())
}

impl Database {
  pub(super) fn check_kit_generation_scope(&self, account: Id) -> Result<()> {
    if self.scopes_closed(&[Scope {
      subject: account,
      kind: CounterKind::KitGeneration,
    }])? {
      return reject(ErrorCode::Unavailable);
    }
    Ok(())
  }

  pub(super) fn pending_kit_route(&self, key: Id, route: &EnrollmentRoute) -> Result<bool> {
    Ok(match route {
      EnrollmentRoute::Devices => true,
      EnrollmentRoute::Revoke(target) | EnrollmentRoute::CancelRevoke(target) => *target == key,
      EnrollmentRoute::Start(request, _, _) => matches!(
        request.spec,
        EnrollmentSpec::Reshare {
          new_device_kind: DeviceKind::Browser,
          ..
        }
      ),
      EnrollmentRoute::Message(
        id,
        EnrollmentMessage::ReshareContribution { .. } | EnrollmentMessage::Cancel {},
        _,
      ) => {
        let row = self.find_enrollment(id)?;
        row.initiator == key
          && row.kind == Kind::Reshare
          && kind(&self.main, &row.recipient)? == DeviceKind::Browser
      }
      _ => false,
    })
  }

  pub(in crate::store) fn expire_kit_revocations(&mut self, now: u64) -> Result<()> {
    let due = {
      let mut stmt = self.main.prepare(
        "SELECT account_id, device_key, revocation_at FROM devices
        WHERE state = 'revocation_pending' AND revocation_at <= ?1",
      )?;
      stmt
        .query_map([now], |r| {
          Ok(Tombstone {
            account: r.get(0)?,
            device: r.get(1)?,
            pair: None,
            at: r.get(2)?,
          })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for mark in due {
      if !self.repair_publish_pending(mark.account)? {
        self.revoke_due_kit(mark)?;
      }
    }
    Ok(())
  }

  pub(super) fn schedule_kit_revocation(
    &mut self,
    account: Id,
    target: Id,
    now: u64,
  ) -> Result<RevokeDeviceResponse> {
    let existing: Option<u64> = self.main.query_row(
      "SELECT revocation_at FROM devices WHERE device_key = ?1",
      [target],
      |r| r.get(0),
    )?;
    let at = existing.unwrap_or_else(|| now.saturating_add(GRACE));
    if existing.is_none() {
      self.set_kit_grace(account, target, Some(at), now)?;
    }
    Ok(RevokeDeviceResponse {
      state: DeviceState::RevocationPending,
      effective_at: at,
      revoked_pairs: Vec::new(),
    })
  }

  pub(super) fn cancel_kit_revocation(&mut self, key: Id, target: Id, now: u64) -> Result<()> {
    let owner = account(&self.main, &key)?;
    let target_owner = self
      .main
      .query_row(
        "SELECT account_id FROM devices WHERE device_key = ?1",
        [target],
        |r| r.get::<_, Id>(0),
      )
      .optional()?
      .ok_or(Rejection(ErrorCode::NotFound, None))?;
    if owner != target_owner {
      return reject(ErrorCode::Forbidden);
    }
    if kind(&self.main, &target)? != DeviceKind::RecoveryKit || self.device_revoked(&target)? {
      return reject(ErrorCode::Conflict);
    }
    self.set_kit_grace(owner, target, None, now)
  }

  fn set_kit_grace(&mut self, owner: Id, target: Id, at: Option<u64>, now: u64) -> Result<()> {
    let update = bump(&self.main, owner, CounterKind::DeviceList, Vec::new())?;
    self.tracked(&[update], |tx| write_kit_grace(tx, owner, target, at, now))?;
    if at.is_some() {
      self.prune_nonces()?;
    }
    Ok(())
  }
}

pub(in crate::store) fn write_kit_grace(
  tx: &Connection,
  owner: Id,
  target: Id,
  at: Option<u64>,
  now: u64,
) -> Result<()> {
  let (from, to) = if at.is_some() {
    ("active", "revocation_pending")
  } else {
    ("revocation_pending", "active")
  };
  if tx.execute(
    "UPDATE devices SET state = ?2, revocation_at = ?3
         WHERE device_key = ?1 AND state = ?4 AND (revocation_at IS NULL OR revocation_at > ?5)",
    params![target, to, at, from, now],
  )? == 0
  {
    return reject(ErrorCode::Conflict);
  }
  if at.is_some() {
    super::super::jobs::close_pending_kit_leases(tx, owner, now)?;
  }
  devices_changed(tx, &owner, now)
}

pub(super) fn check_source(
  main: &Connection,
  local: &Connection,
  row: &Enrollment,
  now: u64,
) -> Result<bool> {
  if row.kind != Kind::Reshare {
    return Ok(false);
  }
  if Database::device_revoked_in(local, &row.initiator)? {
    return reject(ErrorCode::EnrollmentClosed);
  }
  let (state, until, generation): (String, Option<u64>, Option<u64>) = main
    .query_row(
      "SELECT state, revocation_at, kit_generation FROM devices WHERE device_key = ?1",
      [row.initiator],
      |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .context("reshare source device missing")?;
  if state == "active" {
    return Ok(generation.is_some());
  }
  if generation.is_some()
    && state == "revocation_pending"
    && until.is_some_and(|at| now < at)
    && kind(main, &row.recipient)? == DeviceKind::Browser
  {
    return Ok(true);
  }
  reject(ErrorCode::EnrollmentClosed)
}
