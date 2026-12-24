use std::sync::Arc;

use rime_api::{B64, Hex32, Hex64, JobCompleted, SessionUpdate, UserSignature};
use rime_core::{
  KeyPurpose, OsRng, PairId, PairShare, PublicKey, SignedEvent, UnsignedEvent,
  server::{
    Commitment, ConsumedSignNonce, PersistedSignNonce, SignNonceBinding, SignatureShare, Wire as _,
    aggregate, aggregate_id, commit_for_job, ecdh_partial, sign_event, sign_event_id,
  },
};
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{
  Clock, CounterKind, Database, Id, JobAccess, JobError, JobResult, JobRow, LeaseRow, Scope, Store,
  http::encode, recipient,
};
use crate::store::secrets::JOB_NONCE_PREFIX;

const ECDH_MAX_USES: u32 = 120;
const ECDH_WINDOW: u64 = 60;
/// The most that carrying out one request uses: the claim, and an encryption or
/// decryption. The request is encrypted, so the server cannot tell which it is.
const ECDH_REQUEST_USES: u32 = 2;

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

  fn binding(self, job: &JobRow, lease: LeaseRow) -> JobResult<JobNonceBinding> {
    Ok(JobNonceBinding {
      lease: lease.id,
      purpose: format!(
        "{}{}:{}:{}:{}:{}",
        lease_prefix(lease.id),
        Hex32::from_bytes(&job.account).as_str(),
        Hex32::from_bytes(&self.pair(lease)?).as_str(),
        Hex32::from_bytes(&job.id).as_str(),
        job.fence,
        self.name()
      ),
    })
  }
}

// Only the signing module can bind database-checked job and lease state.
pub(in crate::store) struct JobNonceBinding {
  lease: Id,
  purpose: String,
}

impl JobNonceBinding {
  pub(in crate::store) fn target(&self) -> &Id {
    &self.lease
  }

  pub(in crate::store) fn purpose(&self) -> &str {
    &self.purpose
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
  access: Box<JobAccess>,
  intent: SignIntent,
  authorization: SigningAuthorization,
}

enum SigningAuthorization {
  Normal(Option<super::shared::JobAuthorization>),
  Defer,
}

impl std::fmt::Debug for SigningTicket {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("SigningTicket").finish_non_exhaustive()
  }
}

impl SigningTicket {
  pub(super) fn check(&self, db: &mut Database, now: u64) -> JobResult<(JobRow, LeaseRow)> {
    let SigningAuthorization::Normal(expected) = &self.authorization else {
      return Err(JobError::Invalid);
    };
    let (job, lease) = self.check_consumed(db, now)?;
    match db.job_authorization(&job, lease, now) {
      Ok(current) if current.as_ref() == expected.as_ref() => Ok((job, lease)),
      Ok(_) | Err(JobError::Conflict) => {
        // Once T2 rejects the authorization, this lease cannot carry
        // another effect, even if its other nonce is still unconsumed.
        db.end_job_lease(&job, "queued", now)?;
        Err(JobError::Conflict)
      }
      Err(error) => Err(error),
    }
  }

  pub(super) fn check_defer(&self, db: &mut Database, now: u64) -> JobResult<(JobRow, LeaseRow)> {
    if !matches!(self.authorization, SigningAuthorization::Defer) {
      return Err(JobError::Invalid);
    }
    self.check_consumed(db, now)
  }

  fn check_consumed(&self, db: &mut Database, now: u64) -> JobResult<(JobRow, LeaseRow)> {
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

// Only a committed writer admission can construct the inputs to this computation.
struct EcdhPermit {
  share: PairShare,
  peer: PublicKey,
}

impl EcdhPermit {
  fn compute(self) -> JobResult<Vec<u8>> {
    let partial = ecdh_partial(&self.share, self.peer, &mut OsRng).map_err(anyhow::Error::from)?;
    Ok(partial.to_bytes().map_err(anyhow::Error::from)?)
  }
}

/// The message to sign with this lease's A or B pair.
#[derive(Debug)]
pub enum JobSignTarget {
  /// An A signature exposes only the event ID.
  User(Id),
  /// A B signature covers the NIP-46 response to this job's client.
  Response(UnsignedEvent),
}

/// Result of resolving the current round and committing T1.
#[derive(Debug)]
pub enum JobSigningStart {
  /// The round can sign its bound message once.
  Ready(Box<SigningRound>),
  /// A's signature was already fixed.
  Signed(UserSignature),
  /// The same lease and request body already completed the job.
  Completed(JobCompleted),
}

/// The server's signing material for one authorized message after T1.
pub struct SigningRound {
  ticket: SigningTicket,
  nonce: ConsumedSignNonce,
  share: PairShare,
  commitment: Commitment,
}

/// An A signature verified by aggregation and bound to its T1 ticket.
#[derive(Debug)]
pub struct VerifiedUserSignature {
  ticket: SigningTicket,
  signature: UserSignature,
}

impl std::fmt::Debug for SigningRound {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("SigningRound").finish_non_exhaustive()
  }
}

impl SigningRound {
  /// Signs the authorized event ID with A and verifies the aggregate.
  /// # Errors
  /// Rejects a B round or an invalid device contribution.
  pub fn sign_user(
    self,
    device: &Commitment,
    contribution: &SignatureShare,
  ) -> JobResult<VerifiedUserSignature> {
    if self.ticket.intent.purpose != SignPurpose::User {
      return Err(JobError::Invalid);
    }
    let event = self.ticket.intent.event;
    let own = sign_event_id(&self.share, self.nonce, &event, device, &self.commitment)
      .map_err(|_| JobError::Invalid)?;
    let sig = aggregate_id(
      &self.share,
      &event,
      device,
      &self.commitment,
      contribution,
      &own,
    )
    .map_err(|_| JobError::Invalid)?;
    Ok(VerifiedUserSignature {
      ticket: self.ticket,
      signature: UserSignature {
        event_id: Hex32::from_bytes(&event),
        sig: Hex64::from_bytes(&sig),
      },
    })
  }

  /// Signs and verifies the same B response checked in T1.
  /// # Errors
  /// Rejects an A round, a different message or an invalid device contribution.
  pub fn sign_response(
    self,
    event: &UnsignedEvent,
    device: &Commitment,
    contribution: &SignatureShare,
  ) -> JobResult<(SigningTicket, SignedEvent)> {
    if self.ticket.intent.purpose != SignPurpose::Response || self.ticket.intent.event != event.id()
    {
      return Err(JobError::Invalid);
    }
    let nonce = self
      .nonce
      .into_signer_nonce()
      .map_err(anyhow::Error::from)?;
    let own = sign_event(&self.share, nonce, event, device, &self.commitment)
      .map_err(|_| JobError::Invalid)?;
    let signed = aggregate(
      &self.share,
      event,
      device,
      &self.commitment,
      contribution,
      &own,
    )
    .map_err(|_| JobError::Invalid)?;
    Ok((self.ticket, signed))
  }
}

impl Store {
  /// Generates a nonce bound to the current lease or returns its existing offer.
  /// # Errors
  /// Rejects a stale lease, unavailable round, or an unsuccessful write.
  pub async fn offer_job_nonce(
    &self,
    access: JobAccess,
    purpose: SignPurpose,
    clock: Arc<dyn Clock>,
  ) -> JobResult<NonceOffer> {
    self
      .job_work(clock, move |db, now| {
        db.generate_job_nonce(&access, purpose, now)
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

  /// Resolves the current signing round from the lease and consumes its nonce.
  /// # Errors
  /// Rejects stale authorization, an invalid target, or failure to commit T1.
  pub async fn start_job_signature(
    &self,
    access: JobAccess,
    target: JobSignTarget,
    body_hash: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobSigningStart> {
    self
      .job_work(clock, move |db, now| {
        db.start_job_signature(access, target, body_hash, now, false)
      })
      .await
  }

  pub(crate) async fn start_response_signature(
    &self,
    access: JobAccess,
    event: UnsignedEvent,
    body_hash: Id,
    session_update: Option<SessionUpdate>,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobSigningStart> {
    self
      .job_work(clock, move |db, now| {
        if let Some(done) = db.replayed_completion(&access, body_hash, now)? {
          return Ok(JobSigningStart::Completed(done));
        }
        if session_update
          .as_ref()
          .is_some_and(|update| update.begin.is_some())
        {
          let (job, lease) = db.current_lease(&access, now)?;
          let previous = super::session(&db.main, job.signer, job.client)?;
          super::completion::check_session_begin(
            lease,
            previous.as_ref(),
            session_update.as_ref(),
          )?;
        }
        db.start_job_signature(
          access,
          JobSignTarget::Response(event),
          body_hash,
          now,
          false,
        )
      })
      .await
  }

  pub(crate) async fn start_expiry_signature(
    &self,
    access: JobAccess,
    event: UnsignedEvent,
    body_hash: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobSigningStart> {
    self
      .job_work(clock, move |db, now| {
        db.start_job_signature(access, JobSignTarget::Response(event), body_hash, now, true)
      })
      .await
  }

  pub(crate) async fn user_ecdh_reply(
    &self,
    access: JobAccess,
    peer: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<B64> {
    self
      .job_work(clock, move |db, now| {
        db.job_ecdh_reply(&access, SignPurpose::User, peer, now)
      })
      .await
  }

  /// Rechecks the lease and authorization and fixes the verified A signature (T2).
  /// # Errors
  /// Rejects stale authority, a nonmatching result, or a failed write.
  pub async fn finish_user_signature(
    &self,
    verified: VerifiedUserSignature,
    clock: Arc<dyn Clock>,
  ) -> JobResult<UserSignature> {
    self
      .job_work(clock, move |db, now| {
        db.finish_user_signature(verified, now)
      })
      .await
  }
}

impl Database {
  pub(super) fn generate_job_nonce(
    &mut self,
    access: &JobAccess,
    purpose: SignPurpose,
    now: u64,
  ) -> JobResult<NonceOffer> {
    let (job, lease) = self.current_lease(access, now)?;
    let share = self.load_job_share(purpose.pair(lease)?)?;
    let (nonce, commitment) = commit_for_job(&share, job.account, job.id, job.fence, &mut OsRng)
      .map_err(anyhow::Error::from)?;
    let commitment = commitment.to_bytes().map_err(anyhow::Error::from)?;
    self.offer_job_nonce(access, purpose, commitment.to_vec(), nonce.as_bytes(), now)
  }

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
      if !self.nonce_available(binding.target(), binding.purpose(), &offer.nonce_id)? {
        self.end_job_lease(&job, "queued", now)?;
        return Err(JobError::LeaseLost);
      }
      return Ok(offer);
    }
    let guard = self.job_nonce_guard(&job, lease, purpose)?;
    let nonce_id = self.issue_job_nonce(&binding, &guard, nonce, |tx, id| {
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

  fn start_job_signature(
    &mut self,
    access: JobAccess,
    target: JobSignTarget,
    body_hash: Id,
    now: u64,
    defer: bool,
  ) -> JobResult<JobSigningStart> {
    if matches!(target, JobSignTarget::Response(_))
      && let Some(done) = self.replayed_completion(&access, body_hash, now)?
    {
      return Ok(JobSigningStart::Completed(done));
    }
    let (job, lease) = self.current_lease(&access, now)?;
    self.check_job_owner(&job, lease)?;
    let authorization = if defer {
      if !job.shared || job.outbound_device.is_some() {
        return Err(JobError::Invalid);
      }
      SigningAuthorization::Defer
    } else {
      SigningAuthorization::Normal(self.job_authorization(&job, lease, now)?)
    };
    let (purpose, event) = match target {
      JobSignTarget::User(id) => {
        if let Some(signature) = job.progress.user_signature {
          return if signature.event_id.to_bytes() == id {
            Ok(JobSigningStart::Signed(signature))
          } else {
            Err(JobError::Conflict)
          };
        }
        (SignPurpose::User, id)
      }
      JobSignTarget::Response(event) => {
        if event.pubkey.to_bytes() != job.signer
          || recipient(event.kind, &event.tags)? != job.client
        {
          return Err(JobError::Invalid);
        }
        (SignPurpose::Response, event.id())
      }
    };
    let offer = self
      .load_nonce_offer(lease.id, purpose)?
      .ok_or(JobError::LeaseLost)?;
    let commitment = Commitment::from_bytes(&offer.commitment).map_err(anyhow::Error::from)?;
    let share = self.load_job_share(purpose.pair(lease)?)?;
    let intent = SignIntent {
      purpose,
      round: offer.nonce_id,
      event,
      body_hash,
    };
    match self.consume_job_signing_round(access, intent, authorization, now)? {
      SigningStart::Ready(ticket, nonce) => Ok(JobSigningStart::Ready(Box::new(SigningRound {
        ticket,
        nonce: *nonce,
        share,
        commitment,
      }))),
      SigningStart::Signed(signature) => Ok(JobSigningStart::Signed(signature)),
      SigningStart::Completed(done) => Ok(JobSigningStart::Completed(done)),
    }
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
    self.check_job_owner(&job, lease)?;
    let authorization = SigningAuthorization::Normal(self.job_authorization(&job, lease, now)?);
    self.consume_job_signing_round(access, intent, authorization, now)
  }

  fn consume_job_signing_round(
    &mut self,
    access: JobAccess,
    intent: SignIntent,
    authorization: SigningAuthorization,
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
    if !self.nonce_available(binding.target(), binding.purpose(), &intent.round)? {
      self.end_job_lease(&job, "queued", now)?;
      return Err(JobError::LeaseLost);
    }
    let guard = self.job_nonce_guard(&job, lease, intent.purpose)?;
    let consumed = self.consume_job_nonce(&binding, &intent.round, &guard, |tx| {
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
        SigningTicket {
          access: Box::new(access),
          intent,
          authorization,
        },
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
    verified: VerifiedUserSignature,
    now: u64,
  ) -> JobResult<UserSignature> {
    let VerifiedUserSignature { ticket, signature } = verified;
    let (job, lease) = ticket.check(self, now)?;
    self.check_job_owner(&job, lease)?;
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
      "DELETE FROM secret_nonces WHERE purpose GLOB ?1",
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
      "SELECT s.purpose, n.purpose, s.nonce_id,
              s.message_id IS NOT NULL OR n.consumed OR n.target IS NOT s.lease_id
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
    job: &JobRow,
    lease: LeaseRow,
    purpose: SignPurpose,
    peer: Id,
    now: u64,
  ) -> JobResult<EcdhPermit> {
    let pair = purpose.pair(lease)?;
    let fixed = check_ecdh_peer(job, purpose, peer)?;
    let peer_key = PublicKey::from_bytes(peer).map_err(|_| JobError::Invalid)?;
    let share = self.load_job_share(pair)?;
    let tx = self.main.savepoint()?;
    check_ecdh_budget(&tx, job.account, now)?;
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
    Ok(EcdhPermit {
      share,
      peer: peer_key,
    })
  }

  pub(super) fn job_ecdh_reply(
    &mut self,
    access: &JobAccess,
    purpose: SignPurpose,
    peer: Id,
    now: u64,
  ) -> JobResult<B64> {
    let (job, lease) = self.current_lease(access, now)?;
    if purpose == SignPurpose::User {
      self.check_job_owner(&job, lease)?;
      self.check_job_authorization(&job, lease, now)?;
    }
    check_ecdh_peer(&job, purpose, peer)?;
    let cached: Option<Vec<u8>> = self
      .main
      .query_row(
        "SELECT partial FROM job_ecdh_replies WHERE lease_id = ?1 AND purpose = ?2",
        params![lease.id, purpose.name()],
        |row| row.get(0),
      )
      .optional()?;
    if let Some(bytes) = cached {
      return encode(&bytes);
    }
    let permit = self.charge_job_ecdh(&job, lease, purpose, peer, now)?;
    let bytes = permit.compute()?;
    self.main.execute(
      "INSERT INTO job_ecdh_replies (lease_id, purpose, partial) VALUES (?1, ?2, ?3)",
      params![lease.id, purpose.name(), bytes.as_slice()],
    )?;
    encode(&bytes)
  }
}

pub(super) fn check_ecdh_budget(db: &Connection, account: Id, now: u64) -> JobResult<()> {
  let (count, oldest): (u32, Option<u64>) = db.query_row(
    "SELECT count(*), min(used_at) FROM job_ecdh_uses
     WHERE account_id = ?1 AND (?2 IS NULL OR used_at > ?2)",
    params![account, now.checked_sub(ECDH_WINDOW)],
    |r| Ok((r.get(0)?, r.get(1)?)),
  )?;
  if count >= ECDH_MAX_USES {
    return Err(JobError::RateLimited(
      oldest.unwrap_or(now).saturating_add(ECDH_WINDOW),
    ));
  }
  Ok(())
}

/// When enough uses have left the window for one whole request.
pub(super) fn ecdh_room_at(db: &Connection, account: Id, now: u64) -> JobResult<u64> {
  let last: Option<u64> = db
    .query_row(
      "SELECT used_at FROM job_ecdh_uses WHERE account_id = ?1
       ORDER BY used_at DESC LIMIT 1 OFFSET ?2",
      params![account, ECDH_MAX_USES - ECDH_REQUEST_USES],
      |row| row.get(0),
    )
    .optional()?;
  Ok(last.map_or(now, |last| last.saturating_add(ECDH_WINDOW)))
}

fn check_ecdh_peer(job: &JobRow, purpose: SignPurpose, peer: Id) -> JobResult<Option<Id>> {
  let fixed = match purpose {
    SignPurpose::User => job.progress.ecdh_peer.as_ref().map(Hex32::to_bytes),
    SignPurpose::Response => Some(job.client),
  };
  if fixed.is_some_and(|fixed| peer != fixed) {
    return Err(JobError::Conflict);
  }
  Ok(fixed)
}

fn lease_prefix(lease: Id) -> String {
  format!("{JOB_NONCE_PREFIX}{}:", Hex32::from_bytes(&lease).as_str())
}
