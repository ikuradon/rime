//! Durable job operations for the NIP-46 service. Callers authenticate wire
//! requests and perform signature aggregation and network I/O outside the writer.

mod completion;
mod delivery;
mod http;
mod journal;
mod relays;
mod shared;
mod signing;

use std::{
  sync::Arc,
  time::{Duration, Instant},
};

use rime_api::{
  ApprovalWait, Hex32, JobClaimRequest, JobOutcome, JobOutcomeState, JobProgress, Lease, LeaseRef,
  Nip46Request,
};
use rusqlite::{Connection, OptionalExtension as _, Row, params};

use super::{
  Clock, CounterKind, Database, Device, Id, Scope, Store, Tombstone, hash, random,
  sessions::session,
};

pub use completion::{Completion, OutboxEntry};
pub(crate) use delivery::{ApprovalPush, JobWakes};
pub(crate) use http::LEASE_SECONDS;
pub(crate) use relays::RelayLease;
pub(super) use signing::JobNonceBinding;
pub use signing::{
  JobSignTarget, JobSigningStart, NonceOffer, SignIntent, SignPurpose, SigningRound, SigningStart,
  SigningTicket, VerifiedUserSignature,
};

const RETENTION: u64 = 48 * 60 * 60;
const OUTBOUND_PER_DEVICE: u32 = 4;
const OUTBOUND_PER_ACCOUNT: u32 = 16;

/// Job operation rejection or persistence failure.
#[derive(Debug, thiserror::Error)]
pub enum JobError {
  /// Store in restore mode, or an applicable scope is closed.
  #[error("job storage unavailable")]
  Unavailable,
  /// The deadline passed but the terminal outcome is still being recorded.
  #[error("job deadline is being processed")]
  DeadlinePending,
  /// No device is registered with the authenticated key.
  #[error("unknown device")]
  Unauthorized,
  /// Caller or pair lacks current authority.
  #[error("job access forbidden")]
  Forbidden,
  /// No such job for this caller.
  #[error("job not found")]
  NotFound,
  /// Job has ended.
  #[error("job closed")]
  Closed,
  /// The lease or signing round is no longer current.
  #[error("lease lost")]
  LeaseLost,
  /// Another owner holds the lease.
  #[error("job already leased until {0}")]
  Held(u64),
  /// The requested change conflicts with current or fixed state.
  #[error("job state conflict")]
  Conflict,
  /// Invalid job input.
  #[error("invalid job input")]
  Invalid,
  /// The account has no capacity for this session change.
  #[error("client session capacity reached")]
  SessionLimit,
  /// An operation budget is exhausted.
  #[error("job rate limited until {0}")]
  RateLimited(u64),
  /// A storage or encoding failure.
  #[error("job persistence failed")]
  Storage(#[from] anyhow::Error),
}

impl From<rusqlite::Error> for JobError {
  fn from(error: rusqlite::Error) -> Self {
    Self::Storage(error.into())
  }
}

impl From<serde_json::Error> for JobError {
  fn from(error: serde_json::Error) -> Self {
    Self::Storage(error.into())
  }
}

/// Result of a durable job operation.
pub type JobResult<T> = Result<T, JobError>;

/// Identifies an authenticated device and the lease it presents.
#[derive(Clone, Debug)]
pub struct JobAccess {
  /// Job ID.
  pub job: Id,
  /// Account of the authenticated device.
  pub account: Id,
  /// Authenticated device key.
  pub device: Id,
  /// The lease ID and fence from the request.
  pub lease: LeaseRef,
}

/// A verified incoming event and the routing information selected by U5.
#[derive(Clone, Debug)]
pub struct IncomingJob {
  /// Account owning B.
  pub account: Id,
  /// The event and observed relays. The job ID is derived from the account and event ID.
  pub request: Nip46Request,
  /// Unix seconds at which the job closes.
  pub deadline: u64,
  /// Initial push time.
  pub next_push_at: u64,
}

/// An outbound job reserved to one authenticated device.
#[derive(Clone, Debug)]
pub struct OutboundJobInput {
  /// Account owning B.
  pub account: Id,
  /// Authenticated device.
  pub device: Id,
  /// Operation ID from the request.
  pub op_id: Id,
  /// SHA-256 of the exact authenticated request body.
  pub body_hash: Id,
  /// B.
  pub signer: Id,
  /// C.
  pub client: Id,
  /// Unix seconds at which the job closes.
  pub deadline: u64,
}

/// Pair selection and lease duration supplied by the service.
#[derive(Clone, Copy, Debug)]
pub struct ClaimPairs {
  /// Current B pair.
  pub signer: Id,
  /// Current A pair. Outbound jobs have no A round.
  pub user: Option<Id>,
  /// Requested lease duration, capped by the job deadline.
  pub seconds: u64,
}

/// Durable lease snapshot. The incoming HTTP claim uses it to obtain B's
/// authorized ECDH partial and the writer-generated signing commitments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimedJob {
  /// Job ID.
  pub id: Id,
  /// Current lease.
  pub lease: Lease,
  /// Unix seconds at which the job closes.
  pub deadline: u64,
  /// Incoming event, absent for an outbound job.
  pub request: Option<Nip46Request>,
  /// Client C.
  pub client: Id,
  /// B pair selected by this lease.
  pub signer_pair: Id,
  /// A pair selected by this lease, if applicable.
  pub user_pair: Option<Id>,
  /// Fixed cross-lease results.
  pub progress: JobProgress,
  /// Session generation captured when this lease was granted.
  pub client_generation: u64,
  /// Permission log sequence captured when this lease was granted.
  pub sync_head: u64,
}

/// A scheduled push for U5 to deliver and conditionally reschedule.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DueJob {
  /// Job ID.
  pub id: Id,
  /// Owning account.
  pub account: Id,
  /// Observed due time.
  pub next_push_at: u64,
  /// Observed fence, used with the due time for conditional scheduling.
  pub fence: u64,
}

struct JobRow {
  id: Id,
  account: Id,
  signer: Id,
  client: Id,
  request: Option<Vec<u8>>,
  outbound_device: Option<Id>,
  deadline: u64,
  state: String,
  fence: u64,
  lease: Option<LeaseRow>,
  progress: JobProgress,
  completion_hash: Option<Id>,
  response: Option<Id>,
  session_applied: bool,
  shared: bool,
  approval_fence: Option<u64>,
  approval_deadline: Option<u64>,
  response_fence: Option<u64>,
  approval_started_at: Option<u64>,
}

#[derive(Clone, Copy)]
struct LeaseRow {
  id: Id,
  device: Id,
  signer_pair: Id,
  user_pair: Option<Id>,
  expires_at: u64,
  client_generation: u64,
  sync_head: u64,
}

impl LeaseRow {
  fn wire(self, fence: u64) -> Lease {
    Lease {
      lease_id: Hex32::from_bytes(&self.id),
      fence,
      expires_at: self.expires_at,
    }
  }
}

impl JobRow {
  fn load(main: &Connection, id: Id, account: Id) -> JobResult<Self> {
    main
      .query_row(
        "SELECT signer_key, client_key, request, outbound_device, deadline, state, j.fence,
          j.lease_id, j.device_key, signer_pair, user_pair, lease_expires_at, client_generation,
          sync_head, user_signature, ecdh_peer, completion_hash, response_id, session_applied,
          shared, w.fence, approval_deadline, response_fence, w.started_at
         FROM jobs j LEFT JOIN job_approval_waits w ON w.job_id = j.id
         WHERE j.id = ?1 AND j.account_id = ?2",
        params![id, account],
        |r| Self::read(r, id, account),
      )
      .optional()?
      .ok_or(JobError::NotFound)
  }

  fn read(r: &Row<'_>, id: Id, account: Id) -> rusqlite::Result<Self> {
    let lease = r
      .get::<_, Option<Id>>(7)?
      .map(|id| {
        Ok::<_, rusqlite::Error>(LeaseRow {
          id,
          device: r.get(8)?,
          signer_pair: r.get(9)?,
          user_pair: r.get(10)?,
          expires_at: r.get(11)?,
          client_generation: r.get(12)?,
          sync_head: r.get(13)?,
        })
      })
      .transpose()?;
    let signature = r
      .get::<_, Option<Vec<u8>>>(14)?
      .map(|bytes| {
        serde_json::from_slice(&bytes).map_err(|error| {
          rusqlite::Error::FromSqlConversionFailure(
            14,
            rusqlite::types::Type::Blob,
            Box::new(error),
          )
        })
      })
      .transpose()?;
    Ok(Self {
      id,
      account,
      signer: r.get(0)?,
      client: r.get(1)?,
      request: r.get(2)?,
      outbound_device: r.get(3)?,
      deadline: r.get(4)?,
      state: r.get(5)?,
      fence: r.get(6)?,
      lease,
      progress: JobProgress {
        user_signature: signature,
        ecdh_peer: r
          .get::<_, Option<Id>>(15)?
          .map(|peer| Hex32::from_bytes(&peer)),
      },
      completion_hash: r.get(16)?,
      response: r.get(17)?,
      session_applied: r.get(18)?,
      shared: r.get(19)?,
      approval_fence: r.get(20)?,
      approval_deadline: r.get(21)?,
      response_fence: r.get(22)?,
      approval_started_at: r.get(23)?,
    })
  }

  fn approval_wait(&self, now: u64) -> Option<Duration> {
    self
      .approval_started_at
      .map(|started| Duration::from_secs(now.saturating_sub(started)))
  }

  fn observe_claim(&self, now: u64) {
    if let Some(metrics) = crate::observability::metrics() {
      if self.lease.is_some_and(|old| old.expires_at <= now) {
        metrics.lease_expired();
      }
      metrics.job_claimed(self.id, Instant::now());
    }
  }

  fn closed(&self, now: u64) -> bool {
    self.deadline <= now
      || !matches!(
        self.state.as_str(),
        "queued" | "leased" | "awaiting_approval"
      )
  }

  fn check_audience(&self, device: Id) -> JobResult<()> {
    if self.outbound_device.is_some_and(|owner| owner != device) {
      return Err(JobError::NotFound);
    }
    Ok(())
  }

  fn snapshot(self, lease: LeaseRow) -> JobResult<ClaimedJob> {
    Ok(ClaimedJob {
      id: self.id,
      lease: lease.wire(self.fence),
      deadline: self.deadline,
      request: self
        .request
        .as_deref()
        .map(serde_json::from_slice)
        .transpose()?,
      client: self.client,
      signer_pair: lease.signer_pair,
      user_pair: lease.user_pair,
      progress: self.progress,
      client_generation: lease.client_generation,
      sync_head: lease.sync_head,
    })
  }
}

impl Store {
  pub(super) async fn job_work<T: Send + 'static>(
    &self,
    clock: Arc<dyn Clock>,
    work: impl FnOnce(&mut Database, u64) -> JobResult<T> + Send + 'static,
  ) -> JobResult<T> {
    self
      .run(move |db| {
        let result = work(db, clock.now());
        if let Err(JobError::Storage(error)) = &result {
          db.storage.note(error);
        }
        Ok(result)
      })
      .await?
  }

  /// Inserts an incoming job or merges observed relays for the same event.
  /// # Errors
  /// Rejects a blocked client, expired new job, closed scope or storage failure.
  pub async fn enqueue_job(&self, input: IncomingJob, clock: Arc<dyn Clock>) -> JobResult<Id> {
    self
      .job_work(clock, move |db, now| db.enqueue_job(input, None, now))
      .await
  }

  /// Reserves a private outbound job under the existing operation-ID contract.
  /// Claim the returned ID using the device that reserved it.
  /// # Errors
  /// Rejects stale authority, a conflicting operation ID, or a persistence failure.
  pub async fn reserve_outbound_job(
    &self,
    input: OutboundJobInput,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Id> {
    self
      .job_work(clock, move |db, now| db.reserve_outbound_job(&input, now))
      .await
  }

  /// Returns the existing live lease to its owner or grants a new fence.
  /// # Errors
  /// Rejects stale authority, closed jobs, live competing leases, or storage failure.
  pub async fn claim_job(
    &self,
    job: Id,
    account: Id,
    device: Id,
    pairs: ClaimPairs,
    clock: Arc<dyn Clock>,
  ) -> JobResult<ClaimedJob> {
    self
      .job_work(clock, move |db, now| {
        db.claim_job(job, account, device, pairs, now, None)
      })
      .await
  }

  /// Extends a current lease, up to the job deadline.
  /// # Errors
  /// Rejects a stale lease, invalid duration, closed job or storage failure.
  pub async fn renew_job(
    &self,
    access: JobAccess,
    seconds: u64,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Lease> {
    self
      .job_work(clock, move |db, now| db.renew_job(&access, seconds, now))
      .await
  }

  /// Ends the current lease and makes an incoming job eligible for redelivery.
  /// # Errors
  /// Rejects a stale lease or storage failure.
  pub async fn release_job(&self, access: JobAccess, clock: Arc<dyn Clock>) -> JobResult<()> {
    self
      .job_work(clock, move |db, now| {
        let (job, lease) = db.current_lease(&access, now)?;
        let state = if job.outbound_device.is_some() || db.is_job_follower(&job, lease)? {
          "cancelled"
        } else {
          "queued"
        };
        db.end_job_lease(&job, state, now)
      })
      .await
  }

  /// Closes an open job as an internal service operation.
  /// # Errors
  /// Rejects a closed scope, unknown job or storage failure.
  pub async fn cancel_job(&self, id: Id, account: Id, clock: Arc<dyn Clock>) -> JobResult<()> {
    self
      .job_work(clock, move |db, now| {
        db.check_job_scope(account, CounterKind::Account)?;
        let job = JobRow::load(&db.main, id, account)?;
        if matches!(
          job.state.as_str(),
          "queued" | "leased" | "awaiting_approval"
        ) {
          let state = if job.deadline <= now {
            "expired"
          } else {
            "cancelled"
          };
          db.end_job_lease(&job, state, now)?;
        }
        Ok(())
      })
      .await
  }

  /// Returns the outcome to an active device of the owning account.
  /// Shared outbound permits other devices to read a restricted outcome.
  /// # Errors
  /// Rejects stale authority, an unknown job or storage failure.
  pub async fn job_outcome(
    &self,
    id: Id,
    account: Id,
    device: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobOutcome> {
    self
      .job_work(clock, move |db, now| {
        db.check_job_device(account, device, now)?;
        let job = JobRow::load(&db.main, id, account)?;
        let shared_reader = job.shared && job.outbound_device.is_some_and(|owner| owner != device);
        if shared_reader {
          db.check_job_scope(account, CounterKind::LogHead)?;
        } else {
          job.check_audience(device)?;
        }
        db.check_job_journal(&job)?;
        let republication = db.follower_republication(&job)?;
        let approval = if job.closed(now) {
          None
        } else {
          job.approval_fence.map(|fence| ApprovalWait {
            fence,
            deadline: job.deadline,
          })
        };
        let state = if job.state == "expired_with_response" {
          JobOutcomeState::ExpiredWithResponse
        } else if job.state == "completed" || republication.is_some() {
          JobOutcomeState::Completed
        } else if job.closed(now) {
          if job.approval_fence.is_some() {
            return Err(JobError::DeadlinePending);
          }
          JobOutcomeState::Closed
        } else if approval.is_some() && job.lease.is_none_or(|lease| lease.expires_at <= now) {
          JobOutcomeState::AwaitingApproval
        } else {
          JobOutcomeState::Open
        };
        let (response, response_fence) = republication
          .map_or((job.response, job.response_fence), |(event, fence)| {
            (Some(event), Some(fence))
          });
        let disclose_response = !shared_reader || state == JobOutcomeState::Completed;
        Ok(JobOutcome {
          job_id: Hex32::from_bytes(&id),
          state,
          lease_expires_at: job
            .lease
            .filter(|lease| state == JobOutcomeState::Open && lease.expires_at > now)
            .map(|lease| lease.expires_at),
          approval: approval.filter(|_| !shared_reader),
          approval_deadline: (!shared_reader && state == JobOutcomeState::ExpiredWithResponse)
            .then_some(job.approval_deadline)
            .flatten(),
          response_fence: response_fence.filter(|_| disclose_response),
          user_signature: job.progress.user_signature.filter(|_| !shared_reader),
          response_event_id: response
            .filter(|_| disclose_response)
            .map(|id| Hex32::from_bytes(&id)),
          session_applied: job.session_applied,
        })
      })
      .await
  }

  /// Reads due queued jobs. U5 owns the timer and destination cooldowns.
  /// # Errors
  /// Returns an error during restore or if the query fails.
  pub async fn due_jobs(&self, limit: u32, clock: Arc<dyn Clock>) -> JobResult<Vec<DueJob>> {
    self
      .job_work(clock, move |db, now| db.due_jobs(limit, now))
      .await
  }

  /// Changes a schedule only if the snapshot still describes the queued job.
  /// # Errors
  /// Rejects closed scopes and storage failure.
  pub async fn reschedule_job(
    &self,
    observed: DueJob,
    due: Option<u64>,
    clock: Arc<dyn Clock>,
  ) -> JobResult<bool> {
    self
      .job_work(clock, move |db, now| {
        db.check_job_scope(observed.account, CounterKind::Account)?;
        Ok(
          db.main.execute(
            "UPDATE jobs SET next_push_at = ?1
         WHERE id = ?2 AND account_id = ?3 AND state = 'queued' AND fence = ?4
          AND next_push_at = ?5 AND deadline > ?6",
            params![
              due,
              observed.id,
              observed.account,
              observed.fence,
              observed.next_push_at,
              now
            ],
          )? == 1,
        )
      })
      .await
  }
}

impl Database {
  pub(super) fn check_job_scope(&self, account: Id, kind: CounterKind) -> JobResult<()> {
    if self.repair_blocked(account)?
      || self.scopes_closed(&[Scope {
        subject: account,
        kind,
      }])?
    {
      return Err(JobError::Unavailable);
    }
    Ok(())
  }

  pub(super) fn check_job_device(&self, account: Id, device: Id, now: u64) -> JobResult<()> {
    self.check_job_scope(account, CounterKind::Account)?;
    let belongs: bool = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM devices WHERE device_key = ?1 AND account_id = ?2)",
      params![device, account],
      |r| r.get(0),
    )?;
    if !belongs || self.device(&device, now)? != Device::Active {
      return Err(JobError::Forbidden);
    }
    Ok(())
  }

  fn check_job_pair(
    &self,
    job: &JobRow,
    device: Id,
    pair: Id,
    user: bool,
    now: u64,
  ) -> JobResult<()> {
    if user {
      self.check_job_scope(job.account, CounterKind::Ownership)?;
    }
    let active: bool = self.main.query_row(
      "SELECT EXISTS (
        SELECT 1 FROM enrollments e JOIN account_keys k USING (account_id, purpose)
        WHERE e.account_id = ?1 AND e.recipient = ?2 AND e.pair_id = ?3 AND e.phase = 'active'
        AND e.purpose = ?4 AND (?5 OR k.public_key = ?6)
        AND (e.interrupted_counterpart_expires_at IS NULL OR e.interrupted_counterpart_expires_at > ?7)
      )",
      params![job.account, device, pair, if user { "user" } else { "signer" }, user, job.signer, now],
      |r| r.get(0),
    )?;
    if !active || self.pair_revoked(&job.account, &device, &pair)? {
      return Err(JobError::Forbidden);
    }
    Ok(())
  }

  fn check_lease_pairs(&self, job: &JobRow, lease: LeaseRow, now: u64) -> JobResult<()> {
    self.check_job_pair(job, lease.device, lease.signer_pair, false, now)?;
    if let Some(pair) = lease.user_pair {
      self.check_job_pair(job, lease.device, pair, true, now)?;
    }
    Ok(())
  }

  fn current_lease(&mut self, access: &JobAccess, now: u64) -> JobResult<(JobRow, LeaseRow)> {
    self.check_job_device(access.account, access.device, now)?;
    self.check_job_scope(access.account, CounterKind::LogHead)?;
    // Complete a required epoch reset before any lease can be used.
    self.nonce_epoch()?;
    let job = JobRow::load(&self.main, access.job, access.account)?;
    job.check_audience(access.device)?;
    self.check_job_journal(&job)?;
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    if job.shared {
      self.check_job_signer(job.account, job.signer)?;
    }
    let lease = job
      .lease
      .filter(|lease| {
        lease.device == access.device
          && lease.id == access.lease.lease_id.to_bytes()
          && job.fence == access.lease.fence
          && lease.expires_at > now
      })
      .ok_or(JobError::LeaseLost)?;
    self.check_lease_pairs(&job, lease, now)?;
    Ok((job, lease))
  }

  fn enqueue_job(
    &mut self,
    mut input: IncomingJob,
    built_in_relay: Option<&str>,
    now: u64,
  ) -> JobResult<Id> {
    self.check_job_scope(input.account, CounterKind::Account)?;
    let signer = recipient(input.request.event.kind, &input.request.event.tags)?;
    let client = input.request.event.pubkey.to_bytes();
    self.check_job_route(input.account, signer, client)?;
    let limit = MAX_REQUEST_RELAYS - usize::from(built_in_relay.is_none());
    merge_relays(&mut input.request.relays, [], limit)?;
    let event_id = input.request.event.id.to_bytes();
    let mut job_key = [0; 64];
    job_key[..32].copy_from_slice(&input.account);
    job_key[32..].copy_from_slice(&event_id);
    let id = hash(&job_key);
    // P4a used the event ID directly. Preserve any outstanding jobs and their leases.
    if let Some((account, previous, state, id, previous_built_in)) = self
      .main
      .query_row(
        "SELECT account_id, request, state, id, built_in_relay FROM jobs
         WHERE id = ?1 OR (id = ?2 AND account_id = ?3 AND outbound_device IS NULL)
         ORDER BY id = ?1 DESC LIMIT 1",
        params![id, event_id, input.account],
        |r| {
          Ok((
            r.get::<_, Id>(0)?,
            r.get::<_, Option<Vec<u8>>>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Id>(3)?,
            r.get::<_, Option<String>>(4)?,
          ))
        },
      )
      .optional()?
    {
      let previous: Nip46Request =
        serde_json::from_slice(previous.as_deref().ok_or(JobError::Conflict)?)?;
      if account != input.account || previous.event != input.request.event {
        return Err(JobError::Conflict);
      }
      if matches!(state.as_str(), "queued" | "leased" | "awaiting_approval") {
        let limit =
          MAX_REQUEST_RELAYS - usize::from(previous_built_in.is_none() && built_in_relay.is_none());
        if built_in_relay.is_some()
          && let Some(previous_built_in) = previous_built_in
        {
          input.request.relays = vec![previous_built_in];
        }
        merge_relays(&mut input.request.relays, previous.relays, limit)?;
        self.main.execute(
          "UPDATE jobs SET request = ?1, built_in_relay = coalesce(built_in_relay, ?2) WHERE id = ?3",
          params![serde_json::to_vec(&input.request)?, built_in_relay, id],
        )?;
      }
      return Ok(id);
    }
    if input.deadline <= now {
      return Err(JobError::Closed);
    }
    self.main.execute(
      "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, next_push_at, built_in_relay, shared)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      params![
        id,
        input.account,
        signer,
        client,
        serde_json::to_vec(&input.request)?,
        input.deadline,
        input.next_push_at,
        built_in_relay,
        self.job_protocol == crate::config::JobProtocol::Shared,
      ],
    )?;
    self.job_wakes.pushes.notify_one();
    Ok(id)
  }

  fn check_job_route(&self, account: Id, signer: Id, client: Id) -> JobResult<()> {
    self.check_job_signer(account, signer)?;
    if session(&self.main, signer, client)?
      .is_some_and(|row| row.record.state == rime_api::ClientState::Blocked)
    {
      return Err(JobError::Forbidden);
    }
    Ok(())
  }

  pub(super) fn check_job_signer(&self, account: Id, signer: Id) -> JobResult<()> {
    let owns: bool = self.main.query_row(
      "SELECT count(*) = 1 AND max(account_id = ?1) = 1
       FROM account_keys WHERE purpose = 'signer' AND public_key = ?2",
      params![account, signer],
      |r| r.get(0),
    )?;
    if !owns {
      return Err(JobError::Forbidden);
    }
    Ok(())
  }

  fn reserve_outbound_job(&mut self, input: &OutboundJobInput, now: u64) -> JobResult<Id> {
    self.check_job_device(input.account, input.device, now)?;
    let operation = super::Operation {
      method: "POST".into(),
      target: "/v1/outbound".into(),
      body_hash: input.body_hash,
    };
    let previous =
      super::accounts::matching_operation(&self.main, &input.device, &input.op_id, &operation)
        .map_err(JobError::from)?
        .map_err(|_| JobError::Conflict)?;
    if let Some(id) = previous {
      return id
        .try_into()
        .map_err(|_| JobError::Storage(anyhow::anyhow!("invalid outbound operation result")));
    }
    self.check_job_route(input.account, input.signer, input.client)?;
    if input.deadline <= now {
      return Err(JobError::Closed);
    }
    let (account_count, device_count, account_expiry, device_expiry): (
      u32,
      u32,
      Option<u64>,
      Option<u64>,
    ) = self.main.query_row(
      "SELECT count(*), count(*) FILTER (WHERE outbound_device = ?2),
           min(deadline), min(deadline) FILTER (WHERE outbound_device = ?2)
         FROM jobs
         WHERE account_id = ?1 AND outbound_device IS NOT NULL AND deadline > ?3
           AND state IN ('queued', 'leased')",
      params![input.account, input.device, now],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let retry = account_expiry
      .filter(|_| account_count >= OUTBOUND_PER_ACCOUNT)
      .into_iter()
      .chain(device_expiry.filter(|_| device_count >= OUTBOUND_PER_DEVICE))
      .max();
    if let Some(retry) = retry {
      return Err(JobError::RateLimited(retry));
    }
    // An exact replay above can still recover a live lease at capacity.
    // Reject new reservations before inserting rows if a claim cannot use ECDH.
    signing::check_ecdh_budget(&self.main, input.account, now)?;
    let id: Id = random()?;
    let tx = self.main.transaction()?;
    tx.execute(
      "INSERT INTO jobs (id, account_id, signer_key, client_key, outbound_device, deadline, shared)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      params![
        id,
        input.account,
        input.signer,
        input.client,
        input.device,
        input.deadline,
        self.job_protocol == crate::config::JobProtocol::Shared,
      ],
    )?;
    super::accounts::insert_operation(&tx, &input.device, &input.op_id, &operation, &id)?;
    tx.commit()?;
    Ok(id)
  }

  pub(in crate::store) fn claim_job(
    &mut self,
    id: Id,
    account: Id,
    device: Id,
    pairs: ClaimPairs,
    now: u64,
    request: Option<&JobClaimRequest>,
  ) -> JobResult<ClaimedJob> {
    self.check_job_device(account, device, now)?;
    self.check_job_scope(account, CounterKind::LogHead)?;
    self.nonce_epoch()?;
    let job = JobRow::load(&self.main, id, account)?;
    job.check_audience(device)?;
    self.check_job_journal(&job)?;
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    if job.shared {
      self.check_job_signer(job.account, job.signer)?;
    }
    let live = job.lease.filter(|lease| lease.expires_at > now);
    let restart = request.and_then(|request| request.restart.as_ref());
    if restart.is_none() {
      match (
        job.approval_fence,
        request.and_then(|request| request.approval_fence),
      ) {
        (Some(_), None) => return Err(JobError::Conflict),
        (actual, given) if actual != given => return Err(JobError::LeaseLost),
        _ => {}
      }
    }
    if let Some(lease) = live {
      if lease.device != device {
        return Err(JobError::Held(lease.expires_at));
      }
      self.check_lease_pairs(&job, lease, now)?;
      if let Some(restart) = restart {
        if restart.lease_id.to_bytes() != lease.id || restart.fence != job.fence {
          return Err(JobError::LeaseLost);
        }
      } else {
        if self.interrupted_job_round(lease.id, job.progress.user_signature.is_some())? {
          self.end_job_lease(&job, "queued", now)?;
          return Err(JobError::LeaseLost);
        }
        return job.snapshot(lease);
      }
    } else if restart.is_some() {
      return Err(JobError::LeaseLost);
    }
    if pairs.seconds == 0 || (job.outbound_device.is_none() != pairs.user.is_some()) {
      return Err(JobError::Invalid);
    }
    let mut job = job;
    let lease = LeaseRow {
      id: random()?,
      device,
      signer_pair: pairs.signer,
      user_pair: pairs.user,
      expires_at: job.deadline.min(now.saturating_add(pairs.seconds)),
      client_generation: session(&self.main, job.signer, job.client)?
        .map_or(0, |r| r.record.generation),
      sync_head: self
        .main
        .query_row(
          "SELECT version FROM counters WHERE subject = ?1 AND kind = ?2",
          params![account, CounterKind::LogHead as i64],
          |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0),
    };
    self.check_lease_pairs(&job, lease, now)?;
    // Claim and B's ECDH admission run on the same writer. Check the shared
    // window before replacing the lease or deleting the previous rounds.
    if request.is_some() {
      self.check_claim_budget(&job, device, now)?;
    }
    let tx = self.main.savepoint()?;
    if let Some(old) = job.lease {
      drop_rounds(&tx, &old.id)?;
    }
    tx.execute("DELETE FROM job_authorizations WHERE job_id = ?1", [id])?;
    job.fence = tx.query_row(
      "UPDATE jobs SET state = 'leased', fence = fence + 1, next_push_at = NULL,
        lease_id = ?1, device_key = ?2, signer_pair = ?3, user_pair = ?4,
        lease_expires_at = ?5, client_generation = ?6, sync_head = ?7
       WHERE id = ?8 RETURNING fence",
      params![
        lease.id,
        device,
        pairs.signer,
        pairs.user,
        lease.expires_at,
        lease.client_generation,
        lease.sync_head,
        id
      ],
      |r| r.get(0),
    )?;
    tx.commit()?;
    job.observe_claim(now);
    if let Some(old) = job.lease {
      self.prune_job_nonces(old.id)?;
    }
    job.snapshot(lease)
  }

  /// Refuses the claim if the ECDH budget is spent. Nothing changes then, except
  /// that a request which waits for approval is announced to this device again.
  fn check_claim_budget(&self, job: &JobRow, device: Id, now: u64) -> JobResult<()> {
    let refused = signing::check_ecdh_budget(&self.main, job.account, now);
    if matches!(refused, Err(JobError::RateLimited(_))) && job.state == "awaiting_approval" {
      let room_at = signing::ecdh_room_at(&self.main, job.account, now)?;
      delivery::retry_refused_claim(&self.main, job.id, device, room_at, now)?;
    }
    refused
  }

  fn renew_job(&mut self, access: &JobAccess, seconds: u64, now: u64) -> JobResult<Lease> {
    let (job, mut lease) = self.current_lease(access, now)?;
    let seconds = if job.shared && job.outbound_device.is_none() {
      10
    } else {
      seconds
    };
    if seconds == 0 {
      return Err(JobError::Invalid);
    }
    lease.expires_at = lease
      .expires_at
      .max(job.deadline.min(now.saturating_add(seconds)));
    self.main.execute(
      "UPDATE jobs SET lease_expires_at = ?1 WHERE id = ?2",
      params![lease.expires_at, job.id],
    )?;
    Ok(lease.wire(job.fence))
  }

  fn end_job_lease(&mut self, job: &JobRow, state: &str, now: u64) -> JobResult<()> {
    let op = if state == "queued" {
      None
    } else {
      self.terminal_intent(job, state, None)?
    };
    let tx = self.main.savepoint()?;
    if let Some(lease) = job.lease {
      drop_rounds(&tx, &lease.id)?;
    }
    if state == "queued" {
      delivery::repeat_approval_push(&tx, job.id, now)?;
    }
    clear_lease(&tx, job.id, state, Some(now))?;
    let seq = shared::record_terminal_choice(&tx, job.id, op)?;
    tx.commit()?;
    // Inside a claim this was only a savepoint, and the claim can still roll back.
    // Its job waits for the timer.
    if state == "queued" && self.main.is_autocommit() {
      self.job_wakes.pushes.notify_one();
    }
    if let Some(metrics) = crate::observability::metrics() {
      if job.lease.is_some_and(|lease| lease.expires_at <= now) {
        metrics.lease_expired();
      }
      if state != "queued" {
        metrics.job_ended(job.id, None, None, job.approval_wait(now));
      }
    }
    self.confirm_terminal_choice(seq)?;
    if let Some(lease) = job.lease {
      self.prune_job_nonces(lease.id)?;
    }
    Ok(())
  }

  fn due_jobs(&self, limit: u32, now: u64) -> JobResult<Vec<DueJob>> {
    if self.in_safe_mode() {
      return Err(JobError::Unavailable);
    }
    let mut statement = self.main.prepare(
      "SELECT id, account_id, next_push_at, fence FROM jobs
       WHERE state = 'queued' AND next_push_at <= ?1 AND deadline > ?1
       ORDER BY next_push_at, id",
    )?;
    let rows = statement.query_map([now], |r| {
      Ok(DueJob {
        id: r.get(0)?,
        account: r.get(1)?,
        next_push_at: r.get(2)?,
        fence: r.get(3)?,
      })
    })?;
    let mut due = Vec::new();
    for row in rows {
      if due.len() == limit as usize {
        break;
      }
      let row = row?;
      if !self.scopes_closed(&[Scope {
        subject: row.account,
        kind: CounterKind::Account,
      }])? {
        due.push(row);
      }
    }
    Ok(due)
  }

  pub(super) fn close_interrupted_job_leases(&mut self) -> anyhow::Result<()> {
    if self.in_safe_mode() {
      return Ok(());
    }
    let ids = self
      .main
      .prepare("SELECT id, account_id FROM jobs WHERE state = 'leased'")?
      .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, account) in ids {
      let job = JobRow::load(&self.main, id, account)?;
      if let Some(lease) = job.lease
        && self.interrupted_job_round(lease.id, job.progress.user_signature.is_some())?
      {
        // No wall clock is needed: the job is due on the first timer tick.
        self.end_job_lease(&job, "queued", 0)?;
      }
    }
    Ok(())
  }
}

// Up to 16 external relays per B, plus the built-in relay.
const MAX_REQUEST_RELAYS: usize = 17;

fn merge_relays(
  relays: &mut Vec<String>,
  more: impl IntoIterator<Item = String>,
  limit: usize,
) -> JobResult<()> {
  relays.extend(more);
  relays.sort_unstable();
  relays.dedup();
  if relays.len() > limit {
    return Err(JobError::Invalid);
  }
  Ok(())
}

fn recipient(kind: u16, tags: &[Vec<String>]) -> JobResult<Id> {
  if kind != rime_core::KIND_NIP46 {
    return Err(JobError::Invalid);
  }
  let mut recipients = tags
    .iter()
    .filter(|tag| tag.first().is_some_and(|name| name == "p"));
  let recipient = recipients
    .next()
    .and_then(|tag| tag.get(1))
    .ok_or(JobError::Invalid)?;
  if recipients.next().is_some() {
    return Err(JobError::Invalid);
  }
  Ok(
    Hex32::try_from(recipient.clone())
      .map_err(|_| JobError::Invalid)?
      .to_bytes(),
  )
}

fn drop_rounds(tx: &Connection, lease: &Id) -> rusqlite::Result<()> {
  tx.execute("DELETE FROM job_ecdh_replies WHERE lease_id = ?1", [lease])?;
  tx.execute("DELETE FROM nonce_refs WHERE nonce_id IN (SELECT nonce_id FROM job_signing_rounds WHERE lease_id = ?1)", [lease])?;
  tx.execute(
    "DELETE FROM job_signing_rounds WHERE lease_id = ?1",
    [lease],
  )?;
  Ok(())
}

fn clear_lease(tx: &Connection, id: Id, state: &str, now: Option<u64>) -> rusqlite::Result<()> {
  let awaiting = state == "queued"
    && tx.query_row(
      "SELECT EXISTS (SELECT 1 FROM job_approval_waits WHERE job_id = ?1)",
      [id],
      |row| row.get::<_, bool>(0),
    )?;
  let state = if awaiting { "awaiting_approval" } else { state };
  tx.execute("DELETE FROM job_authorizations WHERE job_id = ?1", [id])?;
  if state != "queued" && state != "awaiting_approval" {
    tx.execute("DELETE FROM job_approval_waits WHERE job_id = ?1", [id])?;
    tx.execute("DELETE FROM job_approval_pushes WHERE job_id = ?1", [id])?;
  }
  if state != "queued" {
    tx.execute("DELETE FROM job_push_attempts WHERE job_id = ?1", [id])?;
  }
  tx.execute(
    "UPDATE jobs SET state = ?1, lease_id = NULL, device_key = NULL, signer_pair = NULL,
      user_pair = NULL, lease_expires_at = NULL, client_generation = NULL, sync_head = NULL,
      next_push_at = CASE WHEN ?1 = 'queued' AND outbound_device IS NULL THEN COALESCE(?2, 0) END,
      closed_at = CASE WHEN ?1 NOT IN ('queued', 'awaiting_approval') THEN ?2 END WHERE id = ?3",
    params![state, now, id],
  )?;
  Ok(())
}

pub(super) fn invalidate_leases(tx: &Connection) -> rusqlite::Result<()> {
  let leased = tx
    .prepare("SELECT id FROM jobs WHERE state = 'leased'")?
    .query_map([], |row| row.get(0))?
    .collect::<rusqlite::Result<Vec<Id>>>()?;
  for id in leased {
    // No wall clock is needed: the notice is due 15 seconds after the last one.
    delivery::repeat_approval_push(tx, id, 0)?;
  }
  clear_matching_leases(
    tx,
    "SELECT id, lease_id FROM jobs WHERE state = 'leased'",
    [],
    None,
  )
}

pub(super) fn revoke_leases(tx: &Connection, mark: Tombstone) -> rusqlite::Result<()> {
  clear_matching_leases(
    tx,
    "SELECT id, lease_id FROM jobs WHERE state = 'leased' AND account_id = ?1
     AND device_key = ?2 AND (?3 IS NULL OR ?3 IN (user_pair, signer_pair))",
    params![mark.account, mark.device, mark.pair],
    Some(mark.at),
  )
}

pub(super) fn close_pending_kit_leases(
  tx: &Connection,
  account: Id,
  now: u64,
) -> rusqlite::Result<()> {
  clear_matching_leases(
    tx,
    "SELECT id, lease_id FROM jobs WHERE state = 'leased' AND account_id = ?1
      AND device_key IN (SELECT device_key FROM devices WHERE account_id = ?1
        AND kit_generation IS NOT NULL AND state = 'revocation_pending')",
    [account],
    Some(now),
  )
}

pub(super) fn close_repair_jobs(tx: &Connection, account: Id, now: u64) -> rusqlite::Result<()> {
  let mut stmt = tx.prepare(
    "SELECT id, lease_id FROM jobs WHERE account_id = ?1
     AND state IN ('queued', 'leased', 'awaiting_approval')",
  )?;
  let jobs = stmt
    .query_map([account], |row| {
      Ok((row.get::<_, Id>(0)?, row.get::<_, Option<Id>>(1)?))
    })?
    .collect::<rusqlite::Result<Vec<_>>>()?;
  for (id, lease) in jobs {
    if let Some(lease) = lease {
      drop_rounds(tx, &lease)?;
    }
    clear_lease(tx, id, "cancelled", Some(now))?;
  }
  Ok(())
}

fn clear_matching_leases(
  tx: &Connection,
  query: &str,
  params: impl rusqlite::Params,
  now: Option<u64>,
) -> rusqlite::Result<()> {
  let mut statement = tx.prepare(query)?;
  let rows = statement
    .query_map(params, |r| Ok((r.get(0)?, r.get(1)?)))?
    .collect::<rusqlite::Result<Vec<(Id, Id)>>>()?;
  for (id, lease) in rows {
    drop_rounds(tx, &lease)?;
    clear_lease(tx, id, "queued", now)?;
  }
  Ok(())
}
