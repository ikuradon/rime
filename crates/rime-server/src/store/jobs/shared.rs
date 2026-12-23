//! Shared job protocol, scoped to the serialized store writer.

use std::sync::Arc;

use anyhow::{bail, ensure};
use rime_api::{Hex32, JobStepReply, SyncHead};
use rusqlite::{Connection, OptionalExtension as _, params};

use crate::{
  config::JobProtocol,
  store::{
    LegacyJobsPending, SystemClock, enrollments::counter, record_commit, storage::mark_intent, sync,
  },
};

use super::{
  Clock, CounterKind, Database, Id, JobAccess, JobError, JobResult, JobRow, LeaseRow, Nip46Request,
  Scope, Store, drop_rounds, random,
};

#[derive(Clone, Copy, PartialEq, Eq)]
struct Binding {
  digest: Id,
  owner: Id,
  operation: Id,
}

#[derive(PartialEq, Eq)]
pub(super) struct JobAuthorization {
  id: Id,
  head: SyncHead,
  member_version: u64,
  valid_before: Option<u64>,
}

impl Store {
  pub(crate) async fn bind_job_request(
    &self,
    access: JobAccess,
    key: Id,
    digest: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobStepReply> {
    self
      .job_work(clock, move |db, now| {
        db.bind_job_request(&access, key, digest, now)
      })
      .await
  }

  pub(crate) async fn authorize_job(
    &self,
    access: JobAccess,
    head: SyncHead,
    member_version: u64,
    valid_before: Option<u64>,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobStepReply> {
    self
      .job_work(clock, move |db, now| {
        let (job, lease) = db.current_lease(&access, now)?;
        if !job.shared
          || (job.outbound_device.is_none() && db.lease_binding(&job, lease)?.is_none())
        {
          return Err(JobError::Conflict);
        }
        db.check_authorization_head(&job, &head, member_version, valid_before, now)?;
        // current_lease already checked the fence for this lease ID. Keep the
        // row for an exact outbound replay so an in-flight T2 can still use it.
        let authorization_id: Id = random()?;
        db.main.execute(
          "INSERT INTO job_authorizations
           (job_id, lease_id, head_seq, head_hash, member_version, valid_before, authorization_id)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (job_id) DO UPDATE SET lease_id = excluded.lease_id,
           head_seq = excluded.head_seq, head_hash = excluded.head_hash,
           member_version = excluded.member_version, valid_before = excluded.valid_before,
           authorization_id = excluded.authorization_id
         WHERE NOT (?8 AND job_authorizations.lease_id = excluded.lease_id
           AND job_authorizations.head_seq = excluded.head_seq
           AND job_authorizations.head_hash = excluded.head_hash
           AND job_authorizations.member_version = excluded.member_version
           AND job_authorizations.valid_before IS excluded.valid_before)",
          params![
            job.id,
            lease.id,
            head.seq,
            head.hash.to_bytes(),
            member_version,
            valid_before,
            authorization_id,
            job.outbound_device.is_some(),
          ],
        )?;
        Ok(JobStepReply::Authorized {})
      })
      .await
  }
}

impl Database {
  pub(in crate::store) fn check_job_protocol(&self) -> anyhow::Result<()> {
    let irreversible_local: bool = self.local.query_row(
      "SELECT EXISTS (SELECT 1 FROM shared_job_accounts)
           OR EXISTS (SELECT 1 FROM shared_log_intents)
           OR EXISTS (SELECT 1 FROM job_binding_intents)",
      [],
      |row| row.get(0),
    )?;
    let irreversible_main: bool = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM shared_job_accounts)
           OR EXISTS (SELECT 1 FROM job_request_bindings)",
      [],
      |row| row.get(0),
    )?;
    let now = SystemClock.now();
    if self.job_protocol == JobProtocol::Legacy {
      ensure!(
        !irreversible_local && !irreversible_main,
        "legacy job protocol refused: shared state exists"
      );
      let undrained: bool = self.main.query_row(
        "SELECT EXISTS (SELECT 1 FROM jobs WHERE shared AND closed_at IS NULL)
             OR EXISTS (SELECT 1 FROM job_outbox WHERE expires_at > ?1 AND event_id IN
               (SELECT response_id FROM jobs WHERE shared))",
        [now],
        |row| row.get(0),
      )?;
      ensure!(
        !undrained,
        "legacy job protocol refused: shared work is pending"
      );
    } else {
      let (count, latest_deadline): (u64, Option<u64>) = self.main.query_row(
        "SELECT COUNT(*), MAX(deadline) FROM jobs
         WHERE NOT shared AND closed_at IS NULL AND deadline > ?1",
        params![now],
        |row| Ok((row.get(0)?, row.get(1)?)),
      )?;
      if let Some(latest_deadline) = latest_deadline {
        bail!(LegacyJobsPending {
          count,
          latest_deadline,
        });
      }
    }
    Ok(())
  }

  pub(in crate::store) fn bind_job_request(
    &mut self,
    access: &JobAccess,
    key: Id,
    digest: Id,
    now: u64,
  ) -> JobResult<JobStepReply> {
    self.check_job_device(access.account, access.device, now)?;
    let job = JobRow::load(&self.main, access.job, access.account)?;
    self.check_job_journal(&job)?;
    if !job.shared || job.outbound_device.is_some() {
      return Err(JobError::Invalid);
    }
    if let Some((device, fence, previous_key, previous_digest, owner, replay)) = self
      .main
      .query_row(
        "SELECT device_key, fence, request_key, request_digest, owner_job_id, replay_event_id
       FROM job_binding_replies WHERE job_id = ?1 AND lease_id = ?2",
        params![job.id, access.lease.lease_id.to_bytes()],
        |row| {
          Ok((
            row.get::<_, Id>(0)?,
            row.get::<_, u64>(1)?,
            row.get::<_, Id>(2)?,
            row.get::<_, Id>(3)?,
            row.get::<_, Id>(4)?,
            row.get::<_, Option<Id>>(5)?,
          ))
        },
      )
      .optional()?
      && device == access.device
      && fence == access.lease.fence
    {
      if previous_key != key || previous_digest != digest {
        return Err(JobError::Conflict);
      }
      self.read_binding(&job, key)?.ok_or(JobError::Unavailable)?;
      return Ok(bound(owner, replay));
    }

    let (job, lease) = self.current_lease(access, now)?;
    let other_key = self
      .main
      .query_row(
        "SELECT request_key FROM job_binding_replies WHERE job_id = ?1 LIMIT 1",
        [job.id],
        |row| row.get::<_, Id>(0),
      )
      .optional()?;
    if other_key.is_some_and(|other| other != key) {
      return Err(JobError::Conflict);
    }
    let Some(binding) = self.read_binding(&job, key)? else {
      let operation = random()?;
      let tx = self.local.transaction()?;
      tx.execute(
        "INSERT OR IGNORE INTO shared_job_accounts VALUES (?1)",
        [job.account],
      )?;
      tx.execute(
        "INSERT INTO job_binding_intents VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
          job.account,
          job.signer,
          job.client,
          key,
          digest,
          job.id,
          operation
        ],
      )?;
      mark_intent(&tx, operation)?;
      tx.commit()?;
      #[cfg(test)]
      self.at("job_binding_intent_committed");
      let tx = self.main.transaction()?;
      tx.execute(
        "INSERT INTO job_request_bindings VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
          job.account,
          job.signer,
          job.client,
          key,
          digest,
          job.id,
          operation
        ],
      )?;
      save_binding_reply(&tx, &job, lease, key, digest, job.id, None)?;
      let seq = record_commit(&tx, &operation)?;
      tx.commit()?;
      self.advance_job_ratchet(seq)?;
      return Ok(bound(job.id, None));
    };
    if binding.digest != digest {
      if binding.owner != job.id {
        self.end_job_lease(&job, "cancelled", now)?;
      }
      return Err(JobError::Conflict);
    }
    if binding.owner == job.id {
      save_binding_reply(&self.main, &job, lease, key, digest, job.id, None)?;
      return Ok(bound(job.id, None));
    }
    self.bind_follower(&job, lease, key, binding, now)
  }

  fn bind_follower(
    &mut self,
    job: &JobRow,
    lease: LeaseRow,
    key: Id,
    binding: Binding,
    now: u64,
  ) -> JobResult<JobStepReply> {
    let owner = match JobRow::load(&self.main, binding.owner, job.account) {
      Ok(owner) => Some(owner),
      Err(JobError::NotFound) => None,
      Err(error) => return Err(error),
    };
    let mut replay = None;
    if let Some(owner) = &owner {
      self.check_job_journal(owner)?;
      if let Some(event) = owner.response
        && self.job_response(job.account, event, now)?.is_some()
      {
        replay = Some(event);
      }
    }
    let tx = self.main.transaction()?;
    if let Some(owner) = &owner
      && (!owner.closed(now) || owner.approval_fence.is_some())
    {
      merge_follower_relays(&tx, job, owner)?;
    }
    save_binding_reply(&tx, job, lease, key, binding.digest, binding.owner, replay)?;
    if replay.is_none() {
      drop_rounds(&tx, &lease.id)?;
      super::clear_lease(&tx, job.id, "cancelled", Some(now))?;
    }
    tx.commit()?;
    if replay.is_none() {
      self.prune_job_nonces(lease.id)?;
    }
    Ok(bound(binding.owner, replay))
  }

  fn read_binding(&self, job: &JobRow, key: Id) -> JobResult<Option<Binding>> {
    let read = |db: &Connection, sql| {
      db.query_row(
        sql,
        params![job.account, job.signer, job.client, key],
        |row| {
          Ok(Binding {
            digest: row.get(0)?,
            owner: row.get(1)?,
            operation: row.get(2)?,
          })
        },
      )
      .optional()
    };
    let local = read(
      &self.local,
      "SELECT request_digest, owner_job_id, operation FROM job_binding_intents
       WHERE account_id = ?1 AND signer_key = ?2 AND client_key = ?3 AND request_key = ?4",
    )?;
    let main = read(
      &self.main,
      "SELECT request_digest, owner_job_id, operation FROM job_request_bindings
       WHERE account_id = ?1 AND signer_key = ?2 AND client_key = ?3 AND request_key = ?4",
    )?;
    if local != main {
      return Err(JobError::Unavailable);
    }
    if let Some(binding) = main
      && !applied(&self.main, binding.operation)?
    {
      return Err(JobError::Unavailable);
    }
    Ok(main)
  }

  fn lease_binding(
    &self,
    job: &JobRow,
    lease: LeaseRow,
  ) -> JobResult<Option<(Id, Id, Option<Id>)>> {
    self
      .main
      .query_row(
        "SELECT request_key, owner_job_id, replay_event_id FROM job_binding_replies
       WHERE job_id = ?1 AND lease_id = ?2 AND fence = ?3 AND device_key = ?4",
        params![job.id, lease.id, job.fence, lease.device],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
      )
      .optional()
      .map_err(Into::into)
  }

  pub(super) fn is_job_follower(&self, job: &JobRow, lease: LeaseRow) -> JobResult<bool> {
    Ok(
      job.shared
        && self
          .lease_binding(job, lease)?
          .is_some_and(|(_, owner, _)| owner != job.id),
    )
  }

  pub(super) fn check_job_owner(&self, job: &JobRow, lease: LeaseRow) -> JobResult<()> {
    if job.shared && job.outbound_device.is_none() {
      let (key, owner, _) = self.lease_binding(job, lease)?.ok_or(JobError::Conflict)?;
      if owner != job.id
        || self
          .read_binding(job, key)?
          .is_none_or(|binding| binding.owner != owner)
      {
        return Err(JobError::Conflict);
      }
    }
    Ok(())
  }

  pub(super) fn check_approval_owner(&self, job: &JobRow) -> JobResult<()> {
    let key = self
      .main
      .query_row(
        "SELECT request_key FROM job_request_bindings WHERE owner_job_id = ?1",
        [job.id],
        |row| row.get::<_, Id>(0),
      )
      .optional()?
      .ok_or(JobError::Unavailable)?;
    if self
      .read_binding(job, key)?
      .is_none_or(|binding| binding.owner != job.id)
    {
      return Err(JobError::Unavailable);
    }
    Ok(())
  }

  pub(super) fn check_job_republish(
    &self,
    job: &JobRow,
    lease: LeaseRow,
    event: Id,
    now: u64,
  ) -> JobResult<bool> {
    if !job.shared {
      return Ok(false);
    }
    let (key, owner, replay) = self.lease_binding(job, lease)?.ok_or(JobError::Conflict)?;
    let binding = self.read_binding(job, key)?.ok_or(JobError::Conflict)?;
    if owner != binding.owner {
      return Err(JobError::Conflict);
    }
    if owner == job.id {
      // A representative may only import a response from the legacy chain.
      let legacy = self.main.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE account_id = ?1 AND signer_key = ?2
         AND client_key = ?3 AND response_id = ?4 AND NOT shared)",
        params![job.account, job.signer, job.client, event],
        |row| row.get::<_, bool>(0),
      )?;
      if !legacy {
        return Err(JobError::Conflict);
      }
    } else {
      let representative = JobRow::load(&self.main, owner, job.account)?;
      self.check_job_journal(&representative)?;
      if replay != Some(event) || representative.response != Some(event) {
        return Err(JobError::Conflict);
      }
    }
    self.check_job_authorization(job, lease, now)?;
    Ok(owner != job.id)
  }

  pub(super) fn check_job_authorization(
    &self,
    job: &JobRow,
    lease: LeaseRow,
    now: u64,
  ) -> JobResult<()> {
    self.job_authorization(job, lease, now).map(|_| ())
  }

  pub(super) fn job_authorization(
    &self,
    job: &JobRow,
    lease: LeaseRow,
    now: u64,
  ) -> JobResult<Option<JobAuthorization>> {
    if !job.shared {
      return Ok(None);
    }
    let authorization = self
      .main
      .query_row(
        "SELECT head_seq, head_hash, member_version, valid_before, authorization_id
         FROM job_authorizations
       WHERE job_id = ?1 AND lease_id = ?2",
        params![job.id, lease.id],
        |row| {
          Ok(JobAuthorization {
            id: row.get(4)?,
            head: SyncHead {
              seq: row.get(0)?,
              hash: Hex32::from_bytes(&row.get::<_, Id>(1)?),
            },
            member_version: row.get(2)?,
            valid_before: row.get(3)?,
          })
        },
      )
      .optional()?
      .ok_or(JobError::Conflict)?;
    self.check_authorization_head(
      job,
      &authorization.head,
      authorization.member_version,
      authorization.valid_before,
      now,
    )?;
    Ok(Some(authorization))
  }

  fn check_authorization_head(
    &self,
    job: &JobRow,
    head: &SyncHead,
    version: u64,
    valid_before: Option<u64>,
    now: u64,
  ) -> JobResult<()> {
    let membership = Scope {
      subject: job.account,
      kind: CounterKind::Membership,
    };
    if valid_before.is_some_and(|deadline| now >= deadline)
      || self.scopes_closed(&[membership])?
      || self.membership_tombstone_pending(job.account, now)?
      || u64::try_from(counter(&self.main, membership)?).ok() != Some(version)
      || sync::published_membership(&self.main, job.account)? != Some(version)
      || sync::head(&self.main, job.account)? != *head
    {
      return Err(JobError::Conflict);
    }
    Ok(())
  }

  /// Whether both databases agree on how the job ended, and on every commit so far. A commit that
  /// `local.db` has not confirmed must not be seen outside.
  pub(super) fn check_job_journal(&self, job: &JobRow) -> JobResult<()> {
    if !job.shared {
      return Ok(());
    }
    if self.unconfirmed()? {
      return Err(JobError::Unavailable);
    }
    let local = self
      .local
      .query_row(
        "SELECT operation, state, event_id, response_fence FROM job_terminal_intents
       WHERE job_id = ?1 AND account_id = ?2 AND signer_key = ?3 AND client_key = ?4",
        params![job.id, job.account, job.signer, job.client],
        |row| {
          Ok((
            row.get::<_, Id>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<Id>>(2)?,
            row.get::<_, Option<u64>>(3)?,
          ))
        },
      )
      .optional()?;
    let main = self
      .main
      .query_row(
        "SELECT operation FROM job_terminal_choices WHERE job_id = ?1",
        [job.id],
        |row| row.get::<_, Id>(0),
      )
      .optional()?;
    match (local, main) {
      (None, None) if job.response_fence.is_none() => Ok(()),
      (Some((op, state, event, fence)), Some(expected))
        if op == expected
          && state == job.state
          && event == job.response
          && fence == job.response_fence
          && applied(&self.main, op)? =>
      {
        Ok(())
      }
      _ => Err(JobError::Unavailable),
    }
  }

  pub(super) fn publishable_job_event(&self, event: Id) -> JobResult<bool> {
    let mut statement = self
      .main
      .prepare("SELECT id, account_id FROM jobs WHERE shared AND response_id = ?1")?;
    let rows = statement.query_map([event], |row| Ok((row.get(0)?, row.get(1)?)))?;
    for row in rows {
      let (id, account) = row?;
      let job = JobRow::load(&self.main, id, account)?;
      match self.check_job_journal(&job) {
        Ok(()) => {}
        Err(JobError::Unavailable) => return Ok(false),
        Err(error) => return Err(error),
      }
    }
    Ok(true)
  }

  pub(super) fn terminal_intent(
    &mut self,
    job: &JobRow,
    state: &str,
    response: Option<(Id, u64)>,
  ) -> JobResult<Option<Id>> {
    if !job.shared {
      return Ok(None);
    }
    self.check_job_journal(job)?;
    let operation: Id = random()?;
    let key = self
      .main
      .query_row(
        "SELECT request_key FROM job_binding_replies WHERE job_id = ?1 LIMIT 1",
        [job.id],
        |row| row.get::<_, Id>(0),
      )
      .optional()?;
    let tx = self.local.transaction()?;
    tx.execute(
      "INSERT INTO job_terminal_intents VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      params![
        job.id,
        job.account,
        job.signer,
        job.client,
        key,
        state,
        response.map(|(event, _)| event),
        response.map(|(_, fence)| fence),
        operation
      ],
    )?;
    mark_intent(&tx, operation)?;
    tx.commit()?;
    #[cfg(test)]
    self.at("job_terminal_intent_committed");
    Ok(Some(operation))
  }

  pub(super) fn confirm_terminal_choice(&self, seq: Option<i64>) -> JobResult<()> {
    if let Some(seq) = seq {
      self.advance_job_ratchet(seq)?;
    }
    Ok(())
  }

  fn advance_job_ratchet(&self, seq: i64) -> JobResult<()> {
    self.local.execute(
      "UPDATE ratchet SET commit_seq = max(commit_seq, ?1) WHERE singleton = 1",
      [seq],
    )?;
    Ok(())
  }
}

pub(super) fn record_terminal_choice(
  tx: &Connection,
  job: Id,
  op: Option<Id>,
) -> JobResult<Option<i64>> {
  let Some(op) = op else { return Ok(None) };
  tx.execute(
    "INSERT INTO job_terminal_choices VALUES (?1, ?2)",
    params![job, op],
  )?;
  Ok(Some(record_commit(tx, &op)?))
}

pub(super) fn applied(db: &Connection, operation: Id) -> rusqlite::Result<bool> {
  db.query_row(
    "SELECT EXISTS(SELECT 1 FROM applied_ops WHERE op_uuid = ?1)",
    [operation],
    |row| row.get(0),
  )
}

fn bound(owner: Id, replay: Option<Id>) -> JobStepReply {
  JobStepReply::RequestBound {
    owner_job_id: Hex32::from_bytes(&owner),
    replay_event_id: replay.map(|event| Hex32::from_bytes(&event)),
  }
}

fn save_binding_reply(
  tx: &Connection,
  job: &JobRow,
  lease: LeaseRow,
  key: Id,
  digest: Id,
  owner: Id,
  replay: Option<Id>,
) -> JobResult<()> {
  tx.execute(
    "INSERT INTO job_binding_replies VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)",
    params![
      job.id,
      lease.id,
      job.fence,
      lease.device,
      key,
      digest,
      owner,
      replay
    ],
  )?;
  Ok(())
}

fn merge_follower_relays(tx: &Connection, follower: &JobRow, owner: &JobRow) -> JobResult<()> {
  let decode = |job: &JobRow| -> JobResult<Nip46Request> {
    Ok(serde_json::from_slice(
      job.request.as_deref().ok_or(JobError::Invalid)?,
    )?)
  };
  let mut request = decode(owner)?;
  super::merge_relays(
    &mut request.relays,
    decode(follower)?.relays,
    super::MAX_REQUEST_RELAYS,
  )?;
  tx.execute(
    "UPDATE jobs SET request = ?1, built_in_relay = coalesce(built_in_relay,
      (SELECT built_in_relay FROM jobs WHERE id = ?2)) WHERE id = ?3",
    params![serde_json::to_vec(&request)?, follower.id, owner.id],
  )?;
  Ok(())
}
