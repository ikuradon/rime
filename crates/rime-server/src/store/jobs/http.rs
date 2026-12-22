use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rime_api::{
  B64, Hex32, JobClaim, JobClaimRequest, LeaseRef, OutboundJob, StartOutboundRequest,
};
use rusqlite::{OptionalExtension as _, params};

use super::{
  ClaimPairs, Clock, Database, Device, Id, JobAccess, JobError, JobResult, JobRow,
  OutboundJobInput, SignPurpose, Store, delivery::JOB_LIFETIME,
};

pub(crate) const LEASE_SECONDS: u64 = 30;

pub(crate) fn encode(bytes: &[u8]) -> JobResult<B64> {
  B64::try_from(URL_SAFE_NO_PAD.encode(bytes)).map_err(|error| JobError::Storage(error.into()))
}

impl Store {
  pub(crate) async fn job_account(&self, key: Id, clock: Arc<dyn Clock>) -> JobResult<Id> {
    self
      .job_work(clock, move |db, now| db.active_job_account(key, now))
      .await
  }

  pub(crate) async fn claim_incoming_job(
    &self,
    id: Id,
    account: Id,
    device: Id,
    request: JobClaimRequest,
    clock: Arc<dyn Clock>,
  ) -> JobResult<JobClaim> {
    self
      .job_work(clock, move |db, now| {
        db.claim_incoming_job(id, account, device, &request, now)
      })
      .await
  }

  pub(crate) async fn reserve_http_outbound(
    &self,
    device: Id,
    request: StartOutboundRequest,
    body_hash: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Id> {
    self
      .job_work(clock, move |db, now| {
        db.reserve_http_outbound(device, &request, body_hash, now)
      })
      .await
  }

  pub(crate) async fn claim_http_outbound(
    &self,
    id: Id,
    account: Id,
    device: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<OutboundJob> {
    self
      .job_work(clock, move |db, now| {
        db.claim_http_outbound(id, account, device, now)
      })
      .await
  }
}

impl Database {
  fn reserve_http_outbound(
    &mut self,
    device: Id,
    request: &StartOutboundRequest,
    body_hash: Id,
    now: u64,
  ) -> JobResult<Id> {
    let account = self.active_job_account(device, now)?;
    if request.account_id.to_bytes() != account {
      return Err(JobError::Forbidden);
    }
    let client = request.client_key.to_bytes();
    rime_core::PublicKey::from_bytes(client).map_err(|_| JobError::Invalid)?;
    self.active_job_pair(account, device, "signer", now)?;
    let signer: Id = self
      .main
      .query_row(
        "SELECT public_key FROM account_keys WHERE account_id = ?1 AND purpose = 'signer'",
        [account],
        |row| row.get(0),
      )
      .optional()?
      .ok_or(JobError::Forbidden)?;
    self.reserve_outbound_job(
      &OutboundJobInput {
        account,
        device,
        op_id: request.op_id.to_bytes(),
        body_hash,
        signer,
        client,
        deadline: now.saturating_add(JOB_LIFETIME),
      },
      now,
    )
  }

  fn claim_http_outbound(
    &mut self,
    id: Id,
    account: Id,
    device: Id,
    now: u64,
  ) -> JobResult<OutboundJob> {
    self.check_job_device(account, device, now)?;
    let job = JobRow::load(&self.main, id, account)?;
    if job.outbound_device != Some(device) {
      return Err(JobError::NotFound);
    }
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    if job.fence != 0 && job.lease.is_none_or(|lease| lease.expires_at <= now) {
      return Err(JobError::LeaseLost);
    }
    let pairs = ClaimPairs {
      signer: self.active_job_pair(account, device, "signer", now)?,
      user: None,
      seconds: LEASE_SECONDS,
    };
    self.commit_claim_once(|db| db.offer_http_outbound(id, account, device, job.client, pairs, now))
  }

  fn offer_http_outbound(
    &mut self,
    id: Id,
    account: Id,
    device: Id,
    client: Id,
    pairs: ClaimPairs,
    now: u64,
  ) -> JobResult<OutboundJob> {
    let claim = self.claim_job(
      id,
      account,
      device,
      pairs,
      now,
      Some(&JobClaimRequest::default()),
    )?;
    let access = JobAccess {
      job: id,
      account,
      device,
      lease: LeaseRef {
        lease_id: claim.lease.lease_id.clone(),
        fence: claim.lease.fence,
      },
    };
    let signer_ecdh = self.job_ecdh_reply(&access, SignPurpose::Response, client, now)?;
    let signer_commitment = self.generate_job_nonce(&access, SignPurpose::Response, now)?;
    Ok(OutboundJob {
      job_id: Hex32::from_bytes(&id),
      lease: claim.lease,
      deadline: claim.deadline,
      signer_pair: Hex32::from_bytes(&claim.signer_pair),
      signer_ecdh,
      signer_commitment: encode(&signer_commitment.commitment)?,
      client_generation: claim.client_generation,
      sync_head: claim.sync_head,
    })
  }

  fn active_job_account(&self, key: Id, now: u64) -> JobResult<Id> {
    match self.device(&key, now)? {
      Device::Active => Ok(self.main.query_row(
        "SELECT account_id FROM devices WHERE device_key = ?1",
        [key],
        |row| row.get(0),
      )?),
      Device::Unknown => Err(JobError::Unauthorized),
      _ => Err(JobError::Forbidden),
    }
  }

  fn claim_incoming_job(
    &mut self,
    id: Id,
    account: Id,
    device: Id,
    request: &JobClaimRequest,
    now: u64,
  ) -> JobResult<JobClaim> {
    self.check_job_device(account, device, now)?;
    let job = JobRow::load(&self.main, id, account)?;
    if job.outbound_device.is_some() {
      return Err(JobError::NotFound);
    }
    if job.closed(now) {
      return Err(JobError::Closed);
    }
    let pairs = ClaimPairs {
      signer: self.active_job_pair(account, device, "signer", now)?,
      user: Some(self.active_job_pair(account, device, "user", now)?),
      seconds: if job.shared { 10 } else { LEASE_SECONDS },
    };
    self.commit_claim_once(|db| db.offer_incoming_job(id, account, device, pairs, request, now))
  }

  /// Runs a claim in one transaction per database and commits both before returning.
  ///
  /// The lease, the ECDH charge and the nonces are only useful to the device
  /// together, and nothing of them leaves the server before this returns. The
  /// steps inside use savepoints, so each still succeeds or fails as a whole.
  pub(in crate::store) fn commit_claim_once<T>(
    &mut self,
    work: impl FnOnce(&mut Self) -> JobResult<T>,
  ) -> JobResult<T> {
    // A required epoch reset commits on its own and cannot run inside the claim.
    self.nonce_epoch()?;
    self.main.execute_batch("BEGIN")?;
    let result = self
      .local
      .execute_batch("BEGIN")
      .map_err(JobError::from)
      .and_then(|()| work(self));
    // A refusal can have ended an interrupted lease, which must be kept.
    let saved = if matches!(result, Err(JobError::Storage(_))) {
      Ok(())
    } else {
      self.commit_claim()
    };
    let undone = [&self.local, &self.main].map(|db| {
      if db.is_autocommit() {
        Ok(())
      } else {
        db.execute_batch("ROLLBACK")
      }
    });
    saved?;
    undone.into_iter().collect::<rusqlite::Result<()>>()?;
    result
  }

  fn commit_claim(&self) -> rusqlite::Result<()> {
    // Nonces first, as in `issue_nonce_with`: a crash between the two leaves
    // unreferenced rows, or an old lease whose nonces are gone. Startup prunes
    // the former and closes the latter.
    self.local.execute_batch("COMMIT")?;
    #[cfg(test)]
    self.at("job_claim_local_committed");
    self.main.execute_batch("COMMIT")
  }

  fn offer_incoming_job(
    &mut self,
    id: Id,
    account: Id,
    device: Id,
    pairs: ClaimPairs,
    request: &JobClaimRequest,
    now: u64,
  ) -> JobResult<JobClaim> {
    let claim = self.claim_job(id, account, device, pairs, now, Some(request))?;
    let access = JobAccess {
      job: id,
      account,
      device,
      lease: LeaseRef {
        lease_id: claim.lease.lease_id.clone(),
        fence: claim.lease.fence,
      },
    };
    let signer_ecdh = self.job_ecdh_reply(&access, SignPurpose::Response, claim.client, now)?;
    let signer_commitment = self.generate_job_nonce(&access, SignPurpose::Response, now)?;
    let user_commitment = if claim.progress.user_signature.is_none() {
      Some(encode(
        &self
          .generate_job_nonce(&access, SignPurpose::User, now)?
          .commitment,
      )?)
    } else {
      None
    };
    let result = JobClaim {
      job_id: Hex32::from_bytes(&id),
      lease: claim.lease,
      deadline: claim.deadline,
      request: claim.request.ok_or(JobError::NotFound)?,
      signer_pair: Hex32::from_bytes(&claim.signer_pair),
      signer_ecdh,
      signer_commitment: encode(&signer_commitment.commitment)?,
      user_pair: Hex32::from_bytes(&claim.user_pair.ok_or(JobError::Forbidden)?),
      user_commitment,
      progress: claim.progress,
      client_generation: claim.client_generation,
      sync_head: claim.sync_head,
    };
    result
      .check_consistent()
      .map_err(|error| anyhow::anyhow!(error))?;
    Ok(result)
  }

  pub(super) fn active_job_pair(
    &self,
    account: Id,
    device: Id,
    purpose: &str,
    now: u64,
  ) -> JobResult<Id> {
    self
      .main
      .query_row(
        "SELECT pair_id FROM enrollments
       WHERE account_id = ?1 AND recipient = ?2 AND purpose = ?3 AND phase = 'active'
         AND (interrupted_counterpart_expires_at IS NULL OR interrupted_counterpart_expires_at > ?4)
       ORDER BY list_version DESC, id LIMIT 1",
        params![account, device, purpose, now],
        |row| row.get(0),
      )
      .optional()?
      .ok_or(JobError::Forbidden)
  }
}
