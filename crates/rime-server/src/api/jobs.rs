use std::sync::Arc;

use axum::{
  Json,
  http::{Method, StatusCode},
  response::{IntoResponse as _, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rime_api::{
  B64, ErrorCode, Hex32, Hex64, JobClaimRequest, JobCompletion, JobRelease, JobStep, JobStepReply,
  LeaseRef, NostrEvent, UserSignature,
};
use rime_core::{
  PublicKey, UnsignedEvent,
  server::{Commitment, SignatureShare, Wire},
};
use serde::de::DeserializeOwned;
use tokio::sync::{Mutex, MutexGuard};

use crate::store::{
  Id, hash,
  jobs::{Completion, JobAccess, JobError, JobSignTarget, JobSigningStart, LEASE_SECONDS},
};

use super::{Api, Failure};

// Claim and step retries must not mistake a live T1–T2 operation for an
// interrupted round. The stripe includes claim, release and republish.
#[derive(Clone)]
pub(super) struct JobOperations(Arc<[Mutex<()>; 64]>);

impl Default for JobOperations {
  fn default() -> Self {
    Self(Arc::new(std::array::from_fn(|_| Mutex::new(()))))
  }
}

impl JobOperations {
  async fn lock(&self, job: Id) -> MutexGuard<'_, ()> {
    self.0[usize::from(job[0]) % self.0.len()].lock().await
  }
}

pub(super) struct Request {
  job: Id,
  action: Action,
}

enum Action {
  Claim,
  Step,
  Complete,
  Release,
  Outcome,
}

pub(super) fn route(method: &Method, target: &str) -> Result<Option<Request>, Failure> {
  let Some((job, action)) = target
    .strip_prefix("/v1/jobs/")
    .and_then(|path| path.split_once('/'))
  else {
    return Ok(None);
  };
  let action = match (method, action) {
    (&Method::POST, "claim") => Action::Claim,
    (&Method::POST, "steps") => Action::Step,
    (&Method::POST, "complete") => Action::Complete,
    (&Method::POST, "release") => Action::Release,
    (&Method::GET, "outcome") => Action::Outcome,
    _ => return Ok(None),
  };
  let job = Hex32::try_from(job.to_owned())
    .map_err(|_| ErrorCode::BadRequest)?
    .to_bytes();
  Ok(Some(Request { job, action }))
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, JobError> {
  serde_json::from_slice(body).map_err(|_| JobError::Invalid)
}

pub(super) async fn handle(
  api: &Api,
  key: Id,
  request: Request,
  body: &[u8],
) -> Result<Response, Failure> {
  dispatch(api, key, request, body)
    .await
    .map_err(|error| job_failure(error, api.clock.now()))
}

async fn dispatch(api: &Api, key: Id, request: Request, body: &[u8]) -> Result<Response, JobError> {
  let Request { job, action } = request;
  let clock = api.clock.clone();
  let account = api.store.job_account(key, clock.clone()).await?;
  let _operation = api.job_operations.lock(job).await;
  let access = |lease: LeaseRef| JobAccess {
    job,
    account,
    device: key,
    lease,
  };
  match action {
    Action::Claim => {
      let JobClaimRequest {} = parse(body)?;
      Ok(
        Json(
          api
            .store
            .claim_incoming_job(job, account, key, clock)
            .await?,
        )
        .into_response(),
      )
    }
    Action::Outcome => {
      Ok(Json(api.store.job_outcome(job, account, key, clock).await?).into_response())
    }
    Action::Release => {
      let JobRelease { lease } = parse(body)?;
      api.store.release_job(access(lease), clock).await?;
      Ok(StatusCode::NO_CONTENT.into_response())
    }
    Action::Complete => {
      let request: JobCompletion = parse(body)?;
      complete(api, access(request.lease.clone()), hash(body), request).await
    }
    Action::Step => {
      let step = parse(body)?;
      let reply = match step {
        JobStep::RenewLease { lease } => JobStepReply::RenewLease {
          lease: api
            .store
            .renew_job(access(lease), LEASE_SECONDS, clock)
            .await?,
        },
        JobStep::EcdhPartial { lease, peer } => JobStepReply::EcdhPartial {
          partial: api
            .store
            .user_ecdh_reply(access(lease), peer.to_bytes(), clock)
            .await?,
        },
        JobStep::SignUserEvent {
          lease,
          event_id,
          device_commitment,
          signature_share,
        } => {
          let submission = DeviceSignature::decode(&device_commitment, &signature_share)?;
          JobStepReply::SignUserEvent {
            signature: sign_user(
              api,
              access(lease),
              event_id.to_bytes(),
              hash(body),
              submission,
            )
            .await?,
          }
        }
        JobStep::Republish {
          lease,
          response_event_id,
        } => JobStepReply::Republished {
          event_id: api
            .store
            .republish_job(
              access(lease),
              hash(body),
              response_event_id.to_bytes(),
              Vec::new(),
              clock,
            )
            .await?
            .event_id,
        },
        JobStep::PrepareRelays { .. } => return Err(JobError::Invalid),
      };
      Ok(Json(reply).into_response())
    }
  }
}

struct DeviceSignature {
  commitment: Commitment,
  share: SignatureShare,
}

impl DeviceSignature {
  fn decode(commitment: &B64, share: &B64) -> Result<Self, JobError> {
    fn from_wire<T: Wire>(value: &B64) -> Result<T, JobError> {
      let bytes = URL_SAFE_NO_PAD
        .decode(value.as_str())
        .map_err(|_| JobError::Invalid)?;
      T::from_bytes(&bytes).map_err(|_| JobError::Invalid)
    }
    Ok(Self {
      commitment: from_wire(commitment)?,
      share: from_wire(share)?,
    })
  }
}

async fn sign_user(
  api: &Api,
  access: JobAccess,
  event_id: Id,
  body_hash: Id,
  device: DeviceSignature,
) -> Result<UserSignature, JobError> {
  let clock = api.clock.clone();
  let round = match api
    .store
    .start_job_signature(
      access,
      JobSignTarget::User(event_id),
      body_hash,
      clock.clone(),
    )
    .await?
  {
    JobSigningStart::Signed(signature) => return Ok(signature),
    JobSigningStart::Ready(round) => *round,
    JobSigningStart::Completed(_) => return Err(JobError::Invalid),
  };
  let signature = round.sign_user(&device.commitment, &device.share)?;
  api.store.finish_user_signature(signature, clock).await
}

async fn complete(
  api: &Api,
  access: JobAccess,
  body_hash: Id,
  request: JobCompletion,
) -> Result<Response, JobError> {
  let clock = api.clock.clone();
  if let Some(done) = api
    .store
    .replayed_job_completion(access.clone(), body_hash, clock.clone())
    .await?
  {
    return Ok(Json(done).into_response());
  }
  if let Some(update) = &request.session {
    update.check_consistent().map_err(|_| JobError::Invalid)?;
    if update.relays.is_some() {
      return Err(JobError::Invalid);
    }
  }
  let response = request.response;
  let event = UnsignedEvent {
    pubkey: PublicKey::from_bytes(response.pubkey.to_bytes()).map_err(|_| JobError::Invalid)?,
    created_at: response.created_at,
    kind: response.kind,
    tags: response.tags,
    content: response.content,
  };
  let device = DeviceSignature::decode(&request.device_commitment, &request.signature_share)?;
  let round = match api
    .store
    .start_response_signature(
      access.clone(),
      event.clone(),
      body_hash,
      request.session.clone(),
      clock.clone(),
    )
    .await?
  {
    JobSigningStart::Completed(done) => return Ok(Json(done).into_response()),
    JobSigningStart::Ready(round) => *round,
    JobSigningStart::Signed(_) => return Err(JobError::Invalid),
  };
  let (ticket, signed) = round.sign_response(&event, &device.commitment, &device.share)?;
  let done = api
    .store
    .finish_job(
      access,
      ticket,
      Completion {
        body_hash,
        event: NostrEvent {
          id: Hex32::from_bytes(&signed.id),
          pubkey: response.pubkey,
          created_at: signed.event.created_at,
          kind: signed.event.kind,
          tags: signed.event.tags,
          content: signed.event.content,
          sig: Hex64::from_bytes(&signed.sig),
        },
        relays: Vec::new(),
        session: request.session,
      },
      clock,
    )
    .await?;
  Ok(Json(done).into_response())
}

pub(super) fn job_failure(error: JobError, now: u64) -> Failure {
  let retry = |until: u64| Some(until.saturating_sub(now).saturating_mul(1000));
  match error {
    JobError::Unauthorized => ErrorCode::Unauthorized.into(),
    JobError::Forbidden => ErrorCode::Forbidden.into(),
    JobError::NotFound => ErrorCode::NotFound.into(),
    JobError::Closed => ErrorCode::JobClosed.into(),
    JobError::LeaseLost => ErrorCode::LeaseLost.into(),
    JobError::Held(until) => (ErrorCode::Conflict, retry(until)).into(),
    JobError::Conflict => ErrorCode::Conflict.into(),
    JobError::Invalid => ErrorCode::BadRequest.into(),
    JobError::RateLimited(until) => (ErrorCode::RateLimited, retry(until)).into(),
    JobError::SessionLimit => ErrorCode::RateLimited.into(),
    JobError::Unavailable => ErrorCode::Unavailable.into(),
    JobError::Storage(error) => Failure::store(error),
  }
}
