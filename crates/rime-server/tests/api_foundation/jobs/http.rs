use rime_api::{
  JobClaim, JobCompleted, JobCompletion, JobOutcome, JobRelease, JobStep, JobStepReply,
  UnsignedNostrEvent,
};
use rime_core::device::{EcdhPartial, ecdh_complete};

use super::*;

#[path = "shared.rs"]
mod shared;

impl Fixture {
  async fn job_http(
    &self,
    device: &DeviceKey,
    id: Id,
    action: &str,
    body: Vec<u8>,
  ) -> (StatusCode, Vec<u8>) {
    let id = Hex32::from_bytes(&id);
    signed_at(
      &self.app,
      device,
      if action == "outcome" { "GET" } else { "POST" },
      &format!("/v1/jobs/{}/{action}", id.as_str()),
      body,
      self.files.clock.now(),
    )
    .await
  }

  pub(super) async fn job_post(
    &self,
    id: Id,
    action: &str,
    body: &impl Serialize,
  ) -> (StatusCode, Vec<u8>) {
    self
      .job_http(&self.device, id, action, serde_json::to_vec(body).unwrap())
      .await
  }

  async fn claim_http(&self, id: Id) -> JobClaim {
    ok(
      &self
        .job_http(&self.device, id, "claim", b"{}".to_vec())
        .await,
    )
  }

  pub(super) async fn outcome_http(&self, id: Id) -> JobOutcome {
    ok(&self.job_http(&self.device, id, "outcome", vec![]).await)
  }

  async fn republish_http(&self, id: Id, response_event_id: Hex32) -> JobStepReply {
    let request = JobStep::Republish {
      lease: lease(&self.claim_http(id).await),
      response_event_id,
    };
    ok(&self.job_post(id, "steps", &request).await)
  }

  fn completion(&self, claim: &JobClaim) -> JobCompletion {
    self.completion_with_content(claim, "opaque answer".into())
  }

  fn completion_with_content(&self, claim: &JobClaim, content: String) -> JobCompletion {
    let event = UnsignedEvent {
      pubkey: self.b.share.public_key(),
      created_at: self.files.clock.now(),
      kind: KIND_NIP46,
      tags: vec![vec!["p".into(), self.client.public_key().to_hex()]],
      content,
    };
    let (nonce, device) = commit(&self.b.share, &mut OsRng);
    let server = decoded(&claim.signer_commitment);
    let share = sign_event(&self.b.share, nonce, &event, &device, &server).unwrap();
    JobCompletion {
      lease: lease(claim),
      response: UnsignedNostrEvent {
        pubkey: Hex32::from_bytes(&event.pubkey.to_bytes()),
        created_at: event.created_at,
        kind: event.kind,
        tags: event.tags,
        content: event.content,
      },
      device_commitment: wire(&device),
      signature_share: wire(&share),
      session: None,
    }
  }

  fn user_step(&self, claim: &JobClaim) -> JobStep {
    let event = UnsignedEvent {
      pubkey: self.a.share.public_key(),
      created_at: NOW,
      kind: 1,
      tags: vec![],
      content: "device-only event body".into(),
    };
    let (nonce, device) = commit(&self.a.share, &mut OsRng);
    let server = decoded(claim.user_commitment.as_ref().unwrap());
    let share = sign_event(&self.a.share, nonce, &event, &device, &server).unwrap();
    JobStep::SignUserEvent {
      lease: lease(claim),
      event_id: Hex32::from_bytes(&event.id()),
      device_commitment: wire(&device),
      signature_share: wire(&share),
    }
  }
}

fn lease(claim: &JobClaim) -> LeaseRef {
  LeaseRef {
    lease_id: claim.lease.lease_id.clone(),
    fence: claim.lease.fence,
  }
}

fn nonce_count(f: &Fixture) -> u64 {
  f.local()
    .query_row("SELECT count(*) FROM secret_nonces", [], |r| r.get(0))
    .unwrap()
}

#[tokio::test]
async fn blocked_connect_completion_can_retry_with_an_error_response() {
  let f = Fixture::new().await;
  let id = f.enqueue("approval awaiting signature").await;
  let claim = f.claim_http(id).await;
  let block = rime_api::EndSessionRequest {
    account_id: Hex32::from_bytes(&f.account),
    client_key: Hex32::from_bytes(&f.client_id()),
    op_id: Hex32::from_bytes(&random()),
    end: SessionEnd::Block,
    expected_generation: 0,
  };
  let result: rime_api::ClientSession = ok(
    &signed_at(
      &f.app,
      &f.device,
      "POST",
      "/v1/sessions/end",
      serde_json::to_vec(&block).unwrap(),
      NOW,
    )
    .await,
  );
  assert_eq!(result.state, ClientState::Blocked);

  let mut denied = f.completion(&claim);
  denied.session = Some(SessionUpdate {
    begin: Some(SessionBegin {
      client_generation: claim.client_generation,
    }),
    end: None,
    relays: None,
  });
  let before = nonce_count(&f);
  failure(
    &f.job_post(id, "complete", &denied).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(nonce_count(&f), before);
  assert_eq!(
    f.store.job_outbox(10, f.files.clock.clone()).await.unwrap(),
    []
  );
  let completed: JobCompleted = ok(&f.job_post(id, "complete", &f.completion(&claim)).await);
  assert_eq!(
    f.store.job_outbox(10, f.files.clock.clone()).await.unwrap()[0]
      .event
      .id,
    completed.event_id,
  );
}

fn decode_partial(peer: PublicKey, value: &B64) -> EcdhPartial {
  EcdhPartial::from_bytes(peer, &URL_SAFE_NO_PAD.decode(value.as_str()).unwrap()).unwrap()
}

fn fill_ecdh_window(f: &Fixture, id: Id, claim: &JobClaim) {
  f.main()
    .execute(
      "WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 119)
     INSERT INTO job_ecdh_uses (account_id, device_key, pair_id, job_id, fence, peer, used_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 FROM n",
      rusqlite::params![
        f.account,
        f.device_id(),
        f.pairs().signer,
        id,
        claim.lease.fence,
        f.client_id(),
        NOW
      ],
    )
    .unwrap();
}

#[tokio::test]
async fn http_claim_renew_release_and_deadline() {
  let f = Fixture::new().await;
  let id = f.enqueue("claim").await;
  let first = f.claim_http(id).await;
  assert_eq!(first, f.claim_http(id).await);
  assert!(first.check_consistent().is_ok());
  assert_eq!(first.signer_pair.to_bytes(), f.pairs().signer);
  assert_eq!(first.user_pair.to_bytes(), f.pairs().user.unwrap());
  let client = PublicKey::from_bytes(f.client_id()).unwrap();
  let partial = decode_partial(client, &first.signer_ecdh);
  ecdh_complete(&f.b.share, client, &partial).unwrap();
  f.files.clock.set(NOW + 15);
  let renew = JobStep::RenewLease {
    lease: lease(&first),
  };
  let reply: JobStepReply = ok(&f.job_post(id, "steps", &renew).await);
  let expiry = NOW + 45;
  assert_eq!(
    reply,
    JobStepReply::RenewLease {
      lease: rime_api::Lease {
        expires_at: expiry,
        ..first.lease.clone()
      },
    }
  );
  assert_eq!(f.outcome_http(id).await.lease_expires_at, Some(expiry));
  f.files.clock.set(expiry);
  let next = f.claim_http(id).await;
  assert_eq!(next.lease.fence, first.lease.fence + 1);
  assert_ne!(next.signer_commitment, first.signer_commitment);
  failure(
    &f.job_post(id, "steps", &renew).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(
    f.job_post(
      id,
      "release",
      &JobRelease {
        lease: lease(&next)
      }
    )
    .await
    .0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(nonce_count(&f), 0);
  assert_eq!(f.outcome_http(id).await.lease_expires_at, None);
  f.files.clock.set(NOW + 120);
  failure(
    &f.job_http(&f.device, id, "claim", b"{}".to_vec()).await,
    StatusCode::GONE,
    ErrorCode::JobClosed,
  );
  assert_eq!(f.outcome_http(id).await.state, JobOutcomeState::Closed);
}

#[tokio::test]
async fn http_user_signature_and_ecdh_are_fixed_across_leases() {
  let f = Fixture::new().await;
  let id = f.enqueue("sign and ecdh").await;
  let first = f.claim_http(id).await;
  let peer = Hex32::from_bytes(&f.client_id());
  let step = JobStep::EcdhPartial {
    lease: lease(&first),
    peer: peer.clone(),
  };
  let partial_reply: JobStepReply = ok(&f.job_post(id, "steps", &step).await);
  assert_eq!(
    partial_reply,
    ok::<JobStepReply>(&f.job_post(id, "steps", &step).await)
  );
  let JobStepReply::EcdhPartial { partial } = partial_reply else {
    panic!("missing partial")
  };
  let peer_key = PublicKey::from_bytes(peer.to_bytes()).unwrap();
  ecdh_complete(&f.a.share, peer_key, &decode_partial(peer_key, &partial)).unwrap();
  let forbidden_peer = Hex32::from_bytes(&Keys::generate().public_key().to_bytes());
  let other_peer = JobStep::EcdhPartial {
    lease: lease(&first),
    peer: forbidden_peer.clone(),
  };
  failure(
    &f.job_post(id, "steps", &other_peer).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );

  let user = f.user_step(&first);
  let reply: JobStepReply = ok(&f.job_post(id, "steps", &user).await);
  assert_eq!(
    reply,
    ok::<JobStepReply>(&f.job_post(id, "steps", &user).await)
  );
  let JobStepReply::SignUserEvent { signature } = reply else {
    panic!("missing signature")
  };
  assert_eq!(
    f.outcome_http(id).await.user_signature,
    Some(signature.clone())
  );
  f.files.clock.set(first.lease.expires_at);
  let next = f.claim_http(id).await;
  assert!(next.check_consistent().is_ok());
  assert_eq!(next.progress.user_signature, Some(signature));
  assert!(next.user_commitment.is_none());
  assert_eq!(next.progress.ecdh_peer, Some(peer.clone()));
  failure(
    &f.job_post(id, "steps", &user).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let wrong = JobStep::EcdhPartial {
    lease: lease(&next),
    peer: forbidden_peer,
  };
  failure(
    &f.job_post(id, "steps", &wrong).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let fixed = JobStep::EcdhPartial {
    lease: lease(&next),
    peer,
  };
  assert_eq!(f.job_post(id, "steps", &fixed).await.0, StatusCode::OK);
}

#[tokio::test]
async fn http_completion_replays_and_next_day_republish_checks_client() {
  let f = Fixture::new().await;
  let id = f.enqueue("original").await;
  let first = f.claim_http(id).await;
  let complete = f.completion(&first);
  let mut wrong_client = complete.clone();
  wrong_client.response.tags[0][1] = Keys::generate().public_key().to_hex();
  failure(
    &f.job_post(id, "complete", &wrong_client).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(nonce_count(&f), 2);

  let done: JobCompleted = ok(&f.job_post(id, "complete", &complete).await);
  let original = f
    .store
    .job_outbox(10, f.files.clock.clone())
    .await
    .unwrap()
    .remove(0);
  f.store
    .ack_job_delivery(original.clone(), f.files.clock.clone())
    .await
    .unwrap();
  f.files.clock.set(NOW + 24 * 3600);
  assert_eq!(
    ok::<JobCompleted>(&f.job_post(id, "complete", &complete).await),
    done
  );
  failure(
    &f.job_post(id, "complete", &wrong_client).await,
    StatusCode::GONE,
    ErrorCode::JobClosed,
  );
  assert_eq!(
    f.outcome_http(id).await.response_event_id,
    Some(done.event_id.clone())
  );
  assert_eq!(
    f.store.job_outbox(10, f.files.clock.clone()).await.unwrap(),
    []
  );

  let now = f.files.clock.now();
  let other_client = incoming_job(
    f.account,
    f.signer(),
    &Keys::generate(),
    "different client",
    now,
    now + 120,
  );
  let other = f
    .store
    .enqueue_job(other_client, f.files.clock.clone())
    .await
    .unwrap();
  let wrong = JobStep::Republish {
    lease: lease(&f.claim_http(other).await),
    response_event_id: done.event_id.clone(),
  };
  failure(
    &f.job_post(other, "steps", &wrong).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(f.outcome_http(other).await.state, JobOutcomeState::Open);

  let successor = f.enqueue("successor").await;
  let republished = JobStepReply::Republished {
    event_id: done.event_id.clone(),
  };
  assert_eq!(
    f.republish_http(successor, done.event_id.clone()).await,
    republished
  );
  let deliveries = f.store.job_outbox(10, f.files.clock.clone()).await.unwrap();
  assert_eq!(deliveries.len(), 1);
  assert_eq!(deliveries[0].event, original.event);
  let outcome = f.outcome_http(successor).await;
  assert_eq!(outcome.state, JobOutcomeState::Completed);
  assert_eq!(outcome.response_event_id, Some(done.event_id));
  assert_eq!(outcome.response_fence, None);
  assert!(!outcome.session_applied);

  // J2 was delivered a day after J1. Another day later J1 has aged out,
  // but looking up J2 still leads to the same signed answer.
  let clock = f.files.clock.clone();
  f.store
    .ack_job_delivery(deliveries[0].clone(), clock.clone())
    .await
    .unwrap();
  clock.set(NOW + 48 * 3600);
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  let j2 = f.outcome_http(successor).await;
  let j3 = f.enqueue("duplicate after delivery of successor").await;
  assert_eq!(
    f.republish_http(j3, j2.response_event_id.unwrap()).await,
    republished
  );
  assert_eq!(
    f.store.job_outbox(10, clock).await.unwrap()[0].event,
    original.event
  );
}

#[tokio::test]
async fn http_rejects_unauthorized_devices_and_stale_owners() {
  let f = Fixture::new().await;
  let (second, _, _) = f.second_device().await;
  let outsider = DeviceKey::generate(&mut OsRng);
  let id = f.enqueue("restricted").await;
  let first = f.claim_http(id).await;
  let reply = f.job_http(&second, id, "claim", b"{}".to_vec()).await;
  failure(&reply, StatusCode::CONFLICT, ErrorCode::Conflict);
  let detail: ApiError = serde_json::from_slice(&reply.1).unwrap();
  assert_eq!(detail.error.retry_after_ms, Some(30_000));

  let body = serde_json::to_vec(&f.user_step(&first)).unwrap();
  failure(
    &f.job_http(&second, id, "steps", body.clone()).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  failure(
    &f.job_http(&outsider, id, "outcome", vec![]).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  create(&f.app, &outsider).await;
  failure(
    &f.job_http(&outsider, id, "outcome", vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let (a_ticket, a) = dkg(&f.app, &outsider, KeyPurpose::User).await;
  let (b_ticket, b) = dkg(&f.app, &outsider, KeyPurpose::Signer).await;
  activate(&f.app, &outsider, &a_ticket, &a).await;
  activate(&f.app, &outsider, &b_ticket, &b).await;
  failure(
    &f.job_http(&outsider, id, "outcome", vec![]).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  f.main()
    .execute(
      "UPDATE devices SET state = 'revocation_pending', kit_generation = 1, revocation_at = ?1
     WHERE device_key = ?2",
      rusqlite::params![NOW + 72 * 3600, key_id(&second).to_bytes()],
    )
    .unwrap();
  failure(
    &f.job_http(&second, id, "outcome", vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  f.main()
    .execute(
      "UPDATE devices SET state = 'active', kit_generation = NULL, revocation_at = NULL
     WHERE device_key = ?1",
      [key_id(&second).to_bytes()],
    )
    .unwrap();
  assert_eq!(nonce_count(&f), 2);
  f.store
    .revoke(Tombstone {
      account: f.account,
      device: f.device_id(),
      pair: None,
      at: NOW,
    })
    .await
    .unwrap();
  failure(
    &f.job_http(&f.device, id, "steps", body).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let next: JobClaim = ok(&f.job_http(&second, id, "claim", b"{}".to_vec()).await);
  assert_eq!(next.lease.fence, first.lease.fence + 1);
}

#[tokio::test]
async fn http_jobs_enforce_json_shape_and_body_limit() {
  let (f, service) = Fixture::with_service().await;
  let id = f.enqueue("bad shapes").await;
  for body in [
    br#"{"device_key":"unexpected"}"#.to_vec(),
    vec![b' '; 64 * 1024 + 1],
  ] {
    failure(
      &f.job_http(&f.device, id, "claim", body).await,
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    );
  }
  let claim = f.claim_http(id).await;
  let prepare = JobStep::PrepareRelays {
    lease: lease(&claim),
    relays: vec![],
  };
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &prepare).await),
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![],
      rejected: vec![]
    },
  );
  let mut step = serde_json::to_value(JobStep::RenewLease {
    lease: lease(&claim),
  })
  .unwrap();
  step["lease"]["owner"] = serde_json::json!(key_id(&f.device));
  failure(
    &f.job_post(id, "steps", &step).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  service.abort();
}

#[tokio::test]
async fn http_ecdh_denial_never_fixes_a_peer_or_returns_a_partial() {
  let f = Fixture::new().await;
  let id = f.enqueue("ECDH quota").await;
  let claim = f.claim_http(id).await;
  fill_ecdh_window(&f, id, &claim);
  let step = JobStep::EcdhPartial {
    lease: lease(&claim),
    peer: Hex32::from_bytes(&f.client_id()),
  };
  let response = f.job_post(id, "steps", &step).await;
  failure(
    &response,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  let detail: ApiError = serde_json::from_slice(&response.1).unwrap();
  assert_eq!(detail.error.retry_after_ms, Some(60_000));
  assert_eq!(f.claim_http(id).await, claim);
}

#[tokio::test]
async fn http_rate_limited_claim_leaves_queued_and_expired_leases_unchanged() {
  let f = Fixture::new().await;
  let expired = f.enqueue("expiring lease").await;
  let first = f.claim_http(expired).await;
  fill_ecdh_window(&f, expired, &first);
  let queued = f.enqueue("queued within the same account").await;
  f.files.clock.set(first.lease.expires_at);

  let stored = |id: Id| -> (u64, Option<Id>, Option<u64>) {
    f.main()
      .query_row(
        "SELECT fence, lease_id, next_push_at FROM jobs WHERE id = ?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
      )
      .unwrap()
  };
  for id in [queued, expired] {
    let before = stored(id);
    let response = f.job_http(&f.device, id, "claim", b"{}".to_vec()).await;
    failure(
      &response,
      StatusCode::TOO_MANY_REQUESTS,
      ErrorCode::RateLimited,
    );
    let detail: ApiError = serde_json::from_slice(&response.1).unwrap();
    assert_eq!(detail.error.retry_after_ms, Some(30_000));
    assert_eq!(stored(id), before);
  }
  assert_eq!(nonce_count(&f), 2);

  f.files.clock.set(NOW + 60);
  assert_eq!(f.claim_http(queued).await.lease.fence, 1);
  assert_eq!(
    f.claim_http(expired).await.lease.fence,
    first.lease.fence + 1
  );
}

#[tokio::test]
async fn http_invalid_signature_contributions_burn_the_round() {
  let f = Fixture::new().await;
  for route in ["steps", "complete"] {
    let id = f.enqueue(route).await;
    let claim = f.claim_http(id).await;
    let submission = || {
      if route == "steps" {
        serde_json::to_value(f.user_step(&claim)).unwrap()
      } else {
        serde_json::to_value(f.completion(&claim)).unwrap()
      }
    };
    let mut invalid = submission();
    // A well-formed contribution from a different commitment passes wire
    // decoding but fails signature verification, after T1.
    invalid["signature_share"] = submission()["signature_share"].clone();
    failure(
      &f.job_post(id, route, &invalid).await,
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    );
    assert_eq!(nonce_count(&f), 1);
    assert!(f.outcome_http(id).await.user_signature.is_none());
    assert!(f.outcome_http(id).await.response_event_id.is_none());
    failure(
      &f.job_post(id, route, &invalid).await,
      StatusCode::CONFLICT,
      ErrorCode::LeaseLost,
    );
    assert_eq!(nonce_count(&f), 0);
  }
}

#[tokio::test]
async fn http_correct_lease_id_with_wrong_fence_does_not_burn_a_nonce() {
  let f = Fixture::new().await;
  let id = f.enqueue("mismatched fence").await;
  let claim = f.claim_http(id).await;
  let request = f.completion(&claim);
  let mut stale = request.clone();
  stale.lease.fence += 1;
  failure(
    &f.job_post(id, "complete", &stale).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(nonce_count(&f), 2);
  assert_eq!(f.job_post(id, "complete", &request).await.0, StatusCode::OK);
}

#[tokio::test]
async fn http_release_retry_cannot_release_the_replacement_lease() {
  let f = Fixture::new().await;
  let id = f.enqueue("lost release reply").await;
  let first = f.claim_http(id).await;
  let release = JobRelease {
    lease: lease(&first),
  };
  assert_eq!(
    f.job_post(id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  failure(
    &f.job_post(id, "release", &release).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let second = f.claim_http(id).await;
  failure(
    &f.job_post(id, "release", &release).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(f.claim_http(id).await, second);
}

#[tokio::test]
async fn http_republish_retry_returns_the_result_without_requeueing_acked_delivery() {
  let f = Fixture::new().await;
  let original = f.enqueue("original request").await;
  let claim = f.claim_http(original).await;
  let done: JobCompleted = ok(
    &f.job_post(original, "complete", &f.completion(&claim))
      .await,
  );
  let clock = f.files.clock.clone();
  let delivery = f
    .store
    .job_outbox(1, clock.clone())
    .await
    .unwrap()
    .remove(0);
  assert!(
    f.store
      .ack_job_delivery(delivery, clock.clone())
      .await
      .unwrap()
  );
  let next = f.enqueue("duplicate request").await;
  let republish = JobStep::Republish {
    lease: lease(&f.claim_http(next).await),
    response_event_id: done.event_id,
  };
  let replied: JobStepReply = ok(&f.job_post(next, "steps", &republish).await);
  let delivery = f
    .store
    .job_outbox(1, clock.clone())
    .await
    .unwrap()
    .remove(0);
  assert!(
    f.store
      .ack_job_delivery(delivery, clock.clone())
      .await
      .unwrap()
  );
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(next, "steps", &republish).await),
    replied
  );
  assert_eq!(f.store.job_outbox(1, clock).await.unwrap(), []);
}

#[tokio::test]
async fn http_enrolling_device_cannot_claim_or_read_outcome() {
  let f = Fixture::new().await;
  let enrolling = DeviceKey::generate(&mut OsRng);
  start(
    &f.app,
    &f.device,
    reshare_spec(&enrolling, &f.a, KeyPurpose::User, &known(&f.a)),
  )
  .await;
  let id = f.enqueue("not available to enrolling device").await;
  for (action, body) in [("claim", b"{}".to_vec()), ("outcome", vec![])] {
    failure(
      &f.job_http(&enrolling, id, action, body).await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
  }
  assert_eq!(f.claim_http(id).await.lease.fence, 1);
}

#[tokio::test]
async fn http_parallel_claims_grant_one_lease() {
  let f = Fixture::new().await;
  let (second, _, _) = f.second_device().await;
  let id = f.enqueue("competing claims").await;
  let (first, second) = tokio::join!(
    f.job_http(&f.device, id, "claim", b"{}".to_vec()),
    f.job_http(&second, id, "claim", b"{}".to_vec()),
  );
  let (won, held) = if first.0 == StatusCode::OK {
    (first, second)
  } else {
    (second, first)
  };
  assert_eq!(ok::<JobClaim>(&won).lease.fence, 1);
  failure(&held, StatusCode::CONFLICT, ErrorCode::Conflict);
  let detail: ApiError = serde_json::from_slice(&held.1).unwrap();
  assert_eq!(detail.error.retry_after_ms, Some(30_000));
}

#[tokio::test]
async fn http_parallel_signature_retries_return_the_fixed_result() {
  let f = Fixture::new().await;
  let id = f.enqueue("parallel signature retries").await;
  let claim = f.claim_http(id).await;
  let user = f.user_step(&claim);
  let (first, second) = tokio::join!(
    f.job_post(id, "steps", &user),
    f.job_post(id, "steps", &user),
  );
  assert_eq!(ok::<JobStepReply>(&first), ok::<JobStepReply>(&second));
  assert_eq!(nonce_count(&f), 1);

  let completion = f.completion(&claim);
  let (first, second) = tokio::join!(
    f.job_post(id, "complete", &completion),
    f.job_post(id, "complete", &completion),
  );
  assert_eq!(ok::<JobCompleted>(&first), ok::<JobCompleted>(&second));
  assert_eq!(nonce_count(&f), 0);
  assert_eq!(
    f.store
      .job_outbox(10, f.files.clock.clone())
      .await
      .unwrap()
      .len(),
    1
  );
}

#[tokio::test]
async fn http_t1_consumption_survives_t2_failure_and_restore() {
  let f = Fixture::new().await;
  let id = f.enqueue("T1 stops before T2").await;
  let mut claim = f.claim_http(id).await;
  let backed_up_response = f.completion(&claim);
  let backup = f.files.root.join("http-jobs-backup.db");
  f.store.backup(backup.clone(), NOW).await.unwrap();
  for (column, route) in [("user_signature", "steps"), ("response_id", "complete")] {
    let body = if route == "steps" {
      serde_json::to_vec(&f.user_step(&claim)).unwrap()
    } else {
      serde_json::to_vec(&f.completion(&claim)).unwrap()
    };
    // Force the T2 write to abort after the HTTP request has committed T1.
    f.main().execute_batch(&format!(
      "CREATE TRIGGER stop_job_t2 BEFORE UPDATE OF {column} ON jobs BEGIN SELECT RAISE(ABORT, 'stop T2'); END;"
    )).unwrap();
    failure(
      &f.job_http(&f.device, id, route, body.clone()).await,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
    assert_eq!(nonce_count(&f), 1);
    assert!(f.outcome_http(id).await.user_signature.is_none());
    assert!(f.outcome_http(id).await.response_event_id.is_none());
    f.main().execute_batch("DROP TRIGGER stop_job_t2").unwrap();
    failure(
      &f.job_http(&f.device, id, route, body).await,
      StatusCode::CONFLICT,
      ErrorCode::LeaseLost,
    );
    assert_eq!(nonce_count(&f), 0);
    let next = f.claim_http(id).await;
    assert_eq!(claim.lease.fence + 1, next.lease.fence);
    assert_ne!(claim.signer_commitment, next.signer_commitment);
    assert_ne!(claim.user_commitment, next.user_commitment);
    claim = next;
  }

  let Fixture {
    files,
    app,
    store,
    device,
    ..
  } = f;
  drop(app);
  drop(store);
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let path = format!("/v1/jobs/{}/complete", claim.job_id.as_str());
  let body = serde_json::to_vec(&backed_up_response).unwrap();
  failure(
    &signed(&app, &device, "POST", &path, body.clone()).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(store.confirm_restore().await.unwrap());
  failure(
    &signed(&app, &device, "POST", &path, body).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let path = format!("/v1/jobs/{}/claim", claim.job_id.as_str());
  let restored: JobClaim = ok(&signed(&app, &device, "POST", &path, b"{}".to_vec()).await);
  assert_eq!(restored.lease.fence, backed_up_response.lease.fence + 1);
  assert_ne!(restored.lease.lease_id, backed_up_response.lease.lease_id);
}
