use std::sync::Arc;

use rime_api::{JobCompleted, UserSignature};
use rime_core::{
  KeyPurpose, PairId, PairShare,
  server::{Commitment, ConsumedSignNonce, PersistedSignNonce, SignNonceBinding, Wire as _},
};
use rusqlite::{OptionalExtension as _, params};

use super::{
  Clock, CounterKind, Database, Id, JobAccess, JobError, JobResult, JobRow, LeaseRow, Scope, Store,
};

/// A or B signature bound to a lease.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignPurpose {
  /// Sign an event ID with A.
  User,
  /// Sign the NIP-46 response with B.
  Response,
}

impl SignPurpose {
  fn name(self) -> &'static str {
    match self {
      Self::User => "user",
      Self::Response => "response",
    }
  }

  fn pair(self, lease: LeaseRow) -> JobResult<Id> {
    match self {
      Self::User => lease.user_pair.ok_or(JobError::Forbidden),
      Self::Response => Ok(lease.signer_pair),
    }
  }

  fn core_binding(self, job: &JobRow, lease: LeaseRow) -> JobResult<SignNonceBinding> {
    Ok(SignNonceBinding {
      account: job.account,
      pair: PairId::from_bytes(self.pair(lease)?),
      purpose: match self {
        Self::User => KeyPurpose::User,
        Self::Response => KeyPurpose::Signer,
      },
      job_id: job.id,
      fence: job.fence,
    })
  }

  fn binding(self, job: &JobRow, lease: LeaseRow) -> JobResult<String> {
    use rime_api::Hex32;
    Ok(format!(
      "{}{}:{}:{}:{}:{}",
      lease_prefix(lease.id),
      Hex32::from_bytes(&job.account).as_str(),
      Hex32::from_bytes(&self.pair(lease)?).as_str(),
      Hex32::from_bytes(&job.id).as_str(),
      job.fence,
      self.name()
    ))
  }
}

/// Public half of a durable signing round.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NonceOffer {
  /// Exact round ID to present to T1.
  pub nonce_id: Id,
  /// Public signing commitment, opaque bytes from the signing implementation.
  pub commitment: Vec<u8>,
}

/// What T1 is authorized to sign.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SignIntent {
  /// Signing key role.
  pub purpose: SignPurpose,
  /// Current round's ID from its offer.
  pub round: Id,
  /// Nostr event ID the caller has validated.
  pub event: Id,
  /// SHA-256 of the exact authenticated request body.
  pub body_hash: Id,
}

/// Opaque proof of a committed T1, consumed by T2.
pub struct SigningTicket {
  access: JobAccess,
  intent: SignIntent,
}

impl std::fmt::Debug for SigningTicket {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("SigningTicket").finish_non_exhaustive()
  }
}

impl SigningTicket {
  pub(super) fn check(&self, db: &mut Database, now: u64) -> JobResult<(JobRow, LeaseRow)> {
    let (job, lease) = db.current_lease(&self.access, now)?;
    let recorded: bool = db.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM job_signing_rounds s JOIN nonce_refs n USING (nonce_id)
       WHERE s.lease_id = ?1 AND s.purpose = ?2 AND s.nonce_id = ?3
         AND s.message_id = ?4 AND s.request_hash = ?5 AND n.consumed = 1)",
      params![
        lease.id,
        self.intent.purpose.name(),
        self.intent.round,
        self.intent.event,
        self.intent.body_hash
      ],
      |r| r.get(0),
    )?;
    if !recorded {
      return Err(JobError::LeaseLost);
    }
    Ok((job, lease))
  }

  pub(super) fn response_matches(&self, access: &JobAccess, event: Id, body_hash: Id) -> bool {
    self.intent.purpose == SignPurpose::Response
      && self.intent.event == event
      && self.intent.body_hash == body_hash
      && self.access.job == access.job
      && self.access.account == access.account
      && self.access.device == access.device
      && self.access.lease == access.lease
  }
}

/// Result of T1 or an idempotent retry.
pub enum SigningStart {
  /// This nonce left durable storage. Compute and verify the signature in
  /// memory, then pass the ticket to T2. Discard the nonce on any failure.
  Ready(SigningTicket, Box<ConsumedSignNonce>),
  /// A signature already fixed for this job and event.
  Signed(UserSignature),
  /// Completion already fixed by the same lease owner and request body.
  Completed(JobCompleted),
}

impl std::fmt::Debug for SigningStart {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::Ready(..) => f.write_str("SigningStart::Ready(..)"),
      Self::Signed(signature) => f
        .debug_tuple("SigningStart::Signed")
        .field(signature)
        .finish(),
      Self::Completed(result) => f
        .debug_tuple("SigningStart::Completed")
        .field(result)
        .finish(),
    }
  }
}

/// Account-wide sliding-window limit for cooperative ECDH.
#[derive(Clone, Copy, Debug)]
pub struct EcdhLimit {
  /// Maximum permits during the window, shared across devices, jobs and A/B.
  pub count: u32,
  /// Window length in seconds, from 1 through 172800.
  pub seconds: u64,
}

impl Store {
  /// Reads an authorized pair share for local signing or commitment generation.
  /// ECDH callers must obtain a recorded permit via [`Store::charge_job_ecdh`].
  /// # Errors
  /// Rejects closed jobs, stale authority and unavailable or corrupt shares.
  pub async fn job_pair_share(
    &self,
    access: JobAccess,
    purpose: SignPurpose,
    clock: Arc<dyn Clock>,
  ) -> JobResult<PairShare> {
    self
      .job_work(clock, move |db, now| {
        let (_, lease) = db.current_lease(&access, now)?;
        Ok(db.load_job_share(purpose.pair(lease)?)?)
      })
      .await
  }

  /// Persists a nonce and its public commitment, or returns the current offer.
  /// A caller may retry with a newly generated candidate. The existing offer
  /// wins, and only the selected nonce ever becomes reachable.
  /// # Errors
  /// Rejects a stale lease, unavailable round, or an unsuccessful write.
  pub async fn offer_job_nonce(
    &self,
    access: JobAccess,
    purpose: SignPurpose,
    commitment: Commitment,
    nonce: PersistedSignNonce,
    clock: Arc<dyn Clock>,
  ) -> JobResult<NonceOffer> {
    self
      .job_work(clock, move |db, now| {
        let commitment = commitment.to_bytes().map_err(anyhow::Error::from)?;
        db.offer_job_nonce(&access, purpose, commitment.to_vec(), nonce.as_bytes(), now)
      })
      .await
  }

  /// Reads the round ID and commitment for the current lease. U5 can use
  /// this to resolve a wire request that names the lease rather than the nonce.
  /// # Errors
  /// Rejects a stale lease or storage failure.
  pub async fn job_nonce_offer(
    &self,
    access: JobAccess,
    purpose: SignPurpose,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Option<NonceOffer>> {
    self
      .job_work(clock, move |db, now| {
        let (_, lease) = db.current_lease(&access, now)?;
        db.load_nonce_offer(lease.id, purpose)
      })
      .await
  }

  /// Durably consumes the current nonce (T1) and binds it to a message/body.
  /// # Errors
  /// Rejects a mismatched or lost round, closed job, stale authority or a failed write.
  pub async fn begin_job_signature(
    &self,
    access: JobAccess,
    intent: SignIntent,
    clock: Arc<dyn Clock>,
  ) -> JobResult<SigningStart> {
    self
      .job_work(clock, move |db, now| {
        db.begin_job_signature(access, intent, now)
      })
      .await
  }

  /// Rechecks the lease and authorization and fixes the verified A signature (T2).
  /// # Errors
  /// Rejects stale authority, a nonmatching result, or a failed write.
  pub async fn finish_user_signature(
    &self,
    ticket: SigningTicket,
    signature: UserSignature,
    clock: Arc<dyn Clock>,
  ) -> JobResult<UserSignature> {
    self
      .job_work(clock, move |db, now| {
        db.finish_user_signature(&ticket, signature, now)
      })
      .await
  }

  /// Records a permit before U5 computes a partial. B is bound to C, and
  /// the first admitted A peer is fixed for all subsequent leases.
  /// # Errors
  /// Rejects stale authority, a different peer, an exhausted budget or a failed write.
  pub async fn charge_job_ecdh(
    &self,
    access: JobAccess,
    purpose: SignPurpose,
    peer: Id,
    limit: EcdhLimit,
    clock: Arc<dyn Clock>,
  ) -> JobResult<()> {
    self
      .job_work(clock, move |db, now| {
        db.charge_job_ecdh(&access, purpose, peer, limit, now)
      })
      .await
  }
}

impl Database {
  pub(in crate::store) fn offer_job_nonce(
    &mut self,
    access: &JobAccess,
    purpose: SignPurpose,
    commitment: Vec<u8>,
    nonce: &[u8],
    now: u64,
  ) -> JobResult<NonceOffer> {
    let (job, lease) = self.current_lease(access, now)?;
    if purpose == SignPurpose::User && job.progress.user_signature.is_some() {
      return Err(JobError::Conflict);
    }
    let binding = purpose.binding(&job, lease)?;
    if let Some(offer) = self.load_nonce_offer(lease.id, purpose)? {
      if !self.nonce_available(&lease.id, &binding, &offer.nonce_id)? {
        self.end_job_lease(&job, "queued", now)?;
        return Err(JobError::LeaseLost);
      }
      return Ok(offer);
    }
    let guard = self.job_nonce_guard(&job, lease, purpose)?;
    let nonce_id = self.issue_nonce_with(&lease.id, &binding, &guard, nonce, |tx, id| {
      tx.execute(
        "INSERT INTO job_signing_rounds (lease_id, purpose, nonce_id, commitment) VALUES (?1, ?2, ?3, ?4)",
        params![lease.id, purpose.name(), id, commitment],
      )?;
      Ok(*id)
    })?;
    Ok(NonceOffer {
      nonce_id,
      commitment,
    })
  }

  fn load_nonce_offer(&self, lease: Id, purpose: SignPurpose) -> JobResult<Option<NonceOffer>> {
    Ok(self.main.query_row(
      "SELECT nonce_id, commitment FROM job_signing_rounds WHERE lease_id = ?1 AND purpose = ?2",
      params![lease, purpose.name()],
      |r| Ok(NonceOffer { nonce_id: r.get(0)?, commitment: r.get(1)? }),
    ).optional()?)
  }

  fn job_nonce_guard(
    &mut self,
    job: &JobRow,
    lease: LeaseRow,
    purpose: SignPurpose,
  ) -> JobResult<super::super::NonceGuard> {
    Ok(super::super::NonceGuard {
      epoch: self.nonce_epoch()?,
      scopes: vec![Scope {
        subject: job.account,
        kind: if purpose == SignPurpose::User {
          CounterKind::Ownership
        } else {
          CounterKind::Account
        },
      }],
      source: Some((job.account, lease.device, purpose.pair(lease)?)),
    })
  }

  pub(in crate::store) fn begin_job_signature(
    &mut self,
    access: JobAccess,
    intent: SignIntent,
    now: u64,
  ) -> JobResult<SigningStart> {
    if intent.purpose == SignPurpose::Response
      && let Some(result) = self.replayed_completion(&access, intent.body_hash, now)?
    {
      return Ok(SigningStart::Completed(result));
    }
    let (job, lease) = self.current_lease(&access, now)?;
    if intent.purpose == SignPurpose::User
      && let Some(signature) = job.progress.user_signature
    {
      if signature.event_id.to_bytes() != intent.event {
        return Err(JobError::Conflict);
      }
      return Ok(SigningStart::Signed(signature));
    }
    let exists: bool = self.main.query_row(
      "SELECT EXISTS (SELECT 1 FROM job_signing_rounds WHERE lease_id = ?1 AND purpose = ?2 AND nonce_id = ?3)",
      params![lease.id, intent.purpose.name(), intent.round], |r| r.get(0),
    )?;
    if !exists {
      return Err(JobError::LeaseLost);
    }
    let binding = intent.purpose.binding(&job, lease)?;
    if !self.nonce_available(&lease.id, &binding, &intent.round)? {
      self.end_job_lease(&job, "queued", now)?;
      return Err(JobError::LeaseLost);
    }
    let guard = self.job_nonce_guard(&job, lease, intent.purpose)?;
    let consumed = self.consume_nonce_with(&lease.id, &binding, &intent.round, &guard, |tx| {
      let changed = tx.execute(
        "UPDATE job_signing_rounds SET message_id = ?1, request_hash = ?2
         WHERE lease_id = ?3 AND purpose = ?4 AND nonce_id = ?5 AND message_id IS NULL",
        params![
          intent.event,
          intent.body_hash,
          lease.id,
          intent.purpose.name(),
          intent.round
        ],
      )?;
      anyhow::ensure!(changed == 1, "job signing round changed");
      Ok(())
    });
    let expected = intent.purpose.core_binding(&job, lease)?;
    match consumed.and_then(|bytes| Ok(PersistedSignNonce::open(&bytes, &expected)?)) {
      Ok(nonce) => Ok(SigningStart::Ready(
        SigningTicket { access, intent },
        Box::new(nonce),
      )),
      Err(error) => {
        self.end_job_lease(&job, "queued", now)?;
        Err(error.into())
      }
    }
  }

  fn finish_user_signature(
    &mut self,
    ticket: &SigningTicket,
    signature: UserSignature,
    now: u64,
  ) -> JobResult<UserSignature> {
    let (job, _) = ticket.check(self, now)?;
    if ticket.intent.purpose != SignPurpose::User
      || ticket.intent.event != signature.event_id.to_bytes()
    {
      return Err(JobError::Invalid);
    }
    let changed = self.main.execute(
      "UPDATE jobs SET user_signature = ?1 WHERE id = ?2 AND user_signature IS NULL",
      params![serde_json::to_vec(&signature)?, job.id],
    )?;
    if changed != 1 {
      return Err(JobError::Conflict);
    }
    Ok(signature)
  }

  pub(super) fn prune_job_nonces(&self, lease: Id) -> rusqlite::Result<()> {
    self.local.execute(
      "DELETE FROM secret_nonces WHERE purpose GLOB 'job-sign:*' AND purpose GLOB ?1",
      [format!("{}*", lease_prefix(lease))],
    )?;
    Ok(())
  }

  pub(super) fn interrupted_job_round(
    &self,
    lease: Id,
    user_signed: bool,
  ) -> rusqlite::Result<bool> {
    let mut stmt = self.main.prepare(
      "SELECT s.purpose, n.purpose, s.nonce_id, n.consumed
       FROM job_signing_rounds s LEFT JOIN nonce_refs n USING (nonce_id) WHERE s.lease_id = ?1",
    )?;
    let mut rows = stmt.query([lease])?;
    while let Some(row) = rows.next()? {
      if row.get::<_, String>(0)? == "user" && user_signed {
        continue;
      }
      let Some(purpose): Option<String> = row.get(1)? else {
        return Ok(true);
      };
      let id: Id = row.get(2)?;
      if row.get::<_, bool>(3)? || !self.local.query_row(
        "SELECT EXISTS (SELECT 1 FROM secret_nonces WHERE id = ?1 AND purpose = ?2 AND burning = 0)",
        params![id, purpose], |r| r.get::<_, bool>(0),
      )? {
        return Ok(true);
      }
    }
    Ok(false)
  }

  fn charge_job_ecdh(
    &mut self,
    access: &JobAccess,
    purpose: SignPurpose,
    peer: Id,
    limit: EcdhLimit,
    now: u64,
  ) -> JobResult<()> {
    if limit.count == 0 || !(1..=super::RETENTION).contains(&limit.seconds) {
      return Err(JobError::Invalid);
    }
    let (job, lease) = self.current_lease(access, now)?;
    let pair = purpose.pair(lease)?;
    let fixed = match purpose {
      SignPurpose::User => job.progress.ecdh_peer.map(|key| key.to_bytes()),
      SignPurpose::Response => Some(job.client),
    };
    if fixed.is_some_and(|fixed| peer != fixed) {
      return Err(JobError::Conflict);
    }
    let tx = self.main.transaction()?;
    let cutoff = now.checked_sub(limit.seconds);
    let (count, oldest): (u32, Option<u64>) = tx.query_row(
      "SELECT count(*), min(used_at) FROM job_ecdh_uses
       WHERE account_id = ?1 AND (?2 IS NULL OR used_at > ?2)",
      params![job.account, cutoff],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if count >= limit.count {
      return Err(JobError::RateLimited(
        oldest.unwrap_or(now).saturating_add(limit.seconds),
      ));
    }
    tx.execute(
      "INSERT INTO job_ecdh_uses (account_id, device_key, pair_id, job_id, fence, peer, used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      params![
        job.account,
        lease.device,
        pair,
        job.id,
        job.fence,
        peer,
        now
      ],
    )?;
    if purpose == SignPurpose::User && fixed.is_none() {
      tx.execute(
        "UPDATE jobs SET ecdh_peer = ?1 WHERE id = ?2",
        params![peer, job.id],
      )?;
    }
    tx.commit()?;
    Ok(())
  }
}

fn lease_prefix(lease: Id) -> String {
  format!("job-sign:{}:", rime_api::Hex32::from_bytes(&lease).as_str())
}
