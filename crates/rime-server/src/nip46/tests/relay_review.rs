use rime_api::{EndSessionRequest, SessionEnd};

use super::*;
use crate::store::jobs::OutboundJobInput;

fn hub() -> Arc<TestHub> {
  Arc::new(TestHub {
    inner: Hub::default(),
    waiting: None,
  })
}

async fn fixture() -> (Fixture, Arc<TestHub>) {
  let hub = hub();
  let fixture = Fixture::new(hub.clone(), Router::new(), loopback(&[LOCAL, SECOND])).await;
  (fixture, hub)
}

fn active_device(fixture: &Fixture) -> DeviceKey {
  let device = DeviceKey::generate(&mut OsRng);
  fixture
    .files
    .db()
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, 'second device', ?3, 0, 'active')",
      params![device.public_key().to_bytes(), ACCOUNT, fixture.clock.now()],
    )
    .unwrap();
  device
}

async fn prepared_outbound(fixture: &Fixture, client: &Keys) -> (OutboundJob, JobCompletion) {
  let job = fixture.outbound(client).await;
  let reply: JobStepReply = ok(fixture.prepare(&job.job_id, &job.lease, &[LOCAL]).await);
  assert_eq!(
    reply,
    JobStepReply::PrepareRelays {
      ready: vec![LOCAL.into()],
      failed: vec![],
      rejected: vec![],
    }
  );
  let completion = outbound_completion(fixture, client, &job);
  (job, completion)
}

fn outbound_completion(fixture: &Fixture, client: &Keys, job: &OutboundJob) -> JobCompletion {
  fixture.completion(
    client,
    &job.lease,
    &job.signer_commitment,
    "answer".into(),
    Some(SessionUpdate {
      begin: Some(SessionBegin {
        client_generation: job.client_generation,
      }),
      ..relay_list(&[LOCAL])
    }),
  )
}

#[tokio::test]
async fn relay_attempt_limit_precedes_dns_and_uses_normalized_url() {
  let hub = hub();
  let policy = RelayDestinationPolicy::new(["localhost:9000"], false);
  let fixture = Fixture::new(hub, Router::new(), policy.clone()).await;
  let claim = fixture
    .intake(&Keys::generate(), RelayRef::BuiltIn, "DNS attempts")
    .await;
  let candidate = "wss://localhost:9000";
  for _ in 0..2 {
    let _: JobStepReply = ok(
      fixture
        .prepare(&claim.job_id, &claim.lease, &[candidate])
        .await,
    );
  }
  assert_eq!(policy.dns_lookups(), 2);
  failure(
    fixture
      .prepare(&claim.job_id, &claim.lease, &["WSS://LOCALHOST:9000/"])
      .await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  assert_eq!(policy.dns_lookups(), 2);
}

#[tokio::test]
async fn prepare_and_outbound_enforce_the_shared_body_limit() {
  let (fixture, hub) = fixture().await;
  let client = Keys::generate();
  let claim = fixture
    .intake(&client, RelayRef::BuiltIn, "body limit")
    .await;
  let mut body = serde_json::to_vec(&JobStep::PrepareRelays {
    lease: reference(&claim.lease),
    relays: vec!["ws://invalid.test".into()],
  })
  .unwrap();
  let limit = 64 * 1024;
  body.resize(limit, b' ');
  let target = format!("/v1/jobs/{}/steps", claim.job_id.as_str());
  let reply: JobStepReply = ok(
    fixture
      .post_bytes_as(&fixture.device, &target, body.clone())
      .await,
  );
  assert_eq!(
    reply,
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![],
      rejected: vec!["ws://invalid.test".into()],
    }
  );
  body.push(b' ');
  failure(
    fixture.post_bytes_as(&fixture.device, &target, body).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(hub.inner.next_watch.load(Ordering::Relaxed), 0);

  let mut body = serde_json::to_vec(&outbound_request(&client)).unwrap();
  body.resize(limit + 1, b' ');
  failure(
    fixture
      .post_bytes_as(&fixture.device, "/v1/outbound", body)
      .await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(fixture.files.jobs(), 1);
}

#[tokio::test]
async fn outbound_reservations_are_bounded_per_device_and_account() {
  let (fixture, _) = fixture().await;
  let client = Keys::generate();
  let request = outbound_request(&client);
  let first: OutboundJob = ok(fixture.post("/v1/outbound", &request).await);
  for _ in 0..3 {
    fixture.outbound(&client).await;
  }
  let next = outbound_request(&client);
  failure(
    fixture.post("/v1/outbound", &next).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  assert_eq!(
    ok::<OutboundJob>(fixture.post("/v1/outbound", &request).await),
    first
  );
  assert_eq!(fixture.files.jobs(), 4);
  let release = JobRelease {
    lease: reference(&first.lease),
  };
  assert_eq!(
    fixture.job(&first.job_id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );

  for count in [4, 4, 4, 1] {
    let device = active_device(&fixture);
    for _ in 0..count {
      fixture
        .store
        .reserve_outbound_job(
          OutboundJobInput {
            account: ACCOUNT,
            device: device.public_key().to_bytes(),
            op_id: crate::kms::random().unwrap(),
            body_hash: [3; 32],
            signer: fixture.signer().to_bytes(),
            client: client.public_key().to_bytes(),
            deadline: first.deadline,
          },
          fixture.clock.clone(),
        )
        .await
        .unwrap();
    }
  }
  failure(
    fixture.post("/v1/outbound", &next).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  assert_eq!(fixture.files.jobs(), 17);
  fixture.clock.set(first.deadline);
  let _: OutboundJob = ok(fixture.post("/v1/outbound", &next).await);
}

#[tokio::test]
async fn outbound_block_by_another_device_wins_over_prepared_completion() {
  let (fixture, _) = fixture().await;
  let client = Keys::generate();
  let (job, completion) = prepared_outbound(&fixture, &client).await;
  let other = active_device(&fixture);
  let request = outbound_request(&client);
  let blocked: ClientSession = ok(
    fixture
      .post_as(
        &other,
        "/v1/sessions/end",
        &EndSessionRequest {
          op_id: request.op_id,
          account_id: request.account_id,
          client_key: request.client_key,
          end: SessionEnd::Block,
          expected_generation: job.client_generation,
        },
      )
      .await,
  );
  assert_eq!(blocked.state, ClientState::Blocked);
  failure(
    fixture.job(&job.job_id, "complete", &completion).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(
    fixture
      .store
      .job_client_session(
        ACCOUNT,
        fixture.signer().to_bytes(),
        client.public_key().to_bytes(),
        fixture.clock.clone(),
      )
      .await
      .unwrap(),
    Some((blocked, None))
  );
  assert_eq!(
    fixture
      .store
      .job_outbox(10, fixture.clock.clone())
      .await
      .unwrap(),
    []
  );
}

#[tokio::test]
async fn outbound_after_restart_requires_new_preparation_and_keeps_confirmed_routes() {
  let (fixture, previous_hub) = fixture().await;
  fixture.session(&Keys::generate(), &[SECOND]);
  fixture.reconcile().await;
  let client = Keys::generate();
  let (job, completion) = prepared_outbound(&fixture, &client).await;
  let Fixture {
    files,
    store,
    clock,
    device,
    signer,
    app,
    service,
    relays,
    ..
  } = fixture;
  drop((app, service, relays, store));
  assert_eq!(previous_hub.active(LOCAL), 0);
  assert_eq!(previous_hub.active(SECOND), 0);
  let store = files.store();
  let hub = hub();
  let fixture = Fixture::attach(
    files,
    store,
    clock,
    device,
    signer,
    hub.clone(),
    Router::new(),
    loopback(&[LOCAL, SECOND]),
  )
  .await;
  fixture.reconcile().await;
  assert_eq!(hub.active(SECOND), 1);
  assert_eq!(hub.active(LOCAL), 0);
  // The start gave up the lease and its nonce, so the user connects again.
  failure(
    fixture.job(&job.job_id, "complete", &completion).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let job = fixture.outbound(&client).await;
  let completion = outbound_completion(&fixture, &client, &job);
  failure(
    fixture.job(&job.job_id, "complete", &completion).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  assert_eq!(
    fixture
      .store
      .job_outbox(10, fixture.clock.clone())
      .await
      .unwrap(),
    []
  );
  let _: JobStepReply = ok(fixture.prepare(&job.job_id, &job.lease, &[LOCAL]).await);
  let done: JobCompleted = ok(fixture.job(&job.job_id, "complete", &completion).await);
  let outbox = fixture
    .store
    .job_outbox(10, fixture.clock.clone())
    .await
    .unwrap();
  assert_eq!(outbox.len(), 1);
  assert_eq!(outbox[0].event.id, done.event_id);
  assert_eq!(outbox[0].relay, LOCAL);
  assert_eq!(hub.active(SECOND), 1);
  assert_eq!(hub.active(LOCAL), 1);
}

#[tokio::test]
async fn reordered_session_relays_reconcile_without_replacing_the_watch() {
  let (fixture, hub) = fixture().await;
  let client = Keys::generate();
  let job = fixture
    .intake(&client, RelayRef::BuiltIn, "reordered ready relays")
    .await;
  let _: JobStepReply = ok(
    fixture
      .prepare(&job.job_id, &job.lease, &[LOCAL, SECOND])
      .await,
  );
  let completion = fixture.completion(
    &client,
    &job.lease,
    &job.signer_commitment,
    "answer".into(),
    Some(relay_list(&[SECOND, LOCAL])),
  );
  let _: JobCompleted = ok(fixture.job(&job.job_id, "complete", &completion).await);
  let before = hub.inner.next_watch.load(Ordering::Relaxed);
  fixture.reconcile().await;
  assert_eq!(hub.inner.next_watch.load(Ordering::Relaxed), before);
  assert_eq!(hub.active(LOCAL), 1);
  assert_eq!(hub.active(SECOND), 1);
}

#[tokio::test]
async fn committed_completion_survives_local_nonce_cleanup_failure() {
  let (fixture, hub) = fixture().await;
  let client = Keys::generate();
  let job = fixture
    .intake(&client, RelayRef::BuiltIn, "cleanup failure")
    .await;
  let _: JobStepReply = ok(fixture.prepare(&job.job_id, &job.lease, &[LOCAL]).await);
  let local = Connection::open(fixture.files.0.join("data/local.db")).unwrap();
  local
    .execute_batch(
      "CREATE TRIGGER fail_user_cleanup BEFORE DELETE ON secret_nonces
       WHEN OLD.purpose LIKE '%:user'
       BEGIN SELECT RAISE(ABORT, 'fixture nonce cleanup failure'); END;",
    )
    .unwrap();
  let completion = fixture.completion(
    &client,
    &job.lease,
    &job.signer_commitment,
    "answer".into(),
    Some(relay_list(&[LOCAL])),
  );
  let done: JobCompleted = ok(fixture.job(&job.job_id, "complete", &completion).await);
  assert_eq!(
    ok::<JobCompleted>(fixture.job(&job.job_id, "complete", &completion).await),
    done
  );
  assert_eq!(hub.active(LOCAL), 1);
  let remaining: u64 = local
    .query_row(
      "SELECT count(*) FROM secret_nonces WHERE purpose LIKE '%:user'",
      [],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(remaining, 1);
  let remaining: u64 = fixture
    .files
    .db()
    .query_row("SELECT count(*) FROM nonce_refs", [], |row| row.get(0))
    .unwrap();
  assert_eq!(remaining, 0);
}
