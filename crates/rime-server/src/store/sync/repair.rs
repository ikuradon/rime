mod publication;

use std::collections::BTreeSet;

use anyhow::Result;
use rime_api::{
  ErrorCode, Hex32, KeyPurpose, LogRepairControl, LogRepairRange, LogRepairReply, LogRepairRound,
  LogRepairTargets, RepairEnrollment, SyncEntry, SyncHead,
};
use rime_core::{
  PublicKey,
  device::{TrustAnchor, Wire as _},
  sync::{
    RepairBoundary, RepairCheckpoint, RepairEntry, RepairRound, VerifiedRepairRange,
    check_repair_range, current_sync_rules,
  },
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde::{Deserialize, Serialize};

use super::*;
use crate::store::{
  Tombstone,
  enrollments::{bump, key_for, kits},
  push::queue_repair_start,
  random,
};
use publication::{PendingPublication, Publication, Resume, publish_operation};
pub(in crate::store) use publication::{RepairWrite, unpublished_repair_browser};

const ROUND_LIFETIME: u64 = 30 * 60;
const OWNER_COOLDOWN: u64 = 60;

struct FixedClock(u64);
impl Clock for FixedClock {
  fn now(&self) -> u64 {
    self.0
  }
}
pub(super) struct OccupiedRound {
  pub(super) round: LogRepairRound,
  pub(super) kit: Id,
  pub(super) revoked: bool,
  target_count: u64,
  displaced_kit: Option<Id>,
  begin_op: Id,
  begin_hash: Id,
}

impl OccupiedRound {
  pub(super) fn id(&self) -> Id {
    self.round.repair_id.to_bytes()
  }
}

fn occupied(main: &Connection, local: &Connection, account: Id) -> Result<Option<OccupiedRound>> {
  let raw = local
    .query_row(
      "SELECT round, kit, revoked, target_count, displaced_kit, begin_op, begin_hash
     FROM log_repair_rounds WHERE account_id = ?1 AND ended = 0 ORDER BY generation DESC LIMIT 1",
      [account],
      |row| {
        Ok((
          row.get::<_, Vec<u8>>(0)?,
          row.get(1)?,
          row.get(2)?,
          row.get(3)?,
          row.get(4)?,
          row.get(5)?,
          row.get(6)?,
        ))
      },
    )
    .optional()?;
  let Some((round, kit, revoked, target_count, displaced_kit, begin_op, begin_hash)) = raw else {
    return Ok(None);
  };
  let round: LogRepairRound = serde_json::from_slice(&round)?;
  if main.query_row(
    "SELECT EXISTS (SELECT 1 FROM log_repair_publications WHERE account_id = ?1 AND repair_id = ?2)",
    params![account, round.repair_id.to_bytes()], |row| row.get(0),
  )? {
    return Ok(None);
  }
  Ok(Some(OccupiedRound {
    round,
    kit,
    revoked,
    target_count,
    displaced_kit,
    begin_op,
    begin_hash,
  }))
}

pub(in crate::store) fn enrollment_allowed(
  main: &Connection,
  local: &Connection,
  account: Id,
  enrollment: Id,
  now: u64,
) -> Result<bool> {
  if Database::repair_publish_pending_in(local, account)? {
    return Err(rejection(ErrorCode::Unavailable).into());
  }
  let binding: Option<Id> = main.query_row(
    "SELECT log_repair_id FROM enrollments WHERE id = ?1",
    [enrollment],
    |row| row.get(0),
  )?;
  let Some(active) = occupied(main, local, account)? else {
    // Completed repair pairs become ordinary active pairs. Work from
    // cancelled or expired rounds is closed before releasing the mark.
    return Ok(
      binding.is_none()
        || main.query_row(
          "SELECT EXISTS (SELECT 1 FROM log_repair_publications
       WHERE account_id = ?1 AND repair_id = ?2)",
          params![account, binding],
          |row| row.get(0),
        )?,
    );
  };
  Ok(active.revoked && now < active.round.expires_at && binding == Some(active.id()))
}

impl Database {
  fn current_repair_kit(&self, account: Id, kit: Id, now: u64) -> Result<bool> {
    if kits::generation(&self.main, &kit)?.is_none()
      || !matches!(
        self.device(&kit, now)?,
        Device::Active | Device::RevocationPending
      )
      || key_for(&self.main, &account, KeyPurpose::User)?.is_none()
      || key_for(&self.main, &account, KeyPurpose::Signer)?.is_none()
    {
      return Ok(false);
    }
    let mut stmt = self.main.prepare(
      "SELECT pair_id FROM enrollments WHERE account_id = ?1 AND recipient = ?2 AND phase = 'active'",
    )?;
    let mut count = 0;
    for pair in stmt.query_map(params![account, kit], |row| row.get::<_, Id>(0))? {
      if !self.pair_revoked(&account, &kit, &pair?)? {
        count += 1;
      }
    }
    Ok(count == 2)
  }

  pub(super) fn check_repair_sync_actor(
    &self,
    active: &OccupiedRound,
    key: Id,
    request: &SyncRequest,
    now: u64,
  ) -> Result<()> {
    // These routes read only committed entries and their checkpoint pieces.
    let read = matches!(
      request,
      SyncRequest::Records(..) | SyncRequest::ReadPart(..) | SyncRequest::ReadWraps(..)
    );
    let account = active.round.account_id.to_bytes();
    require(now < active.round.expires_at, ErrorCode::Unavailable)?;
    let allowed = if active.kit == key {
      read || matches!(request, SyncRequest::SelfKeys)
    } else if read {
      (active.revoked
        && self.main.query_row(
          "SELECT EXISTS (SELECT 1 FROM enrollments WHERE account_id = ?1
           AND log_repair_id = ?2 AND initiator = ?3 AND recipient = ?4 AND phase <> 'closed')",
          params![account, active.id(), active.kit, key],
          |row| row.get::<_, bool>(0),
        )?)
        || self.can_read_for_cancel(active, key, now)?
    } else {
      active.revoked
        && self.repair_browser(active, key)?
        && !self.repair_publish_pending(account)?
        && matches!(
          request,
          SyncRequest::Publish(..) | SyncRequest::Part(..) | SyncRequest::Wraps(..)
        )
    };
    require(allowed, ErrorCode::Unavailable)
  }

  fn can_read_for_cancel(&self, active: &OccupiedRound, key: Id, now: u64) -> Result<bool> {
    let account = active.round.account_id.to_bytes();
    Ok(
      !self.repair_publish_pending(account)?
        && self.current_repair_kit(account, key, now)?
        && self.can_cancel_round(active, key)?,
    )
  }

  fn repair_browser(&self, active: &OccupiedRound, key: Id) -> Result<bool> {
    self
      .main
      .query_row(
        "SELECT count(DISTINCT purpose) = 2 FROM enrollments
       WHERE account_id = ?1 AND log_repair_id = ?2 AND initiator = ?3
         AND recipient = ?4 AND phase = 'active'",
        params![
          active.round.account_id.to_bytes(),
          active.id(),
          active.kit,
          key
        ],
        |row| row.get(0),
      )
      .map_err(Into::into)
  }

  pub(super) fn publish_log_repair(
    &mut self,
    session: &Session,
    active: &OccupiedRound,
    body: PublishEpoch,
    op: &Operation,
    clock: &dyn Clock,
  ) -> Result<SyncHead> {
    // Deadlines commit independently of the candidate. If this changes the
    // membership version, the kit can sign a new candidate in the same round.
    let now = clock.now();
    self.expire_kit_revocations(now)?;
    require(now < active.round.expires_at, ErrorCode::Conflict)?;
    self.check_repair_scopes(session.account)?;
    require(
      !self.repair_publish_pending(session.account)?,
      ErrorCode::Unavailable,
    )?;
    self.commit_repair_candidate(session, active, body, op, clock, None)
  }

  #[allow(
    clippy::too_many_lines,
    reason = "candidate verification and durable publication share a writer turn"
  )]
  fn commit_repair_candidate(
    &mut self,
    session: &Session,
    active: &OccupiedRound,
    body: PublishEpoch,
    op: &Operation,
    clock: &dyn Clock,
    pending: Option<Resume<'_>>,
  ) -> Result<SyncHead> {
    let now = clock.now();
    let Session { account, key, .. } = *session;
    require(
      active.revoked
        && self.repair_browser(active, key)?
        && matches!(
          self.device(&key, now)?,
          Device::RepairBrowser { pairs_ready: true }
        )
        && self.device(&active.kit, now)? == Device::Active
        && self.current_repair_kit(account, active.kit, now)?
        && !self.membership_tombstone_pending(account, now)?
        && active.round.range.rules_id == current_sync_rules().rules_id
        && body.base == active.round.range.head,
      ErrorCode::Conflict,
    )?;
    let candidate = Candidate::new(
      session,
      body.candidate.to_bytes(),
      body.epoch,
      body.member_version,
      &body.base,
    );
    candidate.check_next(&self.main)?;
    require(candidate.exists(&self.main)?, ErrorCode::Conflict)?;
    let (parts, wraps) = candidate.pieces(&self.main)?;
    let (verified, registrations) = repair_evidence(&self.main, &active.round)?;
    for device in target_keys(&verified) {
      require(self.device_revoked(&device)?, ErrorCode::Conflict)?;
    }
    let info = checkpoint_info(&body);
    let checkpoint = RepairCheckpoint {
      header: &body.checkpoint,
      info: &info,
      parts: &parts,
      wraps: &wraps,
    };
    let round = RepairRound {
      store: active.round.store.clone(),
      repair_id: active.round.repair_id.clone(),
      generation: active.round.generation,
    };
    let grant = verified
      .candidate_grant(checkpoint, &round)
      .map_err(|_| rejection(ErrorCode::Conflict))?;
    require(
      grant.grantor().to_bytes() == active.kit && grant.grantee().to_bytes() == key,
      ErrorCode::Conflict,
    )?;
    for evidence in [&grant.evidence().user, &grant.evidence().signer] {
      let bound = self.main.query_row(
        "SELECT EXISTS (SELECT 1 FROM enrollments WHERE id = ?1 AND log_repair_id = ?2
         AND account_id = ?3 AND initiator = ?4 AND recipient = ?5 AND phase = 'active')",
        params![
          evidence.enrollment_id,
          active.id(),
          account,
          active.kit,
          key
        ],
        |row| row.get(0),
      )?;
      require(bound, ErrorCode::Conflict)?;
    }
    let expired = expired_kit_keys(&self.local, active, now)?
      .into_iter()
      .map(PublicKey::from_bytes)
      .collect::<rime_core::Result<Vec<_>>>()?;
    let registry =
      SqlPublishRegistry::new(&self.main, &self.local, now).for_repair(active.kit, key);
    let anchor = verified
      .check_publish(checkpoint, &round, &expired, &registry)
      .map_err(|error| {
        rejection(match error {
          rime_core::Error::Lookup => ErrorCode::Unavailable,
          _ => ErrorCode::Conflict,
        })
      })?;
    let tags: Vec<_> = parts
      .iter()
      .flat_map(|part| part.unique_tags.iter().cloned())
      .collect();
    require(
      !has_duplicate(&tags) && taken(&self.main, account, &tags)?.is_none(),
      ErrorCode::Conflict,
    )?;
    let now = clock.now();
    if pending.is_none() {
      self.expire_kit_revocations(now)?;
      require(now < active.round.expires_at, ErrorCode::Conflict)?;
      candidate.check_next(&self.main)?;
    }
    let durable;
    let payload = if let Some(pending) = pending {
      pending.payload
    } else {
      durable = serde_json::to_vec(&PendingPublication {
        repair_id: active.id(),
        author: key,
        body: body.clone(),
        op_hash: op.body_hash,
        checked_at: now,
      })?;
      &durable
    };
    let next = head_of(&body.checkpoint);
    let updates = [
      log_update(account, &next)?,
      bump(&self.main, account, CounterKind::Membership, Vec::new())?,
      bump(&self.main, account, CounterKind::DeviceList, Vec::new())?,
    ];
    let mark = Tombstone {
      account,
      device: active.kit,
      pair: None,
      at: now,
    };
    let revocation = self.prepare_revocation(mark, None)?;
    let facts = [crate::store::audit::Fact {
      account,
      kind: "device_revoked",
      occurred_at: now,
      actor: Some(key),
      target: active.kit,
      identity: active.kit,
    }];
    let marks = [(random()?, mark)];
    let entry = SyncEntry::Checkpoint {
      header: body.checkpoint,
      checkpoint: info,
    };
    self.tracked_write(
      &updates,
      &marks,
      &facts,
      Some(RepairWrite {
        account,
        repair_id: active.id(),
        author: key,
        payload,
        releasing: pending.is_some_and(|pending| pending.releasing),
      }),
      |tx, _| {
        candidate.check_next(tx)?;
        tx.execute(
          "INSERT INTO sync_entries VALUES (?1, ?2, ?3)",
          params![account, next.seq, serde_json::to_vec(&entry)?],
        )?;
        tx.execute(
          "INSERT INTO sync_epochs VALUES (?1, ?2, ?3, ?4, ?5)",
          params![
            account,
            next.seq,
            body.epoch,
            body.member_version,
            anchor.to_bytes()?.as_slice()
          ],
        )?;
        tx.execute(
          "INSERT INTO log_repair_publications VALUES (?1, ?2, ?3, ?4)",
          params![
            account,
            active.id(),
            next.seq,
            serde_json::to_vec(&(&active.round, &registrations))?
          ],
        )?;
        candidate.promote(tx, next.seq)?;
        revocation.apply(tx, false)?;
        kits::devices_changed(tx, &account, now)?;
        finish_entry(tx, account, &next, &tags, Some(now))?;
        remember(tx, key, body.op_id.to_bytes(), op, &next)
      },
    )?;
    self.finish_revocation(&revocation)?;
    Ok(next)
  }

  pub(in crate::store) fn repair_publish_pending(&self, account: Id) -> Result<bool> {
    Self::repair_publish_pending_in(&self.local, account)
  }

  fn repair_publish_pending_in(local: &Connection, account: Id) -> Result<bool> {
    Ok(local.query_row(
      "SELECT EXISTS (SELECT 1 FROM log_repair_publish_intents WHERE account_id = ?1)",
      [account],
      |row| row.get(0),
    )?)
  }

  fn resume_repair_publication(
    &mut self,
    publication: &Publication,
    pending: PendingPublication,
    releasing: bool,
  ) -> Result<()> {
    let account = publication.account;
    let active = self
      .occupied_repair(account)?
      .ok_or_else(|| rejection(ErrorCode::Conflict))?;
    require(
      pending.repair_id == active.id() && pending.checked_at < active.round.expires_at,
      ErrorCode::Conflict,
    )?;
    self.retry_repair_intent(&publication.operation.as_slice().try_into()?)?;
    let exception = RepairWrite {
      account,
      repair_id: pending.repair_id,
      author: pending.author,
      payload: &publication.payload,
      releasing,
    };
    self
      .check_repair_scopes_with_hold_exception(account, exception.hold_exception(&self.local)?)?;
    let session = Session {
      account,
      key: pending.author,
      now: pending.checked_at,
      repair: Some(active),
    };
    let active = session
      .repair
      .as_ref()
      .ok_or_else(|| rejection(ErrorCode::Conflict))?;
    let op = publish_operation(&pending);
    self.commit_repair_candidate(
      &session,
      active,
      pending.body,
      &op,
      &FixedClock(session.now),
      Some(Resume {
        payload: &publication.payload,
        releasing,
      }),
    )?;
    Ok(())
  }

  pub(in crate::store) fn repair_blocked(&self, account: Id) -> Result<bool> {
    Ok(self.repair_publish_pending(account)? || self.occupied_repair(account)?.is_some())
  }

  pub(in crate::store) fn repair_target_count(&self, account: Id, now: u64) -> Result<Option<u64>> {
    let Some(active) = self.occupied_repair(account)? else {
      return Ok(None);
    };
    Ok(
      ((now < active.round.expires_at || self.uncommitted_repair_publication(account)?)
        && self.repair_begin_confirmed(&active)?)
      .then_some(active.target_count),
    )
  }

  pub(super) fn occupied_repair(&self, account: Id) -> Result<Option<OccupiedRound>> {
    occupied(&self.main, &self.local, account)
  }

  pub(in crate::store) fn repair_donor_status_allowed(
    &self,
    account: Id,
    key: Id,
    enrollment: Id,
    now: u64,
  ) -> Result<bool> {
    let Some(active) = self.occupied_repair(account)? else {
      return Ok(true);
    };
    self.check_repair_scopes(account)?;
    // An unrelated, nonexistent or unbound enrollment takes the same query
    // path and cannot be distinguished through the donor status endpoint.
    let bound: bool = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM enrollments WHERE id = ?1 AND account_id = ?2
       AND initiator = ?3 AND log_repair_id = ?4)",
      params![enrollment, account, key, active.id()],
      |row| row.get(0),
    )?;
    Ok(bound && active.kit == key && active.revoked && now < active.round.expires_at)
  }

  fn repair_begin_confirmed(&self, active: &OccupiedRound) -> Result<bool> {
    Ok(self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM operations WHERE device_key = ?1 AND op_id = ?2
       AND method = 'POST' AND target = '/v1/sync/log-repair' AND body_hash = ?3)",
      params![active.kit, active.begin_op, active.begin_hash],
      |row| row.get(0),
    )?)
  }

  pub(in crate::store) fn repair_enrollment_binding(
    &self,
    account: Id,
    kit: Id,
    recipient: Id,
    browser_reshare: bool,
    now: u64,
  ) -> Result<Option<Id>> {
    require(
      !self.repair_publish_pending(account)?,
      ErrorCode::Unavailable,
    )?;
    let Some(active) = self.occupied_repair(account)? else {
      return Ok(None);
    };
    self.check_repair_scopes(account)?;
    require(
      now < active.round.expires_at && active.revoked && active.kit == kit && browser_reshare,
      ErrorCode::Unavailable,
    )?;
    let (selected, foreign): (Option<Id>, bool) = self.main.query_row(
      "SELECT (SELECT recipient FROM enrollments WHERE log_repair_id = ?1 LIMIT 1),
              EXISTS (SELECT 1 FROM enrollments WHERE recipient = ?2 AND log_repair_id IS NOT ?1)",
      params![active.id(), recipient],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    require(
      !foreign && selected.is_none_or(|key| key == recipient),
      ErrorCode::Conflict,
    )?;
    Ok(Some(active.id()))
  }

  pub(in crate::store) fn expire_log_repair(&mut self, account: Id, now: u64) -> Result<()> {
    if let Some(active) = self.occupied_repair(account)?
      && now >= active.round.expires_at
      && !self.repair_publish_pending(account)?
    {
      self.close_repair(&active, now, None, None)?;
    }
    Ok(())
  }

  pub(in crate::store) fn expire_log_repairs(&mut self, now: u64) -> Result<()> {
    let accounts = self
      .local
      .prepare(
        "SELECT DISTINCT account_id FROM log_repair_rounds WHERE ended = 0 AND expires_at <= ?1",
      )?
      .query_map([now], |row| row.get::<_, Id>(0))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    for account in accounts {
      self.expire_log_repair(account, now)?;
    }
    Ok(())
  }

  fn close_repair(
    &mut self,
    active: &OccupiedRound,
    now: u64,
    cancel: Option<(Id, Id, Id)>,
    publication: Option<Id>,
  ) -> Result<()> {
    let id = active.id();
    let account = active.round.account_id.to_bytes();
    let marks = self.repair_browser_marks(active, now)?;
    self.revoke_repair_targets(&marks, active.kit, |tx| {
      tx.execute(
        "UPDATE log_repair_rounds SET ended = 1, expired = ?2,
         cancel_actor = ?3, cancel_op = ?4, cancel_hash = ?5 WHERE repair_id = ?1",
        params![
          id,
          cancel.is_none(),
          cancel.map(|ids| ids.0),
          cancel.map(|ids| ids.1),
          cancel.map(|ids| ids.2)
        ],
      )?;
      tx.execute(
        "DELETE FROM log_repair_kit_deadlines WHERE account_id = ?1",
        [account],
      )?;
      if let Some(operation) = publication {
        Self::abort_repair_intent(tx, operation)?;
        // The hold and retry count reference the publication with ON DELETE CASCADE.
        ensure!(
          tx.execute(
            "DELETE FROM log_repair_publish_intents WHERE account_id = ?1 AND operation = ?2",
            params![account, operation],
          )? == 1,
          "the repair cancellation lost its verified publication"
        );
      }
      Ok(())
    })
  }

  fn repair_browser_marks(&self, active: &OccupiedRound, now: u64) -> Result<Vec<Tombstone>> {
    let account = active.round.account_id.to_bytes();
    let id = active.id();
    Ok(
      self
        .main
        .prepare("SELECT DISTINCT recipient FROM enrollments WHERE log_repair_id = ?1")?
        .query_map([id], |row| {
          Ok(Tombstone {
            account,
            device: row.get(0)?,
            pair: None,
            at: now,
          })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?,
    )
  }

  pub(super) fn log_repair(
    &mut self,
    key: Id,
    request: LogRepairControl,
    op: &Operation,
    now: u64,
  ) -> Result<LogRepairReply> {
    require(
      self.job_protocol == JobProtocol::Shared,
      ErrorCode::Unavailable,
    )?;
    self.expire_kit_revocations(now)?;
    require(
      matches!(
        self.device(&key, now)?,
        Device::Active | Device::RevocationPending
      ),
      ErrorCode::Forbidden,
    )?;
    let account = account(&self.main, &key)?;
    let pending = self.repair_publish_pending(account)?;
    if !pending {
      self.check_repair_scopes(account)?;
      require(
        self.current_repair_kit(account, key, now)?,
        ErrorCode::Forbidden,
      )?;
      self.expire_log_repair(account, now)?;
    }
    let (request_account, op_id) = match &request {
      LogRepairControl::Begin {
        account_id, op_id, ..
      } => (account_id, op_id),
      LogRepairControl::Cancel { round, op_id } | LogRepairControl::Revoke { round, op_id, .. } => {
        (&round.account_id, op_id)
      }
    };
    require(request_account.to_bytes() == account, ErrorCode::Forbidden)?;
    let op_id = op_id.to_bytes();
    let session = Session {
      account,
      key,
      now,
      repair: None,
    };
    if pending {
      return self.held_repair_control(&session, request, op_id, op);
    }
    if let Some(reply) = previous(&self.main, key, op_id, op)? {
      return Ok(reply);
    }
    match request {
      LogRepairControl::Begin {
        repair_id,
        generation,
        range,
        replace,
        ..
      } => self.begin_repair(
        &session,
        repair_id,
        generation,
        range,
        replace.as_ref(),
        op_id,
        op,
      ),
      LogRepairControl::Revoke {
        round,
        member_version,
        authors,
        descendants,
        ..
      } => self.confirm_repair_targets(
        &session,
        &round,
        member_version,
        &(authors, descendants),
        op_id,
        op,
      ),
      LogRepairControl::Cancel { round, .. } => {
        let cancelled: bool = self.local.query_row(
          "SELECT EXISTS (SELECT 1 FROM log_repair_rounds WHERE repair_id = ?1
           AND cancel_actor = ?2 AND cancel_op = ?3 AND cancel_hash = ?4)",
          params![round.repair_id.to_bytes(), key, op_id, op.body_hash],
          |row| row.get(0),
        )?;
        if cancelled {
          self.retry_tombstones()?;
        } else {
          let active = self.require_round(account, &round)?;
          self.check_cancel_kit(&session, &active)?;
          self.close_repair(&active, now, Some((key, op_id, op.body_hash)), None)?;
        }
        let reply = LogRepairReply::Cancelled {};
        remember(&self.main, key, op_id, op, &reply)?;
        Ok(reply)
      }
    }
  }

  fn held_repair(&self, account: Id) -> Result<(OccupiedRound, Id)> {
    let active = self
      .occupied_repair(account)?
      .ok_or_else(|| rejection(ErrorCode::Unavailable))?;
    let operation = self
      .cancellable_repair_publication(account, &active.round)?
      .ok_or_else(|| rejection(ErrorCode::Unavailable))?;
    Ok((active, operation))
  }

  pub(super) fn check_held_repair_reader(&self, account: Id, key: Id, now: u64) -> Result<()> {
    let (active, _) = self.held_repair(account)?;
    require(
      self.current_repair_kit(account, key, now)?,
      ErrorCode::Unavailable,
    )?;
    self.check_cancel_kit(
      &Session {
        account,
        key,
        now,
        repair: None,
      },
      &active,
    )
  }

  fn held_repair_control(
    &mut self,
    session: &Session,
    request: LogRepairControl,
    op_id: Id,
    op: &Operation,
  ) -> Result<LogRepairReply> {
    let Session {
      account, key, now, ..
    } = *session;
    require(
      matches!(
        request,
        LogRepairControl::Cancel { .. } | LogRepairControl::Begin { replace: None, .. }
      ),
      ErrorCode::Unavailable,
    )?;
    let (active, publication) = self.held_repair(account)?;
    require(
      self.current_repair_kit(account, key, now)?,
      ErrorCode::Forbidden,
    )?;
    // A saved response belongs to the authenticated request, even across rounds.
    if let Some(reply) = previous(&self.main, key, op_id, op)? {
      return Ok(reply);
    }
    self.check_cancel_kit(session, &active)?;
    let reply = match request {
      LogRepairControl::Begin {
        repair_id, range, ..
      } => {
        require(
          repair_id.to_bytes() != active.id()
            && range.rules_id == current_sync_rules().rules_id
            && range.head == active.round.range.head,
          ErrorCode::Conflict,
        )?;
        self.repair_discovery_reply(&active, now)?
      }
      LogRepairControl::Cancel { round, .. } => {
        require(active.round == round, ErrorCode::Conflict)?;
        self.close_repair(
          &active,
          now,
          Some((key, op_id, op.body_hash)),
          Some(publication),
        )?;
        LogRepairReply::Cancelled {}
      }
      LogRepairControl::Revoke { .. } => unreachable!(),
    };
    remember(&self.main, key, op_id, op, &reply)?;
    Ok(reply)
  }

  pub(in crate::store) fn check_repair_scopes(&self, account: Id) -> Result<()> {
    self.check_repair_scopes_with_hold_exception(account, None)
  }

  pub(in crate::store) fn check_repair_device_list(&self, account: Id) -> Result<()> {
    if self.repair_publish_pending(account)? {
      require(
        self.uncommitted_repair_publication(account)?,
        ErrorCode::Unavailable,
      )?;
    }
    self.check_repair_scopes_with_hold_exception(account, Some(account))
  }

  fn check_repair_scopes_with_hold_exception(
    &self,
    account: Id,
    except_hold: Option<Id>,
  ) -> Result<()> {
    require(
      !self.safe_mode
        && !Self::scopes_closed_except_hold(
          &self.local,
          &[
            scope(account, CounterKind::Account),
            scope(account, CounterKind::Membership),
            scope(account, CounterKind::LogHead),
            scope(account, CounterKind::Ownership),
            scope(account, CounterKind::DeviceList),
          ],
          except_hold,
        )?,
      ErrorCode::Unavailable,
    )
  }

  fn check_cancel_kit(&self, session: &Session, active: &OccupiedRound) -> Result<()> {
    require(
      self.can_cancel_round(active, session.key)?,
      ErrorCode::Forbidden,
    )
  }

  fn can_cancel_round(&self, active: &OccupiedRound, key: Id) -> Result<bool> {
    if active.displaced_kit == Some(key) {
      return Ok(false);
    }
    let (verified, _) = repair_evidence(&self.main, &active.round)?;
    Ok(verified.is_repair_kit(PublicKey::from_bytes(key)?))
  }

  pub(super) fn require_round(&self, account: Id, round: &LogRepairRound) -> Result<OccupiedRound> {
    let active = self
      .occupied_repair(account)?
      .ok_or_else(|| rejection(ErrorCode::Conflict))?;
    require(active.round == *round, ErrorCode::Conflict)?;
    Ok(active)
  }

  #[allow(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "compare the old and new rounds before taking the same writer commit"
  )]
  fn begin_repair(
    &mut self,
    session: &Session,
    repair_id: Hex32,
    generation: u64,
    range: LogRepairRange,
    replace: Option<&LogRepairRound>,
    op_id: Id,
    op: &Operation,
  ) -> Result<LogRepairReply> {
    let Session {
      account, key, now, ..
    } = *session;
    require(
      range.rules_id == current_sync_rules().rules_id && head(&self.main, account)? == range.head,
      ErrorCode::Conflict,
    )?;
    let prior = self.occupied_repair(account)?;
    if let Some(active) = &prior {
      if active.id() == repair_id.to_bytes() {
        require(
          active.kit == key && active.begin_op == op_id && active.begin_hash == op.body_hash,
          ErrorCode::Conflict,
        )?;
        let (_, registrations) = repair_evidence(&self.main, &active.round)?;
        return self.finish_begin(session, active, registrations, op);
      }
      self.check_cancel_kit(session, active)?;
      if replace.is_none() {
        // An eligible kit can discover the pinned evidence through begin,
        // including the round to sign for an explicit cancellation.
        let reply = self.repair_discovery_reply(active, now)?;
        remember(&self.main, key, op_id, op, &reply)?;
        return Ok(reply);
      }
      require(replace == Some(&active.round), ErrorCode::Conflict)?;
    } else {
      require(replace.is_none(), ErrorCode::Conflict)?;
    }
    let (last, cooling_down): (u64, bool) = self.local.query_row(
      "SELECT coalesce(max(generation), 0),
              coalesce(max(kit = ?2 AND expires_at <= ?3 AND expires_at > ?4 AND expired = 1), 0)
       FROM log_repair_rounds WHERE account_id = ?1",
      params![account, key, now, now.saturating_sub(OWNER_COOLDOWN)],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    require(!cooling_down, ErrorCode::Conflict)?;
    let round = LogRepairRound {
      store: Hex32::from_bytes(&self.id),
      account_id: Hex32::from_bytes(&account),
      repair_id,
      generation,
      expires_at: now.saturating_add(ROUND_LIFETIME),
      range,
      registration_version: member_version(&self.main, account)?,
    };
    let (verified, registrations) = repair_evidence(&self.main, &round)?;
    require(
      verified.is_repair_kit(PublicKey::from_bytes(key)?),
      ErrorCode::Forbidden,
    )?;
    let Some(next_generation) = last.checked_add(1) else {
      return Err(rejection(ErrorCode::Conflict).into());
    };
    if next_generation != generation {
      let reply = LogRepairReply::Available {
        generation: next_generation,
      };
      remember(&self.main, key, op_id, op, &reply)?;
      return Ok(reply);
    }
    let active = OccupiedRound {
      round,
      kit: key,
      revoked: false,
      target_count: target_keys(&verified).len().try_into()?,
      displaced_kit: prior.as_ref().map(|old| old.kit).filter(|old| *old != key),
      begin_op: op_id,
      begin_hash: op.body_hash,
    };
    require(
      !self.local.query_row(
        "SELECT EXISTS (SELECT 1 FROM log_repair_rounds WHERE repair_id = ?1)",
        [active.id()],
        |row| row.get(0),
      )?,
      ErrorCode::Conflict,
    )?;
    let marks = match prior.as_ref() {
      Some(old) => self.repair_browser_marks(old, now)?,
      None => Vec::new(),
    };
    self.revoke_repair_targets(&marks, key, |tx| {
      tx.execute(
        "DELETE FROM log_repair_kit_deadlines WHERE account_id = ?1",
        [account],
      )?;
      if let Some(old) = &prior {
        tx.execute(
          "UPDATE log_repair_rounds SET ended = 1 WHERE repair_id = ?1",
          [old.id()],
        )?;
      }
      tx.execute(
        "INSERT INTO log_repair_rounds (account_id, generation, repair_id, kit, expires_at,
         target_count, displaced_kit, begin_op, begin_hash, round)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
          account,
          generation,
          active.id(),
          key,
          active.round.expires_at,
          active.target_count,
          active.displaced_kit,
          op_id,
          op.body_hash,
          serde_json::to_vec(&active.round)?
        ],
      )?;
      Ok(())
    })?;
    self.finish_begin(session, &active, registrations, op)
  }

  fn repair_discovery_reply(&self, active: &OccupiedRound, now: u64) -> Result<LogRepairReply> {
    require(self.repair_begin_confirmed(active)?, ErrorCode::Unavailable)?;
    let (_, registrations) = repair_evidence(&self.main, &active.round)?;
    self.begin_reply(active, registrations, now)
  }

  fn begin_reply(
    &self,
    active: &OccupiedRound,
    registrations: Vec<RepairEnrollment>,
    now: u64,
  ) -> Result<LogRepairReply> {
    let account = active.round.account_id.to_bytes();
    Ok(LogRepairReply::Begun {
      round: active.round.clone(),
      kit: Hex32::from_bytes(&active.kit),
      registrations,
      member_version: member_version(&self.main, account)?,
      expired_kits: expired_kit_keys(&self.local, active, now)?
        .iter()
        .map(Hex32::from_bytes)
        .collect(),
      repair_target_count: active.target_count,
    })
  }

  fn finish_begin(
    &mut self,
    session: &Session,
    active: &OccupiedRound,
    registrations: Vec<RepairEnrollment>,
    op: &Operation,
  ) -> Result<LogRepairReply> {
    let Session {
      account, key, now, ..
    } = *session;
    let snapshots = self.repair_push_snapshots(account, now)?;
    let reply = self.begin_reply(active, registrations, now)?;
    let write = |tx: &Connection| {
      crate::store::jobs::close_repair_jobs(tx, account, now)?;
      queue_repair_start(tx, account, active.target_count, now, &snapshots)?;
      remember(tx, key, active.begin_op, op, &reply)
    };
    if self.device(&key, now)? == Device::RevocationPending {
      let update = bump(&self.main, account, CounterKind::DeviceList, Vec::new())?;
      self.tracked(&[update], |tx| {
        kits::write_kit_grace(tx, account, key, None, now)?;
        write(tx)
      })?;
    } else {
      let tx = self.main.transaction()?;
      write(&tx)?;
      tx.commit()?;
    }
    Ok(reply)
  }

  #[allow(clippy::too_many_arguments)]
  fn confirm_repair_targets(
    &mut self,
    session: &Session,
    round: &LogRepairRound,
    expected_version: u64,
    commitments: &(LogRepairTargets, LogRepairTargets),
    op_id: Id,
    op: &Operation,
  ) -> Result<LogRepairReply> {
    let Session {
      account, key, now, ..
    } = *session;
    let active = self.require_round(account, round)?;
    require(
      active.kit == key && self.device(&key, now)? == Device::Active,
      ErrorCode::Forbidden,
    )?;
    require(
      round.range.rules_id == current_sync_rules().rules_id
        && head(&self.main, account)? == round.range.head,
      ErrorCode::Conflict,
    )?;
    require(self.repair_begin_confirmed(&active)?, ErrorCode::Conflict)?;
    let (verified, _) = repair_evidence(&self.main, round)?;
    require(
      verified.is_repair_kit(PublicKey::from_bytes(key)?)
        && verified.target_commitments()? == *commitments,
      ErrorCode::Conflict,
    )?;
    if active.revoked {
      require(
        self.local.query_row(
          "SELECT revoke_op = ?2 AND revoke_hash = ?3 FROM log_repair_rounds WHERE repair_id = ?1",
          params![active.id(), op_id, op.body_hash],
          |row| row.get(0),
        )?,
        ErrorCode::Conflict,
      )?;
      self.retry_tombstones()?;
    } else {
      require(
        member_version(&self.main, account)? == expected_version,
        ErrorCode::Conflict,
      )?;
      let marks = target_keys(&verified)
        .into_iter()
        .map(|device| Tombstone {
          account,
          device,
          pair: None,
          at: now,
        })
        .collect::<Vec<_>>();
      for mark in &marks {
        require(
          super::account(&self.main, &mark.device)? == account,
          ErrorCode::Conflict,
        )?;
      }
      self.revoke_repair_targets(&marks, key, |tx| {
        tx.execute(
          "UPDATE log_repair_rounds SET revoked = 1, revoke_op = ?2, revoke_hash = ?3
           WHERE repair_id = ?1",
          params![active.id(), op_id, op.body_hash],
        )?;
        Ok(())
      })?;
    }
    let reply = LogRepairReply::Revoked {
      member_version: member_version(&self.main, account)?,
    };
    remember(&self.main, key, op_id, op, &reply)?;
    Ok(reply)
  }
}

fn expired_kit_keys(local: &Connection, active: &OccupiedRound, now: u64) -> Result<Vec<Id>> {
  let mut stmt = local.prepare(
    "SELECT device_key FROM log_repair_kit_deadlines WHERE account_id = ?1
     AND expired_at >= ?2 AND expired_at <= ?3 ORDER BY device_key",
  )?;
  Ok(
    stmt
      .query_map(
        params![
          active.round.account_id.to_bytes(),
          active.round.expires_at - ROUND_LIFETIME,
          now
        ],
        |row| row.get(0),
      )?
      .collect::<rusqlite::Result<Vec<_>>>()?,
  )
}

pub(super) fn target_keys(verified: &VerifiedRepairRange) -> BTreeSet<Id> {
  verified
    .authors()
    .chain(verified.descendants())
    .map(|key| key.to_bytes())
    .collect()
}

pub(super) fn member_version(db: &Connection, account: Id) -> Result<u64> {
  Ok(counter(db, scope(account, CounterKind::Membership))?.try_into()?)
}

fn registrations(db: &Connection, round: &LogRepairRound) -> Result<Vec<RepairEnrollment>> {
  let account = round.account_id.to_bytes();
  // Pair activation and member formation are separate. Only an activation
  // without evidence at the migration boundary can make a legacy range ambiguous.
  let legacy = db.query_row(
    "SELECT EXISTS (
      SELECT 1 FROM enrollments e JOIN devices d ON d.device_key = e.recipient
      WHERE e.account_id = ?1 AND e.kind = 'reshare' AND e.log_repair_id IS NULL
        AND e.activation_seq IS NULL AND e.member_activation_seq IS NULL
        AND (e.phase = 'active' OR e.revoked_share IS NOT NULL)
        AND d.state IN ('active', 'revocation_pending', 'revoked')
        AND EXISTS (
          SELECT 1 FROM log_repair_evidence_floor WHERE account_id = ?1 AND seq BETWEEN ?2 AND ?3
        )
    )",
    params![account, round.range.failed.seq, round.range.head.seq],
    |row| row.get::<_, bool>(0),
  )?;
  require(!legacy, ErrorCode::Conflict)?;
  let mut stmt = db.prepare(
    "SELECT id, purpose, initiator, recipient, member_activation_seq, member_activation_hash,
            member_activation_version FROM enrollments e
     WHERE account_id = ?1 AND kind = 'reshare' AND member_activation_seq BETWEEN ?2 AND ?4
       AND member_activation_version <= ?3 AND (
         log_repair_id IS NULL OR EXISTS (
           SELECT 1 FROM log_repair_publications p WHERE p.account_id = e.account_id
             AND p.repair_id = e.log_repair_id AND p.seq <= ?4
         )
       )
     ORDER BY member_activation_seq, member_activation_version, id",
  )?;
  Ok(
    stmt
      .query_map(
        params![
          account,
          round.range.failed.seq,
          round.registration_version,
          round.range.head.seq
        ],
        |row| {
          Ok(RepairEnrollment {
            account_id: round.account_id.clone(),
            enrollment_id: Hex32::from_bytes(&row.get::<_, Id>(0)?),
            purpose: if row.get_ref(1)?.as_str()? == "user" {
              KeyPurpose::User
            } else {
              KeyPurpose::Signer
            },
            initiator: Hex32::from_bytes(&row.get::<_, Id>(2)?),
            recipient: Hex32::from_bytes(&row.get::<_, Id>(3)?),
            head: SyncHead {
              seq: row.get(4)?,
              hash: Hex32::from_bytes(&row.get::<_, Id>(5)?),
            },
            member_version: row.get(6)?,
          })
        },
      )?
      .collect::<rusqlite::Result<Vec<_>>>()?,
  )
}

pub(super) fn repair_evidence(
  db: &Connection,
  round: &LogRepairRound,
) -> Result<(VerifiedRepairRange, Vec<RepairEnrollment>)> {
  let registrations = registrations(db, round)?;
  let verified = verify_range(db, round, &registrations)?;
  Ok((verified, registrations))
}

pub(super) fn verify_range(
  db: &Connection,
  round: &LogRepairRound,
  registrations: &[RepairEnrollment],
) -> Result<VerifiedRepairRange> {
  let account = round.account_id.to_bytes();
  let previous = &round.range.previous;
  let saved: Option<Vec<u8>> = db.query_row(
    "SELECT anchor FROM sync_epochs WHERE account_id = ?1 AND seq <= ?2 ORDER BY seq DESC LIMIT 1",
    params![account, previous.seq], |row| row.get(0),
  ).optional()?;
  let mut anchor = match saved {
    Some(saved) => TrustAnchor::from_bytes(&saved)?,
    None => first_anchor(db, account)?,
  };
  let prefix = read_many(
    db,
    "SELECT entry FROM sync_entries WHERE account_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq",
    params![account, anchor.head().seq, previous.seq],
  )?;
  let members = anchor
    .publishers()
    .iter()
    .chain(anchor.recoverers())
    .copied()
    .collect::<Vec<_>>();
  for entry in prefix {
    let SyncEntry::Record { record } = entry else {
      return Err(rejection(ErrorCode::Conflict).into());
    };
    require(
      ciphertext_hash(&record.ciphertext)? == record.header.ciphertext_hash.to_bytes(),
      ErrorCode::Conflict,
    )?;
    anchor = anchor.extend(&[record.header], Some(&members))?;
  }
  require(
    anchor.account() == account && *anchor.head() == *previous,
    ErrorCode::Conflict,
  )?;
  let entries: Vec<SyncEntry> = read_many(
    db,
    "SELECT entry FROM sync_entries WHERE account_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq",
    params![account, previous.seq, round.range.head.seq],
  )?;
  let pieces = entries
    .iter()
    .map(|entry| match entry {
      SyncEntry::Record { .. } => Ok(None),
      SyncEntry::Checkpoint { header, .. } => {
        let seq = sql_seq(header.seq)?;
        Ok(Some((
          read_many(
            db,
            "SELECT body FROM sync_parts WHERE account_id = ?1 AND seq = ?2 ORDER BY part_index",
            params![account, seq],
          )?,
          checkpoint_wraps(db, account, seq)?,
        )))
      }
    })
    .collect::<Result<Vec<_>>>()?;
  let evidence = entries
    .iter()
    .zip(&pieces)
    .map(|(entry, pieces)| match (entry, pieces) {
      (SyncEntry::Record { record }, _) => RepairEntry::Record(record),
      (SyncEntry::Checkpoint { header, checkpoint }, Some((parts, wraps))) => {
        RepairEntry::Checkpoint(RepairCheckpoint {
          header,
          info: checkpoint,
          parts,
          wraps,
        })
      }
      _ => unreachable!(),
    })
    .collect::<Vec<_>>();
  check_repair_range(
    &anchor,
    &RepairBoundary {
      failed: round.range.failed.clone(),
      head: round.range.head.clone(),
      registration_version: round.registration_version,
    },
    &evidence,
    registrations,
  )
  .map_err(|_| rejection(ErrorCode::Conflict).into())
}

#[cfg(test)]
mod registration_tests {
  use super::*;

  #[allow(clippy::unwrap_used, reason = "synthetic registry fixture")]
  fn partial_registration_fixture() -> (Connection, LogRepairRound) {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
      "CREATE TABLE devices (device_key BLOB, state TEXT);
       CREATE TABLE enrollments (
         account_id BLOB, id BLOB, purpose TEXT, initiator BLOB, recipient BLOB,
         kind TEXT, phase TEXT, revoked_share BLOB, log_repair_id BLOB,
         activation_seq INTEGER, member_activation_seq INTEGER, member_activation_hash BLOB,
         member_activation_version INTEGER
       );
       CREATE TABLE log_repair_evidence_floor (account_id BLOB, seq INTEGER);
       CREATE TABLE log_repair_publications (account_id BLOB, repair_id BLOB, seq INTEGER);
       INSERT INTO devices VALUES (zeroblob(32), 'revoked');
       INSERT INTO enrollments VALUES (
         zeroblob(32), zeroblob(32), 'user', zeroblob(32), zeroblob(32),
         'reshare', 'closed', X'01', NULL, 2, NULL, NULL, NULL
       );",
    )
    .unwrap();
    let zero = Hex32::from_bytes(&[0; 32]);
    let head = |seq| SyncHead {
      seq,
      hash: zero.clone(),
    };
    let round = LogRepairRound {
      store: zero.clone(),
      account_id: zero.clone(),
      repair_id: zero.clone(),
      generation: 1,
      expires_at: 0,
      registration_version: 3,
      range: LogRepairRange {
        rules_id: zero.clone(),
        previous: head(1),
        failed: head(2),
        head: head(3),
      },
    };
    (db, round)
  }

  #[test]
  #[allow(clippy::unwrap_used, reason = "synthetic registry fixture")]
  fn recorded_pair_activation_without_membership_is_not_legacy() {
    let (db, round) = partial_registration_fixture();
    assert_eq!(
      registrations(&db, &round).unwrap(),
      [] as [RepairEnrollment; 0]
    );
    db.execute_batch(
      "UPDATE enrollments SET activation_seq = NULL;
       INSERT INTO log_repair_evidence_floor VALUES (zeroblob(32), 4);",
    )
    .unwrap();
    assert_eq!(
      registrations(&db, &round).unwrap(),
      [] as [RepairEnrollment; 0]
    );
    db.execute("UPDATE log_repair_evidence_floor SET seq = 3", [])
      .unwrap();
    assert!(registrations(&db, &round).is_err());
  }

  #[test]
  #[allow(clippy::unwrap_used, reason = "synthetic registry fixture")]
  fn recorded_pair_activation_within_migration_range_is_not_legacy() {
    let (db, round) = partial_registration_fixture();
    db.execute(
      "INSERT INTO log_repair_evidence_floor VALUES (zeroblob(32), ?1)",
      [round.range.head.seq],
    )
    .unwrap();
    assert_eq!(
      registrations(&db, &round).unwrap(),
      [] as [RepairEnrollment; 0]
    );
  }
}
