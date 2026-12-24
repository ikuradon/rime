use std::{sync::Arc, time::Instant};

use rime_api::{
  ApprovalWait, ClientSession, ClientState, Hex32, JobCompleted, NostrEvent, SessionEnd,
  SessionUpdate,
};
use rime_core::{PublicKey, SignedEvent, UnsignedEvent};
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{
  Clock, CounterKind, Database, Id, JobAccess, JobError, JobResult, JobRow, LeaseRow,
  MAX_REQUEST_RELAYS, RETENTION, SigningTicket, Store, drop_rounds, merge_relays, recipient,
  shared::record_terminal_choice,
};

use crate::{
  observability::JobMode,
  store::sessions::{SessionRow, check_session_capacity, session, write_session},
};

const OUTBOX_GRACE: u64 = 10 * 60;

/// A verified response and associated publication/session changes.
#[derive(Clone, Debug)]
pub struct Completion {
  /// SHA-256 of the exact authenticated request body.
  pub body_hash: Id,
  /// Aggregated B-signed response.
  pub event: NostrEvent,
  /// Additional validated destination relays selected by U5.
  pub relays: Vec<String>,
  /// Session update authorized by the request. U5 verifies prepared relays.
  pub session: Option<SessionUpdate>,
}

/// One pending delivery of a persisted response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutboxEntry {
  /// The exact signed event to publish.
  pub event: NostrEvent,
  /// One normalized destination.
  pub relay: String,
  /// Give up at this time.
  pub expires_at: u64,
  pub(crate) built_in: bool,
  delivery_id: Id,
}

impl Store {
  /// Reads a successful exact completion retry before any signing or preparation.
  /// # Errors
  /// Rejects stale device authority, a different completion, or storage failure.
  pub async fn replayed_job_completion(
    &self,
    access: JobAccess,
    body_hash: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Option<JobCompleted>> {
    self
      .job_work(clock, move |db, now| {
        db.replayed_completion(&access, body_hash, now)
      })
      .await
  }

  /// Rechecks the signing ticket (T2) then commits response, outbox, session
  /// and completion in one main transaction.
  /// # Errors
  /// Rejects stale authority, changed session generation, an invalid response
  /// or a persistence failure.
  pub async fn finish_job(
    &self,
    access: JobAccess,
    ticket: SigningTicket,
    completion: Completion,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobCompleted> {
    self
      .job_work(clock, move |db, now| {
        if let Some(result) = db.replayed_completion(&access, completion.body_hash, now)? {
          return Ok(result);
        }
        if !ticket.response_matches(
          &access,
          completion.event.id.to_bytes(),
          completion.body_hash,
        ) {
          return Err(JobError::Invalid);
        }
        let (job, lease) = ticket.check(db, now)?;
        db.check_job_owner(&job, lease)?;
        db.finish_job(&job, lease, completion, now)
      })
      .await
  }

  /// Re-enqueues a retained signed response for this job's B and C, and
  /// closes the current job. U5 checks the permission log's dedup record.
  /// # Errors
  /// Rejects stale authority, an unavailable or mismatched event, or write failure.
  pub async fn republish_job(
    &self,
    access: JobAccess,
    body_hash: Id,
    event_id: Id,
    relays: Vec<String>,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobCompleted> {
    self
      .job_work(clock, move |db, now| {
        if let Some(result) = db.replayed_completion(&access, body_hash, now)? {
          return Ok(result);
        }
        let (job, lease) = db.current_lease(&access, now)?;
        let follower = db.check_job_republish(&job, lease, event_id, now)?;
        let event = db
          .job_response(job.account, event_id, now)?
          .ok_or(JobError::NotFound)?;
        let completion = Completion {
          body_hash,
          event,
          relays,
          session: None,
        };
        if follower {
          db.finish_follower(&job, lease, completion, now)
        } else {
          db.finish_job(&job, lease, completion, now)
        }
      })
      .await
  }

  /// Reads a retained response by ID, scoped to its account.
  /// # Errors
  /// Rejects an isolated account, restore mode or storage failure.
  pub async fn job_response(
    &self,
    account: Id,
    event_id: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Option<NostrEvent>> {
    self
      .job_work(clock, move |db, now| {
        db.job_response(account, event_id, now)
      })
      .await
  }

  /// Reads a committed client row for U5's generation-aware session cache.
  /// # Errors
  /// Rejects restore mode, wrong account or storage failure.
  pub async fn job_client_session(
    &self,
    account: Id,
    signer: Id,
    client: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Option<(ClientSession, Option<Vec<String>>)>> {
    self
      .job_work(clock, move |db, _| {
        db.read_job_session(account, signer, client)
      })
      .await
  }

  /// Reads unexpired deliveries for the publisher without consuming them.
  /// # Errors
  /// Rejects restore mode or storage failure.
  pub async fn job_outbox(&self, limit: u32, clock: Arc<dyn Clock>) -> JobResult<Vec<OutboxEntry>> {
    self
      .job_work(clock, move |db, now| db.job_outbox(limit, now, false))
      .await
  }

  pub(crate) async fn take_job_outbox(
    &self,
    limit: u32,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Vec<OutboxEntry>> {
    self
      .job_work(clock, move |db, now| {
        let entries = db.job_outbox(limit, now, true)?;
        let tx = db.main.transaction()?;
        for entry in &entries {
          tx.execute(
            "UPDATE job_outbox SET next_attempt_at = ?1 WHERE event_id = ?2 AND relay = ?3",
            params![
              now.saturating_add(15),
              entry.event.id.to_bytes(),
              entry.relay
            ],
          )?;
        }
        tx.commit()?;
        Ok(entries)
      })
      .await
  }

  /// Removes the exact delivery observed by the publisher after relay OK.
  /// # Errors
  /// Rejects restore mode or storage failure.
  pub async fn ack_job_delivery(
    &self,
    entry: OutboxEntry,
    clock: Arc<dyn Clock>,
  ) -> JobResult<bool> {
    self
      .job_work(clock, move |db, _| {
        if db.in_safe_mode() {
          return Err(JobError::Unavailable);
        }
        let event = entry.event.id.to_bytes();
        let removed = db.main.execute(
          "DELETE FROM job_outbox WHERE event_id = ?1 AND relay = ?2 AND delivery_id = ?3",
          params![event, entry.relay, entry.delivery_id],
        )? == 1;
        if removed && let Some(metrics) = crate::observability::metrics() {
          metrics.response_published(event, Instant::now());
        }
        Ok(removed)
      })
      .await
  }

  /// Closes overdue jobs, makes expired leases due again and prunes old rows.
  /// U5 decides when to call this from its timer.
  /// # Errors
  /// Rejects restore mode or storage failure.
  pub async fn maintain_jobs(&self, clock: Arc<dyn Clock>) -> JobResult<()> {
    self.job_work(clock, Database::maintain_jobs).await
  }

  pub(crate) async fn replayed_job_defer(
    &self,
    access: JobAccess,
    body_hash: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Option<ApprovalWait>> {
    self
      .job_work(clock, move |db, now| {
        db.check_job_device(access.account, access.device, now)?;
        let job = JobRow::load(&db.main, access.job, access.account)?;
        db.check_job_journal(&job)?;
        if !job.shared || job.outbound_device.is_some() {
          return Err(JobError::Invalid);
        }
        if job.closed(now) {
          return Err(JobError::Closed);
        }
        if job.state != "awaiting_approval" {
          return Ok(None);
        }
        let exact = db.main.query_row(
          "SELECT EXISTS (SELECT 1 FROM job_approval_waits WHERE job_id = ?1 AND lease_id = ?2
          AND fence = ?3 AND device_key = ?4 AND body_hash = ?5)",
          params![
            job.id,
            access.lease.lease_id.to_bytes(),
            access.lease.fence,
            access.device,
            body_hash
          ],
          |row| row.get::<_, bool>(0),
        )?;
        if exact && job.fence == access.lease.fence {
          db.prune_job_nonces(access.lease.lease_id.to_bytes())?;
          return Ok(Some(ApprovalWait {
            fence: job.fence,
            deadline: job.deadline,
          }));
        }
        Err(JobError::LeaseLost)
      })
      .await
  }

  pub(crate) async fn finish_job_defer(
    &self,
    access: JobAccess,
    ticket: SigningTicket,
    body_hash: Id,
    event: NostrEvent,
    clock: Arc<dyn Clock>,
  ) -> JobResult<ApprovalWait> {
    self.job_work(clock, move |db, now| {
      if !ticket.response_matches(&access, event.id.to_bytes(), body_hash) {
        return Err(JobError::Invalid);
      }
      let (job, lease) = ticket.check_defer(db, now)?;
      db.check_job_owner(&job, lease)?;
      if !job.shared || job.outbound_device.is_some() {
        return Err(JobError::Invalid);
      }
      db.check_job_route(job.account, job.signer, job.client)?;
      validate_response(&job, &event)?;
      let first = job.approval_deadline.is_none();
      let deadline = job.approval_deadline.unwrap_or_else(|| now.saturating_add(db.approval_timeout));
      let tx = db.main.transaction()?;
      // Asking again starts a new count of repeated notices. `pushed_at` stays, so they keep their spacing.
      tx.execute(
        "INSERT INTO job_approval_waits
           (job_id, lease_id, fence, device_key, started_at, body_hash, event)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(job_id) DO UPDATE SET lease_id = excluded.lease_id, fence = excluded.fence,
           device_key = excluded.device_key, started_at = excluded.started_at,
           body_hash = excluded.body_hash, event = excluded.event, repeats = 0",
        params![job.id, lease.id, job.fence, lease.device, now, body_hash, serde_json::to_vec(&event)?],
      )?;
      if first {
        // The device that asked shows the approval within this push. Another push would add a second notice there.
        tx.execute(
          "INSERT INTO job_approval_pushes
           SELECT ?1, d.device_key, s.version, ?4 FROM devices d
           JOIN push_subscriptions s USING (device_key)
           WHERE d.account_id = ?2 AND d.state = 'active' AND d.device_key <> ?5
             AND NOT EXISTS (SELECT 1 FROM main.tombstones t
               WHERE t.device_key = d.device_key AND t.pair_id = X'')
             AND EXISTS (SELECT 1 FROM enrollments e WHERE e.account_id = ?2
               AND e.recipient = d.device_key AND e.phase = 'active' AND e.purpose = 'user'
               AND (e.interrupted_counterpart_expires_at IS NULL OR e.interrupted_counterpart_expires_at > ?4))
             AND EXISTS (SELECT 1 FROM enrollments e JOIN account_keys k USING (account_id, purpose)
               WHERE e.account_id = ?2 AND e.recipient = d.device_key AND e.phase = 'active'
               AND e.purpose = 'signer' AND k.public_key = ?3
               AND (e.interrupted_counterpart_expires_at IS NULL OR e.interrupted_counterpart_expires_at > ?4))",
          params![job.id, job.account, job.signer, now, lease.device],
        )?;
      }
      drop_rounds(&tx, &lease.id)?;
      super::clear_lease(&tx, job.id, "awaiting_approval", Some(now))?;
      tx.execute(
        "UPDATE jobs SET deadline = ?1, approval_deadline = ?1 WHERE id = ?2",
        params![deadline, job.id],
      )?;
      tx.commit()?;
      if first && let Some(metrics) = crate::observability::metrics() {
        metrics.approval_started();
      }
      db.prune_job_nonces(lease.id)?;
      Ok(ApprovalWait { fence: job.fence, deadline })
    }).await
  }
}

impl Database {
  pub(super) fn follower_republication(&self, job: &JobRow) -> JobResult<Option<(Id, u64)>> {
    if !job.shared || job.state != "cancelled" {
      return Ok(None);
    }
    // The republish hash is committed with the outbox and lease closure.
    // A binding reply alone only says which event could be republished.
    Ok(
      self
        .main
        .query_row(
          "SELECT replay_event_id, fence FROM job_binding_replies
           WHERE job_id = ?1 AND fence = ?2 AND owner_job_id != job_id
             AND republish_hash IS NOT NULL AND replay_event_id IS NOT NULL",
          params![job.id, job.fence],
          |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?,
    )
  }

  pub(super) fn replayed_completion(
    &self,
    access: &JobAccess,
    body_hash: Id,
    now: u64,
  ) -> JobResult<Option<JobCompleted>> {
    self.check_job_device(access.account, access.device, now)?;
    let job = JobRow::load(&self.main, access.job, access.account)?;
    job.check_audience(access.device)?;
    self.check_job_journal(&job)?;
    if let Some(response) = job.response
      && job.completion_hash == Some(body_hash)
      && job.lease.is_some_and(|lease| {
        lease.id == access.lease.lease_id.to_bytes()
          && job.fence == access.lease.fence
          && lease.device == access.device
      })
    {
      return Ok(Some(JobCompleted {
        event_id: Hex32::from_bytes(&response),
      }));
    }
    if job.shared
      && job.state == "cancelled"
      && let Some(response) = self
        .main
        .query_row(
          "SELECT replay_event_id FROM job_binding_replies
         WHERE job_id = ?1 AND lease_id = ?2 AND fence = ?3 AND device_key = ?4
          AND republish_hash = ?5 AND replay_event_id IS NOT NULL",
          params![
            job.id,
            access.lease.lease_id.to_bytes(),
            access.lease.fence,
            access.device,
            body_hash
          ],
          |row| row.get::<_, Id>(0),
        )
        .optional()?
    {
      return Ok(Some(JobCompleted {
        event_id: Hex32::from_bytes(&response),
      }));
    }
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    Ok(None)
  }

  fn finish_follower(
    &mut self,
    job: &JobRow,
    lease: LeaseRow,
    mut input: Completion,
    now: u64,
  ) -> JobResult<JobCompleted> {
    validate_response(job, &input.event)?;
    let previous = session(&self.main, job.signer, job.client)?;
    let built_in = self.incoming_destinations(job, previous.as_ref(), &mut input.relays)?;
    let tx = self.main.transaction()?;
    save_response(&tx, job, &input, built_in.as_deref(), now)?;
    tx.execute(
      "UPDATE job_binding_replies SET republish_hash = ?1 WHERE job_id = ?2 AND lease_id = ?3",
      params![input.body_hash, job.id, lease.id],
    )?;
    drop_rounds(&tx, &lease.id)?;
    super::clear_lease(&tx, job.id, "cancelled", Some(now))?;
    tx.commit()?;
    self.job_wakes.answers.notify_one();
    self.job_wakes.pushes.notify_one();
    self.prune_job_nonces(lease.id)?;
    Ok(JobCompleted {
      event_id: input.event.id,
    })
  }

  fn incoming_destinations(
    &self,
    job: &JobRow,
    previous: Option<&SessionRow>,
    relays: &mut Vec<String>,
  ) -> JobResult<Option<String>> {
    let request: rime_api::Nip46Request =
      serde_json::from_slice(job.request.as_deref().ok_or(JobError::Invalid)?)?;
    let limit = MAX_REQUEST_RELAYS + 2 * rime_api::MAX_PREPARE_RELAYS;
    merge_relays(relays, request.relays, limit)?;
    if let Some(stored) = previous.and_then(|row| row.relays.as_deref()) {
      merge_relays(
        relays,
        serde_json::from_slice::<Vec<String>>(stored)?,
        limit,
      )?;
    }
    let built_in: Option<String> = self.main.query_row(
      "SELECT built_in_relay FROM jobs WHERE id = ?1",
      [job.id],
      |row| row.get(0),
    )?;
    let built_in = built_in.or_else(|| self.job_built_in_relay.clone());
    merge_relays(relays, built_in.clone(), limit)?;
    Ok(built_in)
  }

  fn finish_job(
    &mut self,
    job: &JobRow,
    lease: LeaseRow,
    mut input: Completion,
    now: u64,
  ) -> JobResult<JobCompleted> {
    validate_response(job, &input.event)?;
    merge_relays(&mut input.relays, [], rime_api::MAX_PREPARE_RELAYS)?;
    let previous = session(&self.main, job.signer, job.client)?;
    let built_in_relay = if job.request.is_some() {
      self.incoming_destinations(job, previous.as_ref(), &mut input.relays)?
    } else {
      let update = input.session.as_ref().ok_or(JobError::Invalid)?;
      let relays = update
        .relays
        .as_ref()
        .filter(|relays| !relays.is_empty())
        .ok_or(JobError::Invalid)?;
      if update.begin.is_none() {
        return Err(JobError::Invalid);
      }
      input.relays.clone_from(relays);
      merge_relays(&mut input.relays, [], rime_api::MAX_PREPARE_RELAYS)?;
      None
    };
    let event = input.event.id.to_bytes();
    self.check_job_signer(job.account, job.signer)?;
    let changed_session = plan_session(job, lease, previous.as_ref(), input.session.as_ref(), now)?;
    // An accepted `begin` holds even when the client was known already and its row stays as it is: the device settles a
    // new connection of a connected client by this answer.
    let session_applied = changed_session.is_some()
      || input
        .session
        .as_ref()
        .is_some_and(|update| update.begin.is_some());
    if let Some(changed) = &changed_session {
      check_session_capacity(&self.main, &changed.record, previous.as_ref())?;
    }
    let op = self.terminal_intent(job, "completed", Some((event, job.fence)))?;
    let metrics = crate::observability::metrics().filter(|_| job.request.is_some());
    let tx = self.main.transaction()?;
    if let Some(changed) = &changed_session {
      write_session(
        &tx,
        &changed.record,
        previous.as_ref(),
        changed.relays.as_deref(),
      )?;
    }
    save_response(&tx, job, &input, built_in_relay.as_deref(), now)?;
    drop_rounds(&tx, &lease.id)?;
    tx.execute("DELETE FROM job_push_attempts WHERE job_id = ?1", [job.id])?;
    tx.execute("DELETE FROM job_approval_waits WHERE job_id = ?1", [job.id])?;
    tx.execute(
      "DELETE FROM job_approval_pushes WHERE job_id = ?1",
      [job.id],
    )?;
    tx.execute("DELETE FROM job_authorizations WHERE job_id = ?1", [job.id])?;
    tx.execute(
      "UPDATE jobs SET state = 'completed', response_id = ?1, completion_hash = ?2, closed_at = ?3,
        session_applied = ?4, next_push_at = NULL, response_fence = ?6 WHERE id = ?5",
      params![
        event,
        input.body_hash,
        now,
        session_applied,
        job.id,
        job.shared.then_some(job.fence),
      ],
    )?;
    let seq = record_terminal_choice(&tx, job.id, op)?;
    tx.commit()?;
    // Before anything that can fail: the session is stored, and no later step reads it again.
    if let Some(changed) = changed_session {
      self.known.apply(&changed.record);
    }
    if let Some(metrics) = metrics {
      let mode = match (job.shared, job.approval_deadline) {
        (false, _) => JobMode::Legacy,
        (true, None) => JobMode::Automatic,
        (true, Some(_)) => JobMode::Approval,
      };
      metrics.job_ended(job.id, Some(event), Some(mode), job.approval_wait(now));
    }
    self.confirm_terminal_choice(seq)?;
    self.job_wakes.answers.notify_one();
    self.job_wakes.pushes.notify_one();
    // The committed transaction removed the nonce references. A local
    // cleanup failure leaves unreachable envelopes for startup to prune.
    if let Err(error) = self.prune_job_nonces(lease.id) {
      tracing::warn!(%error, "could not prune local NIP-46 nonces after completion");
    }
    Ok(JobCompleted {
      event_id: input.event.id,
    })
  }

  /// Completes a leased job without a signing ticket.
  #[cfg(test)]
  pub(in crate::store) fn finish_leased_job(
    &mut self,
    access: &JobAccess,
    input: Completion,
    now: u64,
  ) -> JobResult<JobCompleted> {
    let (job, lease) = self.current_lease(access, now)?;
    self.finish_job(&job, lease, input, now)
  }

  pub(super) fn job_response(
    &self,
    account: Id,
    event: Id,
    now: u64,
  ) -> JobResult<Option<NostrEvent>> {
    self.check_job_scope(account, CounterKind::Account)?;
    let stored: Option<Vec<u8>> = self.main.query_row(
      "SELECT event FROM job_responses WHERE event_id = ?1 AND account_id = ?2 AND retain_until > ?3",
      params![event, account, now], |r| r.get(0),
    ).optional()?;
    if !self.publishable_job_event(event)? {
      return Err(JobError::Unavailable);
    }
    Ok(stored.as_deref().map(serde_json::from_slice).transpose()?)
  }

  fn read_job_session(
    &self,
    account: Id,
    signer: Id,
    client: Id,
  ) -> JobResult<Option<(ClientSession, Option<Vec<String>>)>> {
    self.check_job_scope(account, CounterKind::Account)?;
    self.check_job_signer(account, signer)?;
    session(&self.main, signer, client)?
      .map(|row| {
        let relays = row
          .relays
          .as_deref()
          .map(serde_json::from_slice)
          .transpose()?;
        Ok((row.record, relays))
      })
      .transpose()
  }

  fn job_outbox(&self, limit: u32, now: u64, due_only: bool) -> JobResult<Vec<OutboxEntry>> {
    if self.in_safe_mode() {
      return Err(JobError::Unavailable);
    }
    let mut statement = self.main.prepare(
      "SELECT r.account_id, r.event, o.relay, o.expires_at, o.delivery_id, o.built_in, o.event_id FROM job_outbox o
       JOIN job_responses r USING (event_id)
       WHERE o.expires_at > ?1 AND (NOT ?2 OR o.next_attempt_at <= ?1)
       ORDER BY o.next_attempt_at, o.expires_at, o.event_id, o.relay",
    )?;
    let mut rows = statement.query(params![now, due_only])?;
    let mut entries = Vec::new();
    while entries.len() < limit as usize {
      let Some(row) = rows.next()? else { break };
      match self.check_job_scope(row.get(0)?, CounterKind::Account) {
        Ok(()) => {
          if !self.publishable_job_event(row.get(6)?)? {
            continue;
          }
          let bytes: Vec<u8> = row.get(1)?;
          entries.push(OutboxEntry {
            event: serde_json::from_slice(&bytes)?,
            relay: row.get(2)?,
            expires_at: row.get(3)?,
            delivery_id: row.get(4)?,
            built_in: row.get(5)?,
          });
        }
        Err(JobError::Unavailable) => {}
        Err(error) => return Err(error),
      }
    }
    Ok(entries)
  }

  pub(in crate::store) fn maintain_jobs(&mut self, now: u64) -> JobResult<()> {
    self.warn_unreconciled_job_intents();
    if self.in_safe_mode() {
      return Err(JobError::Unavailable);
    }
    if self.needs_tombstone_retry && self.retry_tombstones().is_err() {
      // The local tombstone still fences the affected authority. Other jobs
      // must continue expiring and requeuing while main catches up.
      tracing::debug!("job maintenance could not reapply a pending tombstone");
    }
    let jobs = self
      .main
      .prepare(
        "SELECT id, account_id FROM jobs WHERE (state = 'leased' AND lease_expires_at <= ?1)
       OR (state IN ('queued', 'awaiting_approval') AND deadline <= ?1)",
      )?
      .query_map([now], |r| Ok((r.get(0)?, r.get(1)?)))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, account) in jobs {
      let job = JobRow::load(&self.main, id, account)?;
      if job.shared && matches!(self.check_job_journal(&job), Err(JobError::Unavailable)) {
        continue;
      }
      if job.deadline <= now && job.approval_fence.is_some() {
        match self.expire_approval(&job, now) {
          Ok(()) | Err(JobError::Unavailable) => {}
          Err(error) => return Err(error),
        }
        continue;
      }
      let state = if job.deadline <= now {
        "expired"
      } else {
        "queued"
      };
      self.end_job_lease(&job, state, now)?;
    }
    let cutoff = now.checked_sub(RETENTION);
    let tx = self.main.transaction()?;
    let expired_deliveries = tx.execute("DELETE FROM job_outbox WHERE expires_at <= ?1", [now])?;
    tx.execute(
      "DELETE FROM job_responses WHERE retain_until <= ?1
      AND NOT EXISTS (SELECT 1 FROM job_outbox o WHERE o.event_id = job_responses.event_id)",
      [now],
    )?;
    // A republish can extend response retention past the original close.
    // Keep the representative available for both bind and republish checks.
    // A shared outbound reader can reconcile through the job deadline plus retention.
    tx.execute(
      "DELETE FROM jobs WHERE closed_at <= ?1
       AND (NOT shared OR outbound_device IS NULL OR deadline <= ?1)
       AND NOT (shared AND response_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM job_responses r WHERE r.event_id = jobs.response_id))",
      [cutoff],
    )?;
    tx.execute("DELETE FROM job_ecdh_uses WHERE used_at <= ?1", [cutoff])?;
    tx.commit()?;
    if expired_deliveries > 0 {
      tracing::warn!(expired_deliveries, "NIP-46 response deliveries expired");
    }
    self.prune_logged_out(now)?;
    Ok(())
  }

  fn expire_approval(&mut self, job: &JobRow, now: u64) -> JobResult<()> {
    self.check_approval_owner(job)?;
    match self.check_job_signer(job.account, job.signer) {
      Ok(()) => {}
      Err(JobError::Forbidden) => return self.end_job_lease(job, "cancelled", now),
      Err(JobError::Unavailable) => return Ok(()),
      Err(error) => return Err(error),
    }
    let (fence, bytes): (u64, Vec<u8>) = self.main.query_row(
      "SELECT fence, event FROM job_approval_waits WHERE job_id = ?1",
      [job.id],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let event: NostrEvent = serde_json::from_slice(&bytes)?;
    validate_response(job, &event)?;
    let id = event.id.to_bytes();
    let previous = session(&self.main, job.signer, job.client)?;
    let mut relays = Vec::new();
    let built_in = self.incoming_destinations(job, previous.as_ref(), &mut relays)?;
    let op = self.terminal_intent(job, "expired_with_response", Some((id, fence)))?;
    let metrics = crate::observability::metrics();
    let tx = self.main.transaction()?;
    if let Some(lease) = job.lease {
      drop_rounds(&tx, &lease.id)?;
    }
    super::clear_lease(&tx, job.id, "expired", Some(now))?;
    tx.execute(
      "UPDATE jobs SET state = 'expired_with_response', response_id = ?1, response_fence = ?2
       WHERE id = ?3",
      params![id, fence, job.id],
    )?;
    save_response(
      &tx,
      job,
      &Completion {
        body_hash: [0; 32],
        event,
        relays,
        session: None,
      },
      built_in.as_deref(),
      now,
    )?;
    let seq = record_terminal_choice(&tx, job.id, op)?;
    tx.commit()?;
    if let Some(metrics) = metrics {
      if job.lease.is_some_and(|lease| lease.expires_at <= now) {
        metrics.lease_expired();
      }
      metrics.job_ended(job.id, Some(id), None, job.approval_wait(now));
    }
    self.confirm_terminal_choice(seq)?;
    self.job_wakes.answers.notify_one();
    self.job_wakes.pushes.notify_one();
    if let Some(lease) = job.lease {
      self.prune_job_nonces(lease.id)?;
    }
    Ok(())
  }
}

fn validate_response(job: &JobRow, response: &NostrEvent) -> JobResult<()> {
  if response.pubkey.to_bytes() != job.signer
    || recipient(response.kind, &response.tags)? != job.client
  {
    return Err(JobError::Invalid);
  }
  let pubkey = PublicKey::from_bytes(job.signer).map_err(|_| JobError::Invalid)?;
  SignedEvent {
    event: UnsignedEvent {
      pubkey,
      created_at: response.created_at,
      kind: response.kind,
      tags: response.tags.clone(),
      content: response.content.clone(),
    },
    id: response.id.to_bytes(),
    sig: response.sig.to_bytes(),
  }
  .verify(pubkey)
  .map_err(|_| JobError::Invalid)
}

fn save_response(
  tx: &Connection,
  job: &JobRow,
  input: &Completion,
  built_in_relay: Option<&str>,
  now: u64,
) -> JobResult<()> {
  let bytes = serde_json::to_vec(&input.event)?;
  let id = input.event.id.to_bytes();
  let expires = job
    .deadline
    .checked_add(OUTBOX_GRACE)
    .ok_or(JobError::Invalid)?;
  let retain_until = now.checked_add(RETENTION).ok_or(JobError::Invalid)?;
  let changed = tx.execute(
    "INSERT INTO job_responses (event_id, account_id, event, retain_until) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (event_id) DO UPDATE SET retain_until = max(job_responses.retain_until, excluded.retain_until)
     WHERE job_responses.account_id = excluded.account_id AND job_responses.event = excluded.event",
    params![id, job.account, bytes, retain_until],
  )?;
  if changed != 1 {
    return Err(JobError::Conflict);
  }
  let delivery_id: Id = super::random()?;
  for relay in &input.relays {
    tx.execute(
      "INSERT INTO job_outbox (event_id, relay, expires_at, delivery_id, built_in) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (event_id, relay) DO UPDATE SET expires_at = max(job_outbox.expires_at, excluded.expires_at),
         delivery_id = excluded.delivery_id, next_attempt_at = 0, built_in = max(job_outbox.built_in, excluded.built_in)",
      params![id, relay, expires, delivery_id, built_in_relay == Some(relay.as_str())],
    )?;
  }
  Ok(())
}

pub(super) fn check_session_begin(
  lease: LeaseRow,
  previous: Option<&SessionRow>,
  update: Option<&SessionUpdate>,
) -> JobResult<()> {
  if let Some(begin) = update.and_then(|update| update.begin.as_ref())
    && (lease.client_generation != begin.client_generation
      || previous.map_or(0, |row| row.record.generation) != begin.client_generation
      || previous.is_some_and(|row| row.record.state == ClientState::Blocked))
  {
    return Err(JobError::Conflict);
  }
  Ok(())
}

fn plan_session(
  job: &JobRow,
  lease: LeaseRow,
  previous: Option<&SessionRow>,
  update: Option<&SessionUpdate>,
  now: u64,
) -> JobResult<Option<SessionRow>> {
  let Some(update) = update else {
    return Ok(None);
  };
  update.check_consistent().map_err(|_| JobError::Invalid)?;
  check_session_begin(lease, previous, Some(update))?;
  let old_state = previous.map_or(ClientState::LoggedOut, |row| row.record.state);
  let state = if update.begin.is_some() {
    ClientState::Known
  } else {
    match update.end {
      Some(SessionEnd::Logout) if old_state == ClientState::Blocked => return Ok(None),
      Some(SessionEnd::Logout) => ClientState::LoggedOut,
      Some(SessionEnd::Block) => ClientState::Blocked,
      None if update.relays.is_none() => return Ok(None),
      None if old_state == ClientState::Blocked => return Err(JobError::Conflict),
      None => old_state,
    }
  };
  if state == old_state && update.relays.is_none() {
    return Ok(None);
  }
  let relays = if update.end.is_some() {
    None
  } else if let Some(relays) = &update.relays {
    if relays.len() > rime_api::MAX_PREPARE_RELAYS {
      return Err(JobError::Invalid);
    }
    Some(serde_json::to_vec(relays)?)
  } else {
    previous.and_then(|row| row.relays.clone())
  };
  let record = ClientSession {
    signer_key: Hex32::from_bytes(&job.signer),
    client_key: Hex32::from_bytes(&job.client),
    generation: previous
      .map_or(0, |row| row.record.generation)
      .checked_add(1)
      .ok_or(JobError::Conflict)?,
    state,
    updated_at: now,
    updated_by: Hex32::from_bytes(&lease.device),
  };
  Ok(Some(SessionRow { record, relays }))
}
