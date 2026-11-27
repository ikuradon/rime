use std::sync::Arc;

use axum::{
  Json,
  http::{Method, StatusCode},
  response::{IntoResponse as _, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rime_api::{
  B64, ErrorCode, Hex32, Hex64, JobClaimRequest, JobCompletion, JobRelease, JobStep, JobStepReply,
  LeaseRef, NostrEvent, StartOutboundRequest, UserSignature,
};
use rime_core::{
  PublicKey, UnsignedEvent,
  server::{Commitment, SignatureShare, Wire},
};
use serde::de::DeserializeOwned;
use tokio::sync::{Mutex, MutexGuard};

use crate::config::JobProtocol;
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
  let result = if matches!(request.action, Action::Complete | Action::Release) {
    // Carry watch changes through after a durable commit even if the HTTP
    // client's request future is cancelled.
    let api = api.clone();
    let body = body.to_vec();
    tokio::spawn(async move { dispatch(&api, key, request, &body).await })
      .await
      .unwrap_or(Err(JobError::Unavailable))
  } else {
    dispatch(api, key, request, body).await
  };
  result.map_err(|error| job_failure(error, api.clock.now()))
}

pub(super) async fn outbound(api: &Api, key: Id, body: &[u8]) -> Result<Response, Failure> {
  let work = async {
    let request: StartOutboundRequest = parse(body)?;
    let account = request.account_id.to_bytes();
    let clock = api.clock.clone();
    let job = api
      .store
      .reserve_http_outbound(key, request, hash(body), clock.clone())
      .await?;
    // An exact outbound retry is also a claim. Use the same stripe as
    // completion so an active T1–T2 round cannot be mistaken for a crash.
    let _operation = api.job_operations.lock(job).await;
    api
      .store
      .claim_http_outbound(job, account, key, clock)
      .await
  };
  work
    .await
    .map(|job| Json(job).into_response())
    .map_err(|error| job_failure(error, api.clock.now()))
}

async fn dispatch(api: &Api, key: Id, request: Request, body: &[u8]) -> Result<Response, JobError> {
  let Request { job, action } = request;
  let clock = api.clock.clone();
  let account = api.store.job_account(key, clock.clone()).await?;
  let access = |lease: LeaseRef| JobAccess {
    job,
    account,
    device: key,
    lease,
  };
  let step = if matches!(action, Action::Step) {
    match parse(body)? {
      JobStep::PrepareRelays { lease, relays } => {
        let runtime = api.job_relays.as_ref().ok_or(JobError::Unavailable)?;
        let reply = runtime
          .prepare(&api.store, clock, access(lease), &relays)
          .await?;
        return Ok(Json(reply).into_response());
      }
      step => Some(step),
    }
  } else {
    None
  };
  let _operation = api.job_operations.lock(job).await;
  match action {
    Action::Claim => {
      let request: JobClaimRequest = parse(body)?;
      if (request.restart.is_some() && request.approval_fence.is_some())
        || (api.store.job_protocol() == JobProtocol::Legacy
          && (request.restart.is_some() || request.approval_fence.is_some()))
      {
        return Err(JobError::Invalid);
      }
      let restart = request.restart.is_some();
      let _relays = match api.job_relays.as_ref().filter(|_| restart) {
        Some(runtime) => Some(runtime.lock().await),
        None => None,
      };
      let claim = api
        .store
        .claim_incoming_job(job, account, key, request, clock)
        .await?;
      if restart && let Some(runtime) = &api.job_relays {
        runtime.discard(job);
      }
      Ok(Json(claim).into_response())
    }
    Action::Outcome => {
      Ok(Json(api.store.job_outcome(job, account, key, clock).await?).into_response())
    }
    Action::Release => {
      let JobRelease { lease } = parse(body)?;
      let _relays = match &api.job_relays {
        Some(runtime) => Some(runtime.lock().await),
        None => None,
      };
      api.store.release_job(access(lease), clock).await?;
      if let Some(runtime) = &api.job_relays {
        runtime.discard(job);
      }
      Ok(StatusCode::NO_CONTENT.into_response())
    }
    Action::Complete => {
      let request: JobCompletion = parse(body)?;
      complete(api, access(request.lease.clone()), hash(body), request).await
    }
    Action::Step => {
      let reply = run_step(api, step.ok_or(JobError::Invalid)?, access, hash(body)).await?;
      Ok(Json(reply).into_response())
    }
  }
}

async fn run_step(
  api: &Api,
  step: JobStep,
  access: impl FnOnce(LeaseRef) -> JobAccess,
  body_hash: Id,
) -> Result<JobStepReply, JobError> {
  let clock = api.clock.clone();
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
          body_hash,
          submission,
        )
        .await?,
      }
    }
    JobStep::Republish {
      lease,
      response_event_id,
    } => {
      let access = access(lease);
      let job = access.job;
      let _relays = match &api.job_relays {
        Some(runtime) => Some(runtime.lock().await),
        None => None,
      };
      let done = api
        .store
        .republish_job(
          access,
          body_hash,
          response_event_id.to_bytes(),
          Vec::new(),
          clock,
        )
        .await?;
      if let Some(runtime) = &api.job_relays {
        runtime.discard(job);
      }
      JobStepReply::Republished {
        event_id: done.event_id,
      }
    }
    JobStep::PrepareRelays { .. } => return Err(JobError::Invalid),
    shared => return run_shared_step(api, shared, access, body_hash).await,
  };
  Ok(reply)
}

async fn run_shared_step(
  api: &Api,
  step: JobStep,
  access: impl FnOnce(LeaseRef) -> JobAccess,
  body_hash: Id,
) -> Result<JobStepReply, JobError> {
  if api.store.job_protocol() != JobProtocol::Shared {
    return Err(JobError::Invalid);
  }
  let clock = api.clock.clone();
  match step {
    JobStep::BindRequest {
      lease,
      request_key,
      request_digest,
    } => {
      let access = access(lease);
      api
        .store
        .bind_job_request(
          access,
          request_key.to_bytes(),
          request_digest.to_bytes(),
          clock,
        )
        .await
    }
    JobStep::Authorize {
      lease,
      sync_head,
      member_version,
      valid_before,
    } => {
      api
        .store
        .authorize_job(
          access(lease),
          sync_head,
          member_version,
          valid_before,
          clock,
        )
        .await
    }
    JobStep::Defer {
      lease,
      expiry_response,
      device_commitment,
      signature_share,
    } => {
      let access = access(lease);
      let _relays = match &api.job_relays {
        Some(runtime) => Some(runtime.lock().await),
        None => None,
      };
      if let Some(approval) = api
        .store
        .replayed_job_defer(access.clone(), body_hash, clock.clone())
        .await?
      {
        return Ok(JobStepReply::Deferred { approval });
      }
      let event = UnsignedEvent {
        pubkey: PublicKey::from_bytes(expiry_response.pubkey.to_bytes())
          .map_err(|_| JobError::Invalid)?,
        created_at: expiry_response.created_at,
        kind: expiry_response.kind,
        tags: expiry_response.tags,
        content: expiry_response.content,
      };
      let device = DeviceSignature::decode(&device_commitment, &signature_share)?;
      let JobSigningStart::Ready(round) = api
        .store
        .start_expiry_signature(access.clone(), event.clone(), body_hash, clock.clone())
        .await?
      else {
        return Err(JobError::Invalid);
      };
      let (ticket, signed) = round.sign_response(&event, &device.commitment, &device.share)?;
      let approval = api
        .store
        .finish_job_defer(
          access.clone(),
          ticket,
          body_hash,
          NostrEvent {
            id: Hex32::from_bytes(&signed.id),
            pubkey: expiry_response.pubkey,
            created_at: signed.event.created_at,
            kind: signed.event.kind,
            tags: signed.event.tags,
            content: signed.event.content,
            sig: Hex64::from_bytes(&signed.sig),
          },
          clock,
        )
        .await?;
      if let Some(runtime) = &api.job_relays {
        runtime.discard(access.job);
      }
      Ok(JobStepReply::Deferred { approval })
    }
    _ => Err(JobError::Invalid),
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
  let _relays = match &api.job_relays {
    Some(runtime) => Some(runtime.lock().await),
    None => None,
  };
  if let Some(done) = api
    .store
    .replayed_job_completion(access.clone(), body_hash, clock.clone())
    .await?
  {
    return Ok(Json(done).into_response());
  }
  let lease = api
    .store
    .job_relay_lease(access.clone(), clock.clone())
    .await?;
  if let Some(update) = &request.session {
    update.check_consistent().map_err(|_| JobError::Invalid)?;
    if let Some(relays) = &update.relays {
      if update.end.is_some() {
        return Err(JobError::Invalid);
      }
      api
        .job_relays
        .as_ref()
        .ok_or(JobError::Invalid)?
        .validate(&access, relays)?;
    }
  }
  if lease.outbound
    && !request
      .session
      .as_ref()
      .is_some_and(|update| update.begin.is_some() && update.relays.is_some())
  {
    return Err(JobError::Invalid);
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
      access.clone(),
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
        session: request.session.clone(),
      },
      clock,
    )
    .await?;
  if let Some(runtime) = &api.job_relays {
    runtime.completed(
      access.job,
      done.event_id.to_bytes(),
      lease,
      request.session.as_ref(),
    );
  }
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
    JobError::DeadlinePending => (ErrorCode::Unavailable, Some(1000)).into(),
    JobError::Storage(error) => Failure::store(error),
  }
}
