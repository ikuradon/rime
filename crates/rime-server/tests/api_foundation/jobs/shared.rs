use axum::{extract::Request, http::HeaderValue, middleware};
use rime_api::{JobClaimRequest, ServerInfo, SyncHead};
use rime_server::{config::JobProtocol, store::SystemClock};

use super::*;
use crate::enrollment::sync;

#[path = "metrics.rs"]
mod metrics;
#[path = "outbound.rs"]
mod outbound;
#[path = "refused.rs"]
mod refused;
#[path = "wakes.rs"]
mod wakes;

fn shared_store(files: &Files, timeout: u64) -> Store {
  Store::open_with_job_protocol(&files.data(), &files.key(), JobProtocol::Shared, timeout).unwrap()
}

async fn shared_fixture(timeout: u64) -> Fixture {
  let files = Files::new();
  let store = shared_store(&files, timeout);
  let app = use_shared_protocol(files.app(store.clone(), ORIGIN, Registration::Open));
  Fixture::with_app(files, app, store).await
}

fn use_shared_protocol(app: Router) -> Router {
  app.layer(middleware::map_request(|mut request: Request| async move {
    request
      .headers_mut()
      .insert("x-rime-protocol", HeaderValue::from_static("2"));
    request
  }))
}

fn claim_for(wait: &rime_api::ApprovalWait) -> JobClaimRequest {
  JobClaimRequest {
    approval_fence: Some(wait.fence),
    restart: None,
  }
}

fn bind(claim: &JobClaim, key: u8, digest: u8) -> JobStep {
  JobStep::BindRequest {
    lease: lease(claim),
    request_key: Hex32::from_bytes(&[key; 32]),
    request_digest: Hex32::from_bytes(&[digest; 32]),
  }
}

fn authorize(claim: &JobClaim, head: SyncHead, version: u64, valid_before: Option<u64>) -> JobStep {
  JobStep::Authorize {
    lease: lease(claim),
    sync_head: head,
    member_version: version,
    valid_before,
  }
}

#[tokio::test]
async fn shared_prepare_with_two_seconds_left_preserves_lease_for_renewal() {
  let mut f = shared_fixture(300).await;
  let (router, relays, task) = rime_server::nip46::start(
    f.store.clone(),
    f.files.clock.clone(),
    Arc::new(NoPush),
    rime_server::relay::RelayConfig::default(),
    RELAY.into(),
  )
  .await
  .unwrap();
  f.app = use_shared_protocol(
    f.files
      .api(f.store.clone(), ORIGIN, Registration::Open)
      .with_job_relays(relays)
      .attach(router),
  );
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("prepare while the lease is still live").await;
  let claim = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 9, 10)).await);
  ok::<JobStepReply>(
    &f.job_post(id, "steps", &authorize(&claim, head, version, None))
      .await,
  );
  let prepare = JobStep::PrepareRelays {
    lease: lease(&claim),
    relays: vec![],
  };
  f.files.clock.set(NOW + 8);
  failure(
    &f.job_post(id, "steps", &prepare).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(f.outcome_http(id).await.lease_expires_at, Some(NOW + 10));
  let renew = JobStep::RenewLease {
    lease: lease(&claim),
  };
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &renew).await),
    JobStepReply::RenewLease {
      lease: rime_api::Lease {
        expires_at: NOW + 18,
        ..claim.lease
      }
    },
  );
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &prepare).await),
    JobStepReply::PrepareRelays {
      ready: vec![],
      failed: vec![],
      rejected: vec![]
    },
  );
  task.abort();
}

fn defer(f: &Fixture, claim: &JobClaim) -> JobStep {
  let content = rime_core::nip44::encrypt_nip46(
    &conversation(f, claim),
    r#"{"id":"request","error":"approval_timeout"}"#,
    &mut OsRng,
  )
  .unwrap();
  let response = f.completion_with_content(claim, content);
  JobStep::Defer {
    lease: response.lease,
    expiry_response: response.response,
    device_commitment: response.device_commitment,
    signature_share: response.signature_share,
  }
}

fn conversation(f: &Fixture, claim: &JobClaim) -> rime_core::nip44::ConversationKey {
  let client = PublicKey::from_bytes(f.client_id()).unwrap();
  let partial = decode_partial(client, &claim.signer_ecdh);
  rime_core::nip44::ConversationKey::derive(&ecdh_complete(&f.b.share, client, &partial).unwrap())
}

async fn wait(f: &Fixture, id: Id, claim: &JobClaim) -> (JobStep, rime_api::ApprovalWait) {
  let step = defer(f, claim);
  let reply: JobStepReply = ok(&f.job_post(id, "steps", &step).await);
  let JobStepReply::Deferred { approval } = reply else {
    panic!("{reply:?}")
  };
  (step, approval)
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn shared_wait_hides_expiry_response_and_resumes_with_one_fresh_lease() {
  let f = shared_fixture(120).await;
  let (second, _, _) = f.second_device().await;
  let id = f.enqueue("shared wait").await;
  let initial = f.claim_http(id).await;
  assert_eq!(initial.deadline, NOW + 120);
  assert_eq!(initial.lease.expires_at, NOW + 10);
  assert_eq!(f.claim_http(id).await, initial);
  let bound: JobStepReply = ok(&f.job_post(id, "steps", &bind(&initial, 4, 5)).await);
  assert_eq!(
    bound,
    JobStepReply::RequestBound {
      owner_job_id: initial.job_id.clone(),
      replay_event_id: None
    }
  );
  f.files.clock.set(NOW + 2);
  let (step, approval) = wait(&f, id, &initial).await;
  assert_eq!(approval.deadline, NOW + 122);
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &step).await),
    JobStepReply::Deferred {
      approval: approval.clone()
    },
  );
  assert_eq!(nonce_count(&f), 0);
  let wait = f.outcome_http(id).await;
  assert_eq!(wait.state, JobOutcomeState::AwaitingApproval);
  assert_eq!(wait.approval, Some(approval.clone()));
  assert_eq!(wait.response_event_id, None);
  assert_eq!(wait.lease_expires_at, None);
  failure(
    &f.job_post(id, "claim", &JobClaimRequest::default()).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let request = claim_for(&approval);
  let body = serde_json::to_vec(&request).unwrap();
  let (one, two) = tokio::join!(
    f.job_http(&f.device, id, "claim", body.clone()),
    f.job_http(&second, id, "claim", body),
  );
  let (winner, rejected, device) = if one.0 == StatusCode::OK {
    (one, two, &f.device)
  } else {
    (two, one, &second)
  };
  let lease_claim: JobClaim = ok(&winner);
  failure(&rejected, StatusCode::CONFLICT, ErrorCode::Conflict);
  let conflict: ApiError = serde_json::from_slice(&rejected.1).unwrap();
  assert_eq!(conflict.error.retry_after_ms, Some(10_000));
  assert_ne!(initial.signer_commitment, lease_claim.signer_commitment);
  let resumed = f.outcome_http(id).await;
  assert_eq!(resumed.state, JobOutcomeState::Open);
  assert_eq!(resumed.approval, Some(approval.clone()));
  let release = JobRelease {
    lease: lease(&lease_claim),
  };
  assert_eq!(
    f.job_http(device, id, "release", serde_json::to_vec(&release).unwrap())
      .await
      .0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(f.outcome_http(id).await.approval, Some(approval.clone()));
  failure(
    &f.job_post(id, "steps", &step).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(
    f.store.due_jobs(16, f.files.clock.clone()).await.unwrap(),
    []
  );

  let bytes: Vec<u8> = f
    .main()
    .query_row(
      "SELECT event FROM job_approval_waits WHERE job_id = ?1",
      [id],
      |row| row.get(0),
    )
    .unwrap();
  let private: NostrEvent = serde_json::from_slice(&bytes).unwrap();
  assert_eq!(
    rime_core::nip44::decrypt_nip46(&conversation(&f, &initial), &private.content).unwrap(),
    r#"{"id":"request","error":"approval_timeout"}"#,
  );
  assert!(
    f.store
      .job_response(f.account, private.id.to_bytes(), f.files.clock.clone())
      .await
      .unwrap()
      .is_none()
  );
  f.files.clock.set(approval.deadline - 1);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert_eq!(
    f.store.job_outbox(16, f.files.clock.clone()).await.unwrap(),
    []
  );
  f.files.clock.set(approval.deadline);
  failure(
    &f.job_http(&f.device, id, "outcome", vec![]).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let expired = f.outcome_http(id).await;
  assert_eq!(expired.state, JobOutcomeState::ExpiredWithResponse);
  assert_eq!(expired.approval_deadline, Some(approval.deadline));
  assert_eq!(expired.response_fence, Some(approval.fence));
  assert_eq!(expired.response_event_id, Some(private.id.clone()));
  assert_eq!(
    f.store.job_outbox(16, f.files.clock.clone()).await.unwrap()[0]
      .event
      .id,
    private.id
  );
}

#[tokio::test]
async fn shared_restart_replaces_nonce_and_old_reference_cannot_change_fence() {
  let f = shared_fixture(300).await;
  let id = f.enqueue("restart").await;
  let first = f.claim_http(id).await;
  let restart = JobClaimRequest {
    restart: Some(lease(&first)),
    approval_fence: None,
  };
  let second: JobClaim = ok(&f.job_post(id, "claim", &restart).await);
  assert_eq!(second.lease.fence, first.lease.fence + 1);
  assert_ne!(second.lease.lease_id, first.lease.lease_id);
  assert_ne!(second.signer_commitment, first.signer_commitment);
  assert_ne!(second.user_commitment, first.user_commitment);
  assert_eq!(nonce_count(&f), 2);
  failure(
    &f.job_post(id, "claim", &restart).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(f.claim_http(id).await, second);
  failure(
    &f.job_post(id, "steps", &bind(&first, 1, 2)).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let invalid = JobClaimRequest {
    restart: Some(lease(&second)),
    approval_fence: Some(1),
  };
  failure(
    &f.job_post(id, "claim", &invalid).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&second, 1, 2)).await);
  let (step, approval) = wait(&f, id, &second).await;
  assert_eq!(approval.deadline, NOW + 300);
  let third: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&third, 1, 2)).await);
  let four: JobClaim = ok(
    &f.job_post(
      id,
      "claim",
      &JobClaimRequest {
        restart: Some(lease(&third)),
        approval_fence: None,
      },
    )
    .await,
  );
  assert_ne!(four.signer_commitment, third.signer_commitment);
  assert_eq!(f.outcome_http(id).await.approval, Some(approval.clone()));
  failure(
    &f.job_post(id, "steps", &step).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&four, 1, 2)).await);
  let (_, renewed_wait) = wait(&f, id, &four).await;
  assert_eq!(renewed_wait.deadline, approval.deadline);
  assert_eq!(renewed_wait.fence, four.lease.fence);
}

#[tokio::test]
async fn shared_request_binding_and_authorization_choose_one_completion() {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("owner").await;
  let follower = f.enqueue("follower").await;
  let collision = f.enqueue("collision").await;
  let owner = f.claim_http(id).await;
  let other = f.claim_http(follower).await;
  let collided = f.claim_http(collision).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&owner, 1, 2)).await);
  let follower_step = bind(&other, 1, 2);
  let reply: JobStepReply = ok(&f.job_post(follower, "steps", &follower_step).await);
  assert_eq!(
    reply,
    JobStepReply::RequestBound {
      owner_job_id: owner.job_id.clone(),
      replay_event_id: None
    }
  );
  assert_eq!(
    reply,
    ok(&f.job_post(follower, "steps", &follower_step).await)
  );
  let closed = f.outcome_http(follower).await;
  assert_eq!(closed.state, JobOutcomeState::Closed);
  assert_eq!(closed.response_event_id, None);
  assert_eq!(closed.response_fence, None);
  failure(
    &f.job_post(collision, "steps", &bind(&collided, 1, 3)).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  failure(
    &f.job_post(id, "complete", &f.completion(&owner)).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let (defer_step, approval) = wait(&f, id, &owner).await;
  let resumed: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&resumed, 1, 2)).await);
  let mut stale = head.clone();
  stale.hash = Hex32::from_bytes(&[0; 32]);
  failure(
    &f.job_post(id, "steps", &authorize(&resumed, stale, version, None))
      .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  failure(
    &f.job_post(
      id,
      "steps",
      &authorize(&resumed, head.clone(), version, Some(NOW)),
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  ok::<JobStepReply>(
    &f.job_post(id, "steps", &authorize(&resumed, head, version, None))
      .await,
  );
  let completion = f.completion(&resumed);
  let result: JobCompleted = ok(&f.job_post(id, "complete", &completion).await);
  assert_eq!(result, ok(&f.job_post(id, "complete", &completion).await));
  let outcome = f.outcome_http(id).await;
  assert_eq!(outcome.state, JobOutcomeState::Completed);
  assert_eq!(outcome.response_fence, Some(resumed.lease.fence));
  assert_eq!(outcome.approval, None);
  failure(
    &f.job_post(id, "steps", &defer_step).await,
    StatusCode::GONE,
    ErrorCode::JobClosed,
  );
  f.files.clock.set(approval.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert!(
    f.store
      .job_outbox(16, f.files.clock.clone())
      .await
      .unwrap()
      .iter()
      .all(|entry| entry.event.id == result.event_id)
  );
  assert_eq!(f.outcome_http(id).await, outcome);
}

#[tokio::test]
async fn shared_protocol_discovery_rejects_old_devices_and_binding_latches_legacy() {
  let f = shared_fixture(300).await;
  let bare = f.files.app(f.store.clone(), ORIGIN, Registration::Open);
  let discovery: ServerInfo = ok(&send(&bare, request("GET", "/v1/server", None, vec![], 1)).await);
  assert_eq!(discovery.api_version, 2);
  let id = f.enqueue("first bind").await;
  let path = format!("/v1/jobs/{}/claim", Hex32::from_bytes(&id).as_str());
  let response = signed_at(&bare, &f.device, "POST", &path, b"{}".to_vec(), NOW).await;
  failure(
    &response,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  let claim = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 8, 9)).await);
  let Fixture {
    files, app, store, ..
  } = f;
  drop((bare, app, store));
  let reopened = Store::open(&files.data(), &files.key());
  assert!(
    reopened
      .unwrap_err()
      .to_string()
      .contains("shared state exists")
  );
  drop(shared_store(&files, 300));
}

#[tokio::test]
async fn protocol_mismatches_reject_all_gated_api_families() {
  let files = Files::new();
  let job_path = format!("/v1/jobs/{}/claim", Hex32::from_bytes(&[0; 32]).as_str());
  let paths = [
    ("POST", "/v1/outbound"),
    ("GET", "/v1/sessions"),
    ("POST", "/v1/sessions/end"),
    ("POST", job_path.as_str()),
    ("POST", "/v1/sync/epochs"),
  ];
  let invalid_values: &[&[&str]] = &[
    &["3"],
    &["1,2"],
    &[""],
    &[" "],
    &[" 1 "],
    &[" 2 "],
    &["18446744073709551616"],
  ];
  for (protocol, accepted_headers, rejected_headers) in [
    (
      JobProtocol::Shared,
      &[&["2"][..]][..],
      &[&[][..], &["1"], &["2", "2"]][..],
    ),
    (
      JobProtocol::Legacy,
      &[&[][..], &["1"]][..],
      &[&["2"][..], &["1", "1"], &["1", "2"]][..],
    ),
  ] {
    let store = Store::open_with_job_protocol(&files.data(), &files.key(), protocol, 300).unwrap();
    let app = files.app(store, ORIGIN, Registration::Open);
    for (method, path) in paths {
      let rejected = invalid_values
        .iter()
        .chain(rejected_headers)
        .map(|headers| {
          (
            headers,
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::Unavailable,
          )
        });
      let accepted = accepted_headers
        .iter()
        .map(|headers| (headers, StatusCode::UNAUTHORIZED, ErrorCode::Unauthorized));
      // Accepted headers proceed to authentication. The requests carry no authorization.
      for (headers, status, code) in rejected.chain(accepted) {
        let mut req = request(method, path, None, vec![], 1);
        for header in *headers {
          req
            .headers_mut()
            .append("x-rime-protocol", HeaderValue::from_static(header));
        }
        let response = send(&app, req).await;
        assert_eq!(
          response.0, status,
          "{protocol:?} {path} headers {headers:?}"
        );
        failure(&response, status, code);
      }
    }
  }
}

#[tokio::test]
async fn shared_requires_current_rules_on_new_appends_and_epoch_publication() {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let anchor = sync::genesis(&account, &f.device);
  let version = sync::version(&f.files, &account, 2);
  let members = [f.device.public_key()];

  let unmarked = sync::checkpoint(&f.device, &anchor, version, &members, &[], &[]);
  sync::stage(&f.app, &f.device, &unmarked, NOW).await;
  let publish = unmarked.publish(random());
  failure(
    &signed_at(
      &f.app,
      &f.device,
      "POST",
      "/v1/sync/epochs",
      json(&publish),
      NOW,
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(row_count(&f.main(), "SELECT count(*) FROM sync_epochs"), 0);

  let marked = sync::marked_checkpoint(&f.device, &anchor, version, &members, &[], &[]);
  let head = sync::stage_publish(&f.app, &f.device, &marked, NOW).await;
  let unmarked = sync::record(&f.device, &marked.keys, &head, &[random()]);
  failure(
    &sync::append(&f.app, &f.device, &unmarked, NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(row_count(&f.main(), "SELECT count(*) FROM sync_entries"), 1);

  let marked = sync::marked_record(&f.device, &marked.keys, &head, &[random()]);
  assert_eq!(
    ok::<rime_api::AppendSyncReply>(&sync::append(&f.app, &f.device, &marked, NOW).await),
    rime_api::AppendSyncReply::Appended { seq: 2 },
  );
}

#[tokio::test]
async fn protocol_two_worker_cannot_publish_staged_epoch_after_rollback_to_legacy() {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let candidate = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    sync::version(&f.files, &account, 2),
    &[f.device.public_key()],
    &[],
    &[],
  );
  // The worker already staged the generation and retains its publish payload.
  sync::stage(&f.app, &f.device, &candidate, NOW).await;
  let publish = candidate.publish(random());
  let Fixture {
    files,
    app,
    store,
    device,
    ..
  } = f;
  drop((app, store));
  let legacy = use_shared_protocol(files.app(files.store(), ORIGIN, Registration::Open));
  let response = signed_at(
    &legacy,
    &device,
    "POST",
    "/v1/sync/epochs",
    json(&publish),
    NOW,
  )
  .await;
  failure(
    &response,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );

  let main = Connection::open(files.data().join("main.db")).unwrap();
  let local = Connection::open(files.data().join("local.db")).unwrap();
  let published: bool = main
    .query_row(
      "SELECT EXISTS (SELECT 1 FROM sync_epochs)
         OR EXISTS (SELECT 1 FROM sync_entries)
         OR EXISTS (SELECT 1 FROM shared_job_accounts)",
      [],
      |row| row.get(0),
    )
    .unwrap();
  let marked: bool = local
    .query_row(
      "SELECT EXISTS (SELECT 1 FROM shared_job_accounts)
         OR EXISTS (SELECT 1 FROM shared_log_intents)",
      [],
      |row| row.get(0),
    )
    .unwrap();
  assert!(!published && !marked);
  drop(legacy);

  // The same request is publishable on a matching server.
  let shared =
    use_shared_protocol(files.app(shared_store(&files, 300), ORIGIN, Registration::Open));
  let head: SyncHead = ok(
    &signed_at(
      &shared,
      &device,
      "POST",
      "/v1/sync/epochs",
      json(&publish),
      NOW,
    )
    .await,
  );
  assert_eq!(head, rime_core::server::head_of(&candidate.header));
}

#[tokio::test]
async fn shared_start_waits_for_live_legacy_jobs_and_preserves_the_outbox() {
  for marked in [false, true] {
    let f = Fixture::new().await;
    let completed = f.enqueue("legacy reply pending delivery").await;
    let access = f.access(&f.claim(completed).await);
    let (ticket, completion) = f.response(&access, "reply", None).await;
    let clock = f.files.clock.clone();
    f.store
      .finish_job(access, ticket, completion, clock.clone())
      .await
      .unwrap();
    let pending = f.enqueue("undrained legacy job").await;
    let later = f
      .enqueue("undrained legacy job with a later deadline")
      .await;
    let main = f.main();
    let local = f.local();
    let now = SystemClock.now();
    let latest_deadline = now + 3600;
    // Startup reads the wall clock. Give the legacy rows deadlines on that clock.
    for (id, deadline) in [
      (pending, now + 1800),
      (later, latest_deadline),
      (completed, now + 7200),
    ] {
      main
        .execute(
          "UPDATE jobs SET deadline = ?1 WHERE id = ?2",
          rusqlite::params![deadline, id],
        )
        .unwrap();
    }
    main
      .execute("UPDATE job_outbox SET expires_at = ?1", [now + 3600])
      .unwrap();
    let outbox = f.store.job_outbox(16, clock.clone()).await.unwrap();
    assert_eq!(outbox.len(), 2);
    if marked {
      // Inject a persisted marker alongside the legacy work to exercise the
      // startup guard on stores with evidence of prior shared writes.
      for db in [&main, &local] {
        db.execute("INSERT INTO shared_job_accounts VALUES (?1)", [f.account])
          .unwrap();
      }
    }
    let Fixture {
      files, app, store, ..
    } = f;
    drop((app, store));
    let result =
      Store::open_with_job_protocol(&files.data(), &files.key(), JobProtocol::Shared, 300);
    let expected = format!(
      "shared job protocol requires draining legacy jobs (pending legacy jobs: 2, latest deadline: {latest_deadline} Unix seconds)"
    );
    assert_eq!(result.unwrap_err().to_string(), expected);
    drop((main, local));
    for json_logs in ["0", "1"] {
      let output = files
        .cli(Some("open"), "127.0.0.1:0".parse().unwrap())
        .env("RIME_JOB_PROTOCOL", "shared")
        .env("RIME_JSON_LOGS", json_logs)
        .env("RIME_METRICS", "0")
        .env_remove("RIME_SENTRY_DSN")
        .env("RUST_LIB_BACKTRACE", "0")
        .output()
        .unwrap();
      assert!(!output.status.success());
      assert_eq!(
        String::from_utf8_lossy(&output.stderr).trim(),
        format!("Error: {expected}")
      );
    }
    // The expired jobs are still unclosed. The completed job is closed with a
    // future deadline and a deliverable reply.
    Connection::open(files.data().join("main.db"))
      .unwrap()
      .execute(
        "UPDATE jobs SET deadline = ?1 WHERE id IN (?2, ?3)",
        rusqlite::params![now, pending, later],
      )
      .unwrap();
    clock.set(SystemClock.now());
    let shared = shared_store(&files, 300);
    assert_eq!(shared.job_outbox(16, clock).await.unwrap(), outbox);
  }
}

#[tokio::test]
async fn shared_authorization_rechecks_t2_after_head_change_and_burns_the_nonce() {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("t1 then narrowing record").await;
  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 19, 20)).await);
  ok::<JobStepReply>(
    &f.job_post(
      id,
      "steps",
      &authorize(&first, head.clone(), version, Some(NOW + 5)),
    )
    .await,
  );
  let access = JobAccess {
    job: id,
    account: f.account,
    device: f.device_id(),
    lease: lease(&first),
  };
  let event = UnsignedEvent {
    pubkey: f.a.share.public_key(),
    created_at: NOW,
    kind: 1,
    tags: vec![],
    content: "T2 boundary".into(),
  };
  let target = JobSignTarget::User(event.id());
  let round = f.round(&access, target).await;
  let (device_nonce, device_commitment) = commit(&f.a.share, &mut OsRng);
  let server_commitment: Commitment = decoded(first.user_commitment.as_ref().unwrap());
  let share = sign_event(
    &f.a.share,
    device_nonce,
    &event,
    &device_commitment,
    &server_commitment,
  )
  .unwrap();
  let signed = round.sign_user(&device_commitment, &share).unwrap();
  let mut write = sync::marked_record(&f.device, &epoch.keys, &head, &[random()]);
  write.suppress_push = Some(true);
  let next = rime_core::server::head_of(&write.record.header);
  ok::<rime_api::AppendSyncReply>(&sync::append(&f.app, &f.device, &write, NOW).await);
  let pushed: bool = f
    .main()
    .query_row(
      "SELECT EXISTS(SELECT 1 FROM sync_push_outbox WHERE account_id = ?1 AND seq = ?2)",
      rusqlite::params![f.account, next.seq],
      |row| row.get(0),
    )
    .unwrap();
  assert!(!pushed);
  register_authorization(&f, id, &first, next.clone(), version, None).await;
  assert!(matches!(
    f.store
      .finish_user_signature(signed, f.files.clock.clone())
      .await,
    Err(JobError::Conflict)
  ));
  assert!(f.outcome_http(id).await.user_signature.is_none());
  failure(
    &f.job_post(id, "complete", &f.completion(&first)).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  assert_eq!(nonce_count(&f), 0);
  let second = f.claim_http(id).await;
  assert_eq!(first.lease.fence + 1, second.lease.fence);
  assert_ne!(first.signer_commitment, second.signer_commitment);
  assert_ne!(first.user_commitment, second.user_commitment);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&second, 19, 20)).await);
  ok::<JobStepReply>(
    &f.job_post(id, "steps", &authorize(&second, next, version, None))
      .await,
  );
  assert!(matches!(
    f.store
      .start_job_signature(
        access,
        JobSignTarget::User(event.id()),
        BODY,
        f.files.clock.clone()
      )
      .await,
    Err(JobError::LeaseLost),
  ));
  ok::<JobStepReply>(&f.job_post(id, "steps", &f.user_step(&second)).await);
  ok::<JobCompleted>(&f.job_post(id, "complete", &f.completion(&second)).await);
}

async fn membership_head(f: &Fixture) -> (SyncHead, u64) {
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  (
    sync::stage_publish(&f.app, &f.device, &epoch, NOW).await,
    version,
  )
}

async fn register_authorization(
  f: &Fixture,
  id: Id,
  claim: &JobClaim,
  head: SyncHead,
  version: u64,
  valid_before: Option<u64>,
) {
  assert_eq!(
    ok::<JobStepReply>(
      &f.job_post(id, "steps", &authorize(claim, head, version, valid_before))
        .await
    ),
    JobStepReply::Authorized {},
  );
}

fn job_access(f: &Fixture, id: Id, claim: &JobClaim) -> JobAccess {
  JobAccess {
    job: id,
    account: f.account,
    device: f.device_id(),
    lease: lease(claim),
  }
}

async fn pending_user_signature(
  f: &Fixture,
  access: &JobAccess,
  claim: &JobClaim,
) -> rime_server::store::jobs::VerifiedUserSignature {
  let event = UnsignedEvent {
    pubkey: f.a.share.public_key(),
    created_at: f.files.clock.now(),
    kind: 1,
    tags: vec![],
    content: "short-lived permission".into(),
  };
  let round = f.round(access, JobSignTarget::User(event.id())).await;
  let (nonce, commitment) = commit(&f.a.share, &mut OsRng);
  let server_commitment = decoded(claim.user_commitment.as_ref().unwrap());
  let share = sign_event(&f.a.share, nonce, &event, &commitment, &server_commitment).unwrap();
  round.sign_user(&commitment, &share).unwrap()
}

#[tokio::test]
async fn shared_response_t2_rejects_reauthorizing_the_same_lease_and_session() {
  let f = shared_fixture(300).await;
  let (head, version) = membership_head(&f).await;
  let id = f.enqueue("reauthorize between response transactions").await;
  let claim = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 1, 2)).await);
  let valid_before = Some(NOW + 8);
  register_authorization(&f, id, &claim, head.clone(), version, valid_before).await;
  let access = job_access(&f, id, &claim);
  let session = SessionUpdate {
    begin: Some(SessionBegin {
      client_generation: claim.client_generation,
    }),
    relays: None,
    end: None,
  };
  let (ticket, response) = f
    .response(
      &access,
      "response under the first authorization",
      Some(session.clone()),
    )
    .await;
  // An identical upsert is a new authorization, even before the original
  // deadline and with no change to the published head or membership.
  register_authorization(&f, id, &claim, head.clone(), version, valid_before).await;
  assert!(matches!(
    f.store
      .finish_job(access, ticket, response, f.files.clock.clone())
      .await,
    Err(JobError::Conflict),
  ));
  assert_eq!(f.outcome_http(id).await.response_event_id, None);
  assert_eq!(
    f.store.job_outbox(16, f.files.clock.clone()).await.unwrap(),
    []
  );
  assert!(
    f.store
      .job_client_session(f.account, f.signer(), f.client_id(), f.files.clock.clone())
      .await
      .unwrap()
      .is_none()
  );

  let restart = JobClaimRequest {
    restart: Some(lease(&claim)),
    approval_fence: None,
  };
  failure(
    &f.job_post(id, "claim", &restart).await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  let fresh = f.claim_http(id).await;
  assert_eq!(fresh.lease.fence, claim.lease.fence + 1);
  assert_ne!(fresh.signer_commitment, claim.signer_commitment);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&fresh, 1, 2)).await);
  register_authorization(&f, id, &fresh, head, version, valid_before).await;
  let mut response = f.completion(&fresh);
  response.session = Some(session);
  let done: JobCompleted = ok(&f.job_post(id, "complete", &response).await);
  assert_eq!(
    f.outcome_http(id).await.response_event_id,
    Some(done.event_id)
  );
  assert_eq!(
    f.store
      .job_client_session(f.account, f.signer(), f.client_id(), f.files.clock.clone())
      .await
      .unwrap()
      .unwrap()
      .0
      .state,
    ClientState::Known
  );
}

#[tokio::test]
async fn shared_new_request_has_its_own_owner_and_short_authorization_expires_at_t2() {
  let f = shared_fixture(300).await;
  let (head, version) = membership_head(&f).await;
  let original = f.enqueue("original request id").await;
  let first = f.claim_http(original).await;
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(original, "steps", &bind(&first, 1, 2)).await),
    JobStepReply::RequestBound {
      owner_job_id: first.job_id.clone(),
      replay_event_id: None
    }
  );
  register_authorization(&f, original, &first, head.clone(), version, None).await;
  let original_result: JobCompleted = ok(
    &f.job_post(original, "complete", &f.completion(&first))
      .await,
  );

  let id = f.enqueue("new request id").await;
  let claim = f.claim_http(id).await;
  assert_ne!(claim.job_id, first.job_id);
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 3, 2)).await),
    JobStepReply::RequestBound {
      owner_job_id: claim.job_id.clone(),
      replay_event_id: None
    }
  );
  let expires = NOW + 5;
  register_authorization(&f, id, &claim, head.clone(), version, Some(expires)).await;
  let access = job_access(&f, id, &claim);
  let (ticket, response) = f.response(&access, "short authorization", None).await;
  f.files.clock.set(expires);
  assert!(matches!(
    f.store
      .finish_job(access, ticket, response, f.files.clock.clone())
      .await,
    Err(JobError::Conflict),
  ));
  let pending = f.outcome_http(id).await;
  assert_eq!(pending.lease_expires_at, None);
  assert_eq!(pending.response_event_id, None);
  assert!(
    f.store
      .job_outbox(16, f.files.clock.clone())
      .await
      .unwrap()
      .iter()
      .all(|entry| entry.event.id == original_result.event_id)
  );

  let fresh = f.claim_http(id).await;
  assert_ne!(fresh.user_commitment, claim.user_commitment);
  assert_ne!(fresh.signer_commitment, claim.signer_commitment);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&fresh, 3, 2)).await);
  register_authorization(&f, id, &fresh, head, version, None).await;
  let done: JobCompleted = ok(&f.job_post(id, "complete", &f.completion(&fresh)).await);
  assert_ne!(done.event_id, original_result.event_id);
  assert_eq!(
    f.outcome_http(id).await.response_event_id,
    Some(done.event_id)
  );
}

#[tokio::test]
async fn shared_user_t2_expires_at_valid_before() {
  let f = shared_fixture(300).await;
  let (head, version) = membership_head(&f).await;
  let id = f
    .enqueue("A authorization expires between transactions")
    .await;
  let claim = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 1, 2)).await);
  let expires = NOW + 5;
  register_authorization(&f, id, &claim, head, version, Some(expires)).await;
  let access = job_access(&f, id, &claim);
  let signed = pending_user_signature(&f, &access, &claim).await;
  f.files.clock.set(expires);
  assert!(matches!(
    f.store
      .finish_user_signature(signed, f.files.clock.clone())
      .await,
    Err(JobError::Conflict),
  ));
  let outcome = f.outcome_http(id).await;
  assert_eq!(outcome.user_signature, None);
  assert_eq!(outcome.lease_expires_at, None);
  assert_eq!(nonce_count(&f), 0);
  assert_ne!(
    f.claim_http(id).await.user_commitment,
    claim.user_commitment
  );
}

#[tokio::test]
async fn shared_and_legacy_reclaim_do_not_return_an_interrupted_response_commitment() {
  for shared in [false, true] {
    let f = if shared {
      shared_fixture(300).await
    } else {
      Fixture::new().await
    };
    let epoch_data = if shared {
      let account = Hex32::from_bytes(&f.account);
      let version = sync::version(&f.files, &account, 2);
      let epoch = sync::marked_checkpoint(
        &f.device,
        &sync::genesis(&account, &f.device),
        version,
        &[f.device.public_key()],
        &[],
        &[],
      );
      Some((
        sync::stage_publish(&f.app, &f.device, &epoch, NOW).await,
        version,
      ))
    } else {
      None
    };
    let id = f.enqueue("response round stops after T1").await;
    let initial = f.claim_http(id).await;
    let approval = if let Some((head, version)) = &epoch_data {
      ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&initial, 9, 10)).await);
      let (_, approval) = wait(&f, id, &initial).await;
      Some((approval, head, *version))
    } else {
      None
    };
    let request = approval
      .as_ref()
      .map_or_else(JobClaimRequest::default, |(wait, _, _)| claim_for(wait));
    let claim: JobClaim = ok(&f.job_post(id, "claim", &request).await);
    assert_eq!(claim, ok(&f.job_post(id, "claim", &request).await));
    if let Some((_, head, version)) = &approval {
      ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 9, 10)).await);
      ok::<JobStepReply>(
        &f.job_post(
          id,
          "steps",
          &authorize(&claim, (*head).clone(), *version, None),
        )
        .await,
      );
    }
    let access = JobAccess {
      job: id,
      account: f.account,
      device: f.device_id(),
      lease: lease(&claim),
    };
    let (ticket, completion) = f.response(&access, "interrupted response", None).await;
    drop((ticket, completion));
    failure(
      &f.job_post(id, "claim", &request).await,
      StatusCode::CONFLICT,
      ErrorCode::LeaseLost,
    );
    assert_eq!(nonce_count(&f), 0);

    let fresh: JobClaim = ok(&f.job_post(id, "claim", &request).await);
    assert_eq!(fresh.lease.fence, claim.lease.fence + 1);
    assert_ne!(fresh.signer_commitment, claim.signer_commitment);
    if let Some((wait, head, version)) = approval {
      assert_eq!(fresh.deadline, wait.deadline);
      ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&fresh, 9, 10)).await);
      ok::<JobStepReply>(
        &f.job_post(id, "steps", &authorize(&fresh, head.clone(), version, None))
          .await,
      );
    }
    ok::<JobCompleted>(&f.job_post(id, "complete", &f.completion(&fresh)).await);
  }
}

#[tokio::test]
async fn shared_restore_of_wait_snapshot_never_replaces_the_selected_response() {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("restore old snapshot").await;
  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 19, 20)).await);
  let (_, approval) = wait(&f, id, &first).await;
  let backup = f.files.root.join("approval-wait.db");
  f.store.backup(backup.clone(), NOW).await.unwrap();
  let last: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&last, 19, 20)).await);
  ok::<JobStepReply>(
    &f.job_post(id, "steps", &authorize(&last, head, version, None))
      .await,
  );
  let result: JobCompleted = ok(&f.job_post(id, "complete", &f.completion(&last)).await);
  let entries = f.store.job_outbox(16, f.files.clock.clone()).await.unwrap();
  assert_ne!(entries, []);
  assert!(
    entries
      .iter()
      .all(|entry| entry.event.id == result.event_id)
  );
  let Fixture {
    files, app, store, ..
  } = f;
  drop((app, store));
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let restored = shared_store(&files, 120);
  assert!(restored.confirm_restore().await.unwrap());
  files.clock.set(approval.deadline);
  restored.maintain_jobs(files.clock.clone()).await.unwrap();
  assert_eq!(
    restored.job_outbox(16, files.clock.clone()).await.unwrap(),
    []
  );
}

#[tokio::test]
async fn shared_revoked_resume_owner_returns_wait_and_old_membership_cannot_authorize() {
  let f = shared_fixture(300).await;
  let (second, _, _) = f.second_device().await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key(), second.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("resume and revoke").await;
  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 1, 2)).await);
  let (_, approval) = wait(&f, id, &first).await;
  let second_claim: JobClaim = ok(
    &f.job_http(
      &second,
      id,
      "claim",
      serde_json::to_vec(&claim_for(&approval)).unwrap(),
    )
    .await,
  );
  let second_binding = serde_json::to_vec(&bind(&second_claim, 1, 2)).unwrap();
  ok::<JobStepReply>(&f.job_http(&second, id, "steps", second_binding).await);
  let second_authorization =
    serde_json::to_vec(&authorize(&second_claim, head.clone(), version, None)).unwrap();
  ok::<JobStepReply>(&f.job_http(&second, id, "steps", second_authorization).await);
  f.store
    .revoke(Tombstone {
      account: f.account,
      device: key_id(&second).to_bytes(),
      pair: None,
      at: NOW,
    })
    .await
    .unwrap();
  assert_eq!(
    f.outcome_http(id).await.state,
    JobOutcomeState::AwaitingApproval
  );
  assert_eq!(f.outcome_http(id).await.approval, Some(approval.clone()));
  failure(
    &f.job_http(&second, id, "outcome", vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let next: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  assert_ne!(next.signer_commitment, second_claim.signer_commitment);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&next, 1, 2)).await);
  failure(
    &f.job_post(id, "steps", &authorize(&next, head, version, None))
      .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
}

#[tokio::test]
async fn shared_restart_rejects_a_competing_device_and_a_revoked_owner() {
  let f = shared_fixture(300).await;
  let (second, _, _) = f.second_device().await;
  let id = f.enqueue("restart authority").await;
  let claim = f.claim_http(id).await;
  let restart = JobClaimRequest {
    restart: Some(lease(&claim)),
    approval_fence: None,
  };
  let response = f
    .job_http(&second, id, "claim", serde_json::to_vec(&restart).unwrap())
    .await;
  failure(&response, StatusCode::CONFLICT, ErrorCode::Conflict);
  let conflict: ApiError = serde_json::from_slice(&response.1).unwrap();
  assert_eq!(conflict.error.retry_after_ms, Some(10_000));
  assert_eq!(f.claim_http(id).await, claim);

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
    &f.job_post(id, "claim", &restart).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let fresh: JobClaim = ok(&f.job_http(&second, id, "claim", b"{}".to_vec()).await);
  assert_eq!(fresh.lease.fence, claim.lease.fence + 1);
  assert_ne!(fresh.signer_commitment, claim.signer_commitment);
}

#[tokio::test]
async fn shared_response_t1_before_deadline_loses_to_expiry_at_t2() {
  let f = shared_fixture(120).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("deadline between signing transactions").await;
  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 1, 2)).await);
  let (_, approval) = wait(&f, id, &first).await;
  f.files.clock.set(approval.deadline - 1);
  let claim: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 1, 2)).await);
  ok::<JobStepReply>(
    &f.job_post(id, "steps", &authorize(&claim, head, version, None))
      .await,
  );
  let access = JobAccess {
    job: id,
    account: f.account,
    device: f.device_id(),
    lease: lease(&claim),
  };
  let (ticket, completion) = f.response(&access, "late success", None).await;
  let success_id = completion.event.id.clone();
  f.files.clock.set(approval.deadline);
  assert!(matches!(
    f.store
      .finish_job(access, ticket, completion, f.files.clock.clone())
      .await,
    Err(JobError::Closed)
  ));
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let outcome = f.outcome_http(id).await;
  assert_eq!(outcome.state, JobOutcomeState::ExpiredWithResponse);
  assert_eq!(outcome.response_fence, Some(first.lease.fence));
  assert_ne!(outcome.response_event_id, Some(success_id));
}

#[tokio::test]
async fn shared_expired_follower_can_only_republish_the_selected_event() {
  let f = shared_fixture(120).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;
  let id = f.enqueue("expired owner").await;
  let initial = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&initial, 3, 4)).await);
  let (_, approval) = wait(&f, id, &initial).await;
  f.files.clock.set(approval.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let owner_outcome = f.outcome_http(id).await;
  let event = owner_outcome.response_event_id.clone().unwrap();
  f.files.clock.set(approval.deadline + 60);
  let replay = f.enqueue("new outer event with the same request id").await;
  let follower = f.claim_http(replay).await;
  let binding: JobStepReply = ok(&f.job_post(replay, "steps", &bind(&follower, 3, 4)).await);
  assert_eq!(
    binding,
    JobStepReply::RequestBound {
      owner_job_id: initial.job_id.clone(),
      replay_event_id: Some(event.clone())
    }
  );
  let open = f.outcome_http(replay).await;
  assert_eq!(open.state, JobOutcomeState::Open);
  assert_eq!(open.response_event_id, None);
  assert_eq!(open.response_fence, None);
  let restarted = restart_follower(&f, replay, &follower, &event).await;
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(replay, "steps", &bind(&restarted, 3, 4)).await),
    binding
  );
  ok::<JobStepReply>(
    &f.job_post(
      replay,
      "steps",
      &authorize(&restarted, head.clone(), version, None),
    )
    .await,
  );
  failure(
    &f.job_post(replay, "complete", &f.completion(&restarted))
      .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let republish = JobStep::Republish {
    lease: lease(&restarted),
    response_event_id: event.clone(),
  };
  let expected = JobStepReply::Republished {
    event_id: event.clone(),
  };
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(replay, "steps", &republish).await),
    expected
  );
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(replay, "steps", &republish).await),
    expected
  );
  let outcome = f.outcome_http(replay).await;
  assert_eq!(outcome.state, JobOutcomeState::Completed);
  assert_eq!(outcome.response_event_id, owner_outcome.response_event_id);
  assert_eq!(outcome.response_fence, Some(restarted.lease.fence));
  assert_ne!(outcome.response_fence, Some(follower.lease.fence));
  assert_ne!(outcome.response_fence, owner_outcome.response_fence);
  assert!(!outcome.session_applied);
  assert_eq!(outcome.approval_deadline, None);
  assert_eq!(f.outcome_http(id).await, owner_outcome);
  let entries = f.store.job_outbox(16, f.files.clock.clone()).await.unwrap();
  assert_ne!(entries, []);
  assert!(entries.iter().all(|entry| entry.event.id == event));
  assert_follower_expires_without_republishing(&f, &binding).await;
  assert_eq!(f.outcome_http(replay).await, outcome);
  republish_across_close_retention(
    &f,
    &initial.job_id,
    &event,
    approval.deadline,
    head,
    version,
  )
  .await;
}

async fn restart_follower(f: &Fixture, id: Id, claim: &JobClaim, event: &Hex32) -> JobClaim {
  let restarted: JobClaim = ok(
    &f.job_post(
      id,
      "claim",
      &JobClaimRequest {
        restart: Some(lease(claim)),
        approval_fence: None,
      },
    )
    .await,
  );
  assert!(restarted.lease.fence > claim.lease.fence);
  failure(
    &f.job_post(
      id,
      "steps",
      &JobStep::Republish {
        lease: lease(claim),
        response_event_id: event.clone(),
      },
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::LeaseLost,
  );
  restarted
}

async fn assert_follower_expires_without_republishing(f: &Fixture, binding: &JobStepReply) {
  let timed_out = f.enqueue("bound follower left before republication").await;
  let pending = f.claim_http(timed_out).await;
  assert_eq!(
    &ok::<JobStepReply>(&f.job_post(timed_out, "steps", &bind(&pending, 3, 4)).await),
    binding,
  );
  f.files.clock.set(pending.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let expired = f.outcome_http(timed_out).await;
  assert_eq!(expired.state, JobOutcomeState::Closed);
  assert_eq!(expired.response_event_id, None);
  assert_eq!(expired.response_fence, None);
}

async fn republish_across_close_retention(
  f: &Fixture,
  owner: &Hex32,
  event: &Hex32,
  closed_at: u64,
  head: SyncHead,
  version: u64,
) {
  const RETENTION: u64 = 48 * 60 * 60;
  let first_cutoff = closed_at + RETENTION;
  f.files.clock.set(first_cutoff - 1);
  let bound_before = f
    .enqueue("follower bound before the original retention cutoff")
    .await;
  let first = f.claim_http(bound_before).await;
  let expected_binding = JobStepReply::RequestBound {
    owner_job_id: owner.clone(),
    replay_event_id: Some(event.clone()),
  };
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(bound_before, "steps", &bind(&first, 3, 4)).await),
    expected_binding,
  );

  // The first republish moved the body's retention 60 seconds past the
  // original close cutoff. A sweep must preserve the representative here.
  f.files.clock.set(first_cutoff + 1);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let arrived_later = f
    .enqueue("follower arriving after the original retention cutoff")
    .await;
  let second = f.claim_http(arrived_later).await;
  assert_eq!(
    ok::<JobStepReply>(
      &f.job_post(arrived_later, "steps", &bind(&second, 3, 4))
        .await
    ),
    expected_binding,
  );
  for (id, claim) in [(bound_before, first), (arrived_later, second)] {
    register_authorization(f, id, &claim, head.clone(), version, None).await;
    let republish = JobStep::Republish {
      lease: lease(&claim),
      response_event_id: event.clone(),
    };
    assert_eq!(
      ok::<JobStepReply>(&f.job_post(id, "steps", &republish).await),
      JobStepReply::Republished {
        event_id: event.clone()
      },
    );
    let outcome = f.outcome_http(id).await;
    assert_eq!(outcome.state, JobOutcomeState::Completed);
    assert_eq!(outcome.response_event_id.as_ref(), Some(event));
    assert_eq!(outcome.response_fence, Some(claim.lease.fence));
  }
  let entries = f.store.job_outbox(16, f.files.clock.clone()).await.unwrap();
  assert_ne!(entries, []);
  assert!(entries.iter().all(|entry| entry.event.id == *event));
  let responses: u64 = f
    .main()
    .query_row("SELECT count(*) FROM job_responses", [], |row| row.get(0))
    .unwrap();
  assert_eq!(responses, 1);

  f.files.clock.set(first_cutoff + 1 + RETENTION);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert!(
    f.store
      .job_response(f.account, event.to_bytes(), f.files.clock.clone())
      .await
      .unwrap()
      .is_none()
  );
  let retained: bool = f
    .main()
    .query_row(
      "SELECT EXISTS(SELECT 1 FROM jobs WHERE id = ?1)",
      [owner.to_bytes()],
      |row| row.get(0),
    )
    .unwrap();
  assert!(!retained);
}

#[tokio::test]
async fn shared_follower_of_owner_without_response_closes_without_response() {
  let f = shared_fixture(120).await;
  let owner_id = f.enqueue("owner that never completes").await;
  let owner = f.claim_http(owner_id).await;
  ok::<JobStepReply>(&f.job_post(owner_id, "steps", &bind(&owner, 3, 4)).await);
  f.files.clock.set(owner.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert_eq!(
    f.outcome_http(owner_id).await.state,
    JobOutcomeState::Closed
  );

  let id = f.enqueue("follower arriving after the owner expires").await;
  let follower = f.claim_http(id).await;
  assert_eq!(
    ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&follower, 3, 4)).await),
    JobStepReply::RequestBound {
      owner_job_id: owner.job_id,
      replay_event_id: None,
    }
  );
  let outcome = f.outcome_http(id).await;
  assert_eq!(outcome.state, JobOutcomeState::Closed);
  assert_eq!(outcome.response_event_id, None);
  assert_eq!(outcome.response_fence, None);
  assert_eq!(
    f.store.job_outbox(16, f.files.clock.clone()).await.unwrap(),
    []
  );
}

#[tokio::test]
async fn shared_first_defer_announces_once_to_every_other_device() {
  let f = shared_fixture(300).await;
  let (second, _, _) = f.second_device().await;
  for key in [f.device_id(), key_id(&second).to_bytes()] {
    f.main()
      .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [key])
      .unwrap();
  }
  let id = f.enqueue("one approval announcement").await;
  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 7, 8)).await);
  let (_, approval) = wait(&f, id, &first).await;
  let counts = || {
    f.main().query_row(
    "SELECT count(*), count(*) FILTER (WHERE next_attempt_at > ?2) FROM job_approval_pushes WHERE job_id = ?1",
    rusqlite::params![id, NOW], |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?)),
  ).unwrap()
  };
  assert_eq!(counts(), (1, 0));
  let announced: Vec<u8> = f
    .main()
    .query_row(
      "SELECT device_key FROM job_approval_pushes WHERE job_id = ?1",
      [id],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(announced, key_id(&second).to_bytes());
  f.main()
    .execute(
      "UPDATE job_approval_pushes SET next_attempt_at = ?1 WHERE device_key = ?2",
      rusqlite::params![NOW + 5, key_id(&second).to_bytes()],
    )
    .unwrap();
  let resumed: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&resumed, 7, 8)).await);
  wait(&f, id, &resumed).await;
  assert_eq!(counts(), (1, 1));
  f.files.clock.set(approval.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert_eq!(counts(), (0, 0));
}

#[tokio::test]
async fn approval_asked_again_gets_all_its_repeated_notices() {
  let f = shared_fixture(300).await;
  f.main()
    .execute(
      "INSERT INTO push_subscriptions VALUES (?1, 1)",
      [f.device_id()],
    )
    .unwrap();
  let id = f
    .enqueue("asked again after permissions were narrowed")
    .await;
  let sent = |at: u64| {
    let db = f.main();
    db.execute("DELETE FROM job_approval_pushes WHERE job_id = ?1", [id])
      .unwrap();
    db.execute(
      "UPDATE job_approval_waits SET pushed_at = ?2 WHERE job_id = ?1",
      rusqlite::params![id, at],
    )
    .unwrap();
  };
  // Takes the waiting approval at a time, stops, and returns when the notice is due again.
  let cut_off = async |approval: &rime_api::ApprovalWait, at: u64| -> Option<u64> {
    f.files.clock.set(at);
    let claim: JobClaim = ok(&f.job_post(id, "claim", &claim_for(approval)).await);
    let release = JobRelease {
      lease: lease(&claim),
    };
    assert_eq!(
      f.job_post(id, "release", &release).await.0,
      StatusCode::NO_CONTENT
    );
    f.main()
      .query_row(
        "SELECT max(next_attempt_at) FROM job_approval_pushes WHERE job_id = ?1",
        [id],
        |row| row.get(0),
      )
      .unwrap()
  };

  let first = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&first, 7, 8)).await);
  let (_, narrowed) = wait(&f, id, &first).await;
  sent(NOW);
  // Nobody pressed: the device only tries to ask again.
  for at in [20, 40, 60, 80, 100].map(|offset| NOW + offset) {
    assert_eq!(cut_off(&narrowed, at).await, Some(at));
    sent(at);
  }
  assert_eq!(cut_off(&narrowed, NOW + 105).await, None);
  let again: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&narrowed)).await);
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&again, 7, 8)).await);
  let (_, approval) = wait(&f, id, &again).await;
  assert_ne!(approval.fence, narrowed.fence);
  assert_eq!(approval.deadline, narrowed.deadline);

  // The user presses. The last notice was sent at 100, so the next one waits until 115.
  assert_eq!(cut_off(&approval, NOW + 110).await, Some(NOW + 115));
  sent(NOW + 115);
  for at in [140, 160, 180, 200].map(|offset| NOW + offset) {
    assert_eq!(cut_off(&approval, at).await, Some(at));
    sent(at);
  }
  assert_eq!(cut_off(&approval, NOW + 220).await, None);
}

#[tokio::test]
async fn shared_unbound_work_can_drain_then_start_legacy() {
  let f = shared_fixture(300).await;
  let id = f.enqueue("rollback before any binding").await;
  let claim = f.claim_http(id).await;
  assert_eq!(
    f.job_post(
      id,
      "release",
      &JobRelease {
        lease: lease(&claim)
      }
    )
    .await
    .0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(
    f.store
      .due_jobs(16, f.files.clock.clone())
      .await
      .unwrap()
      .len(),
    1
  );
  let next = f.claim_http(id).await;
  assert_ne!(next.signer_commitment, claim.signer_commitment);
  f.files.clock.set(next.deadline);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let Fixture {
    files, app, store, ..
  } = f;
  drop((app, store));
  let legacy = files.store();
  let app = files.app(legacy, ORIGIN, Registration::Open);
  let discovery: ServerInfo = ok(&send(&app, request("GET", "/v1/server", None, vec![], 1)).await);
  assert_eq!(discovery.api_version, 1);
}
