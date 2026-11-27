use std::sync::Arc;

use rime_api::{
  ClientSession, ClientState, Hex32, JobCompleted, NostrEvent, SessionEnd, SessionUpdate,
};
use rime_core::{PublicKey, SignedEvent, UnsignedEvent};
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{
  Clock, CounterKind, Database, Id, JobAccess, JobError, JobResult, JobRow, LeaseRow,
  MAX_REQUEST_RELAYS, RETENTION, SigningTicket, Store, drop_rounds, merge_relays, recipient,
};

use crate::store::sessions::{SessionRow, session, write_session};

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
        let event = db
          .job_response(job.account, event_id, now)?
          .ok_or(JobError::NotFound)?;
        db.finish_job(
          &job,
          lease,
          Completion {
            body_hash,
            event,
            relays,
            session: None,
          },
          now,
        )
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
        Ok(
          db.main.execute(
            "DELETE FROM job_outbox WHERE event_id = ?1 AND relay = ?2 AND delivery_id = ?3",
            params![entry.event.id.to_bytes(), entry.relay, entry.delivery_id],
          )? == 1,
        )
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
}

impl Database {
  pub(super) fn replayed_completion(
    &self,
    access: &JobAccess,
    body_hash: Id,
    now: u64,
  ) -> JobResult<Option<JobCompleted>> {
    self.check_job_device(access.account, access.device, now)?;
    let job = JobRow::load(&self.main, access.job, access.account)?;
    job.check_audience(access.device)?;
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
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    Ok(None)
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
    let max_destinations = MAX_REQUEST_RELAYS + 2 * rime_api::MAX_PREPARE_RELAYS;
    let previous = session(&self.main, job.signer, job.client)?;
    let built_in_relay;
    if let Some(request) = &job.request {
      let request: rime_api::Nip46Request = serde_json::from_slice(request)?;
      merge_relays(&mut input.relays, request.relays, max_destinations)?;
      if let Some(relays) = previous.as_ref().and_then(|r| r.relays.as_ref()) {
        merge_relays(
          &mut input.relays,
          serde_json::from_slice::<Vec<String>>(relays)?,
          max_destinations,
        )?;
      }
      let observed_built_in: Option<String> = self.main.query_row(
        "SELECT built_in_relay FROM jobs WHERE id = ?1",
        [job.id],
        |row| row.get(0),
      )?;
      built_in_relay = observed_built_in.or_else(|| self.job_built_in_relay.clone());
      if let Some(relay) = &built_in_relay {
        merge_relays(&mut input.relays, [relay.clone()], max_destinations)?;
      }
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
      built_in_relay = None;
    }
    let event = input.event.id.to_bytes();
    self.check_job_signer(job.account, job.signer)?;
    let tx = self.main.transaction()?;
    let changed_session = update_session(
      &tx,
      job,
      lease,
      previous.as_ref(),
      input.session.as_ref(),
      now,
    )?;
    save_response(&tx, job, &input, built_in_relay.as_deref(), now)?;
    drop_rounds(&tx, &lease.id)?;
    tx.execute("DELETE FROM job_push_attempts WHERE job_id = ?1", [job.id])?;
    tx.execute(
      "UPDATE jobs SET state = 'completed', response_id = ?1, completion_hash = ?2, closed_at = ?3,
        session_applied = ?4, next_push_at = NULL WHERE id = ?5",
      params![
        event,
        input.body_hash,
        now,
        changed_session.is_some(),
        job.id
      ],
    )?;
    tx.commit()?;
    if let Some(record) = changed_session {
      self.known.apply(&record);
    }
    // The committed transaction removed the nonce references. A local
    // cleanup failure leaves unreachable envelopes for startup to prune.
    if let Err(error) = self.prune_job_nonces(lease.id) {
      tracing::warn!(%error, "could not prune local NIP-46 nonces after completion");
    }
    Ok(JobCompleted {
      event_id: input.event.id,
    })
  }

  fn job_response(&self, account: Id, event: Id, now: u64) -> JobResult<Option<NostrEvent>> {
    self.check_job_scope(account, CounterKind::Account)?;
    let stored: Option<Vec<u8>> = self.main.query_row(
      "SELECT event FROM job_responses WHERE event_id = ?1 AND account_id = ?2 AND retain_until > ?3",
      params![event, account, now], |r| r.get(0),
    ).optional()?;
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
      "SELECT r.account_id, r.event, o.relay, o.expires_at, o.delivery_id, o.built_in FROM job_outbox o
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

  fn maintain_jobs(&mut self, now: u64) -> JobResult<()> {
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
       OR (state = 'queued' AND deadline <= ?1)",
      )?
      .query_map([now], |r| Ok((r.get(0)?, r.get(1)?)))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, account) in jobs {
      let job = JobRow::load(&self.main, id, account)?;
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
    tx.execute("DELETE FROM jobs WHERE closed_at <= ?1", [cutoff])?;
    tx.execute("DELETE FROM job_ecdh_uses WHERE used_at <= ?1", [cutoff])?;
    tx.commit()?;
    if expired_deliveries > 0 {
      tracing::warn!(expired_deliveries, "NIP-46 response deliveries expired");
    }
    self.prune_logged_out(now)?;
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

fn update_session(
  tx: &Connection,
  job: &JobRow,
  lease: LeaseRow,
  previous: Option<&SessionRow>,
  update: Option<&SessionUpdate>,
  now: u64,
) -> JobResult<Option<ClientSession>> {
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
  write_session(tx, &record, previous, relays.as_deref())?;
  Ok(Some(record))
}
