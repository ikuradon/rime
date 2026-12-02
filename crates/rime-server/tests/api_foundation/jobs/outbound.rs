use rime_api::{AppendSyncReply, OutboundJob, StartOutboundRequest};
use rime_core::server::head_of;
use rime_server::store::CounterKind;
use rusqlite::params;

use super::*;
use crate::enrollment::{activate_account, kits};

const RETENTION: u64 = 48 * 3600;

async fn reserve(f: &Fixture) -> OutboundJob {
  ok(
    &signed_at(
      &f.app,
      &f.device,
      "POST",
      "/v1/outbound",
      json(&StartOutboundRequest {
        op_id: op(),
        account_id: Hex32::from_bytes(&f.account),
        client_key: Hex32::from_bytes(&f.client_id()),
      }),
      f.files.clock.now(),
    )
    .await,
  )
}

fn outbound_lease(job: &OutboundJob) -> LeaseRef {
  LeaseRef {
    lease_id: job.lease.lease_id.clone(),
    fence: job.lease.fence,
  }
}

fn access(f: &Fixture, job: &OutboundJob) -> JobAccess {
  JobAccess {
    job: job.job_id.to_bytes(),
    account: f.account,
    device: f.device_id(),
    lease: outbound_lease(job),
  }
}

fn authorization(job: &OutboundJob, head: &SyncHead, version: u64) -> JobStep {
  JobStep::Authorize {
    lease: outbound_lease(job),
    sync_head: head.clone(),
    member_version: version,
    valid_before: None,
  }
}

async fn register(f: &Fixture, job: &OutboundJob, head: &SyncHead, version: u64) {
  assert_eq!(
    ok::<JobStepReply>(
      &f.job_post(
        job.job_id.to_bytes(),
        "steps",
        &authorization(job, head, version)
      )
      .await
    ),
    JobStepReply::Authorized {},
  );
}

fn authorization_id(f: &Fixture, job: Id) -> Id {
  f.main()
    .query_row(
      "SELECT authorization_id FROM job_authorizations WHERE job_id = ?1",
      [job],
      |row| row.get(0),
    )
    .unwrap()
}

fn begin(job: &OutboundJob) -> SessionUpdate {
  SessionUpdate {
    begin: Some(SessionBegin {
      client_generation: job.client_generation,
    }),
    relays: Some(vec![RELAY.into()]),
    end: None,
  }
}

fn response_fields(reply: &(StatusCode, Vec<u8>), expected: &[&str]) -> JobOutcome {
  let outcome = ok(reply);
  let raw: serde_json::Value = serde_json::from_slice(&reply.1).unwrap();
  let keys: std::collections::BTreeSet<_> = raw
    .as_object()
    .unwrap()
    .keys()
    .map(String::as_str)
    .collect();
  assert_eq!(keys, expected.iter().copied().collect());
  outcome
}

#[tokio::test]
async fn shared_outbound_open_and_closed_outcomes_have_a_read_only_audience() {
  let f = shared_fixture(300).await;
  let (second, _, signer) = f.second_device().await;
  let job = reserve(&f).await;
  let id = job.job_id.to_bytes();
  let open = response_fields(
    &f.job_http(&second, id, "outcome", vec![]).await,
    &["job_id", "state", "session_applied", "lease_expires_at"],
  );
  assert_eq!(open, f.outcome_http(id).await);
  assert_eq!(open.state, JobOutcomeState::Open);
  assert_eq!(open.lease_expires_at, Some(job.lease.expires_at));

  let release = JobRelease {
    lease: outbound_lease(&job),
  };
  // These are well-formed requests presenting the actual owner's lease.
  let complete = JobCompletion {
    lease: outbound_lease(&job),
    response: UnsignedNostrEvent {
      pubkey: Hex32::from_bytes(&f.signer()),
      created_at: NOW,
      kind: KIND_NIP46,
      tags: vec![vec!["p".into(), f.client.public_key().to_hex()]],
      content: "opaque answer".into(),
    },
    device_commitment: job.signer_commitment.clone(),
    signature_share: job.signer_commitment.clone(),
    session: Some(begin(&job)),
  };
  for (action, body) in [
    ("claim", b"{}".to_vec()),
    (
      "steps",
      json(&JobStep::RenewLease {
        lease: outbound_lease(&job),
      }),
    ),
    ("complete", json(&complete)),
    ("release", json(&release)),
  ] {
    failure(
      &f.job_http(&second, id, action, body).await,
      StatusCode::NOT_FOUND,
      ErrorCode::NotFound,
    );
  }
  assert!(matches!(
    f.store
      .claim_job(
        id,
        f.account,
        key_id(&second).to_bytes(),
        ClaimPairs {
          signer: signer.share.pair_id().to_bytes(),
          user: None,
          seconds: 30,
        },
        f.files.clock.clone(),
      )
      .await,
    Err(JobError::NotFound),
  ));
  assert_eq!(f.outcome_http(id).await, open);
  assert_eq!(
    f.job_post(id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  let closed = response_fields(
    &f.job_http(&second, id, "outcome", vec![]).await,
    &["job_id", "state", "session_applied"],
  );
  assert_eq!(closed, f.outcome_http(id).await);
  assert_eq!(closed.state, JobOutcomeState::Closed);
  assert!(!closed.session_applied);

  // A surviving terminal intent without its main choice cannot be read.
  assert_eq!(
    f.main()
      .execute("DELETE FROM job_terminal_choices WHERE job_id = ?1", [id])
      .unwrap(),
    1,
  );
  failure(
    &f.job_http(&second, id, "outcome", vec![]).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
}

#[tokio::test]
async fn shared_outbound_outcome_checks_account_and_current_kit_authority() {
  let f = shared_fixture(300).await;
  let (second, a, b) = f.second_device().await;
  let old_kit = DeviceKey::generate(&mut OsRng);
  let current_kit = DeviceKey::generate(&mut OsRng);
  let from = (a, b);
  kits::add(
    &f.app,
    &second,
    &old_kit,
    &from,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;

  let id = reserve(&f).await.job_id.to_bytes();
  let owner = f.outcome_http(id).await;
  assert_eq!(
    ok::<JobOutcome>(&f.job_http(&old_kit, id, "outcome", vec![]).await),
    owner
  );
  kits::add(
    &f.app,
    &second,
    &current_kit,
    &from,
    DeviceKind::RecoveryKit,
    Some(2),
  )
  .await;
  assert_eq!(
    ok::<JobOutcome>(&f.job_http(&current_kit, id, "outcome", vec![]).await),
    owner
  );
  failure(
    &f.job_http(&old_kit, id, "outcome", vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let outsider = DeviceKey::generate(&mut OsRng);
  activate_account(&f.app, &outsider).await;
  failure(
    &f.job_http(&outsider, id, "outcome", vec![]).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  f.store
    .revoke(Tombstone {
      account: f.account,
      device: key_id(&second).to_bytes(),
      pair: None,
      at: NOW,
    })
    .await
    .unwrap();
  failure(
    &f.job_http(&second, id, "outcome", vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
}

#[tokio::test]
async fn legacy_outbound_outcome_stays_private_and_incoming_outcome_stays_shared() {
  let f = Fixture::new().await;
  let (second, _, _) = f.second_device().await;
  let id = reserve(&f).await.job_id.to_bytes();
  assert_eq!(f.outcome_http(id).await.state, JobOutcomeState::Open);
  failure(
    &f.job_http(&second, id, "outcome", vec![]).await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  let incoming = f.enqueue("legacy incoming outcome").await;
  assert_eq!(
    ok::<JobOutcome>(&f.job_http(&second, incoming, "outcome", vec![]).await),
    f.outcome_http(incoming).await,
  );
}

#[tokio::test]
async fn shared_outbound_outcome_survives_early_completion_until_deadline_plus_retention() {
  let f = shared_fixture(300).await;
  let (head, version) = membership_head(&f).await;
  let job = reserve(&f).await;
  let id = job.job_id.to_bytes();
  let access = access(&f, &job);
  register(&f, &job, &head, version).await;
  let (ticket, response) = f
    .response(&access, "early completion", Some(begin(&job)))
    .await;
  let done = f
    .store
    .finish_job(access, ticket, response, f.files.clock.clone())
    .await
    .unwrap();
  let owner = f.outcome_http(id).await;

  // Adding the reader moves membership past the last published version.
  let (second, _, _) = f.second_device().await;
  f.files.clock.set(job.deadline + RETENTION - 1);
  assert!(f.files.clock.now() > NOW + RETENTION);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  assert_eq!(f.outcome_http(id).await, owner);
  let completed = response_fields(
    &f.job_http(&second, id, "outcome", vec![]).await,
    &[
      "job_id",
      "state",
      "session_applied",
      "response_event_id",
      "response_fence",
    ],
  );
  assert_eq!(completed, owner);
  assert_eq!(completed.state, JobOutcomeState::Completed);
  assert_eq!(completed.response_event_id, Some(done.event_id));
  assert_eq!(completed.response_fence, Some(job.lease.fence));
  assert!(completed.session_applied);

  f.files.clock.set(job.deadline + RETENTION + 1);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  for device in [&f.device, &second] {
    failure(
      &f.job_http(device, id, "outcome", vec![]).await,
      StatusCode::NOT_FOUND,
      ErrorCode::NotFound,
    );
  }
}

#[tokio::test]
async fn shared_outbound_authorize_reuses_current_id_and_allows_t2_once() {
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
  let job = reserve(&f).await;
  let id = job.job_id.to_bytes();
  register(&f, &job, &head, version).await;
  let old = authorization_id(&f, id);
  let write = sync::marked_record(&f.device, &epoch.keys, &head, &[random()]);
  let next = head_of(&write.record.header);
  assert_eq!(
    ok::<AppendSyncReply>(&sync::append(&f.app, &f.device, &write, NOW).await),
    AppendSyncReply::Appended { seq: next.seq },
  );
  failure(
    &f.job_post(id, "steps", &authorization(&job, &head, version))
      .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert!(
    authorization_id(&f, id) == old,
    "stale replay must leave the row alone"
  );
  register(&f, &job, &next, version).await;
  let current = authorization_id(&f, id);
  assert!(current != old, "new head must replace the authorization");

  let access = access(&f, &job);
  let (ticket, response) = f
    .response(&access, "authorize retry", Some(begin(&job)))
    .await;
  register(&f, &job, &next, version).await;
  assert!(
    authorization_id(&f, id) == current,
    "same authorization must survive T1"
  );
  let done = f
    .store
    .finish_job(access.clone(), ticket, response, f.files.clock.clone())
    .await
    .unwrap();
  assert_eq!(
    f.store
      .replayed_job_completion(access, BODY, f.files.clock.clone())
      .await
      .unwrap(),
    Some(done),
  );
  let (generation, responses, outbox, choices): (u64, u64, u64, u64) = f
    .main()
    .query_row(
      "SELECT generation, (SELECT count(*) FROM job_responses),
       (SELECT count(*) FROM job_outbox), (SELECT count(*) FROM job_terminal_choices)
     FROM job_client_sessions WHERE signer_key = ?1 AND client_key = ?2",
      params![f.signer(), f.client_id()],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap();
  assert_eq!((generation, responses, outbox, choices), (1, 1, 1, 1));
}

#[tokio::test]
async fn shared_outbound_authorize_replay_checks_owner_revocation() {
  let f = shared_fixture(300).await;
  let (head, version) = membership_head(&f).await;
  let job = reserve(&f).await;
  let id = job.job_id.to_bytes();
  let request = authorization(&job, &head, version);
  ok::<JobStepReply>(&f.job_post(id, "steps", &request).await);
  let (second, _, _) = f.second_device().await;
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
    &f.job_post(id, "steps", &request).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let outcome: JobOutcome = ok(&f.job_http(&second, id, "outcome", vec![]).await);
  assert_eq!(outcome.state, JobOutcomeState::Open);
  assert_eq!(outcome.lease_expires_at, None);
}

#[tokio::test]
async fn shared_outbound_outcome_respects_scoped_restore() {
  for kind in [CounterKind::Account, CounterKind::LogHead] {
    let f = shared_fixture(300).await;
    membership_head(&f).await;
    let (second, _, _) = f.second_device().await;
    let job = reserve(&f).await;
    let id = job.job_id.to_bytes();
    let release = JobRelease {
      lease: outbound_lease(&job),
    };
    assert_eq!(
      f.job_post(id, "release", &release).await.0,
      StatusCode::NO_CONTENT
    );
    let owner = f.outcome_http(id).await;
    let backup = f.files.root.join("scoped-restore.db");
    f.store.backup(backup.clone(), NOW).await.unwrap();
    let Fixture {
      files,
      app,
      store,
      device,
      account,
      ..
    } = f;
    drop((app, store));
    fs::copy(backup, files.data().join("main.db")).unwrap();

    if kind == CounterKind::Account {
      // A surviving account-wide intent has no matching commit in this backup.
      let local = Connection::open(files.data().join("local.db")).unwrap();
      let operation: Id = random();
      local
        .execute(
          "INSERT INTO intent SELECT ?1, commit_seq FROM ratchet",
          [operation],
        )
        .unwrap();
      local
        .execute(
          "INSERT INTO intent_targets VALUES (?1, ?2, ?3, NULL, NULL, 1, x'')",
          params![operation, account, kind as i64],
        )
        .unwrap();
    } else {
      // A matching log head cannot certify a snapshot missing checkpoint parts.
      assert!(sql(&files).execute("DELETE FROM sync_parts", []).unwrap() > 0);
    }

    let store = shared_store(&files, 300);
    assert!(store.confirm_restore().await.unwrap());
    let local = Connection::open(files.data().join("local.db")).unwrap();
    let scopes = local
      .prepare(
        "SELECT kind FROM isolation WHERE account_id = ?1
       UNION SELECT kind FROM intent_targets WHERE subject = ?1",
      )
      .unwrap()
      .query_map([account], |row| row.get::<_, i64>(0))
      .unwrap()
      .collect::<rusqlite::Result<Vec<_>>>()
      .unwrap();
    assert_eq!(scopes, vec![kind as i64]);
    let app = use_shared_protocol(files.app(store, ORIGIN, Registration::Open));
    let path = format!("/v1/jobs/{}/outcome", Hex32::from_bytes(&id).as_str());
    let non_owner = signed_at(&app, &second, "GET", &path, vec![], NOW).await;
    failure(
      &non_owner,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
    let owner_reply = signed_at(&app, &device, "GET", &path, vec![], NOW).await;
    if kind == CounterKind::Account {
      failure(
        &owner_reply,
        StatusCode::SERVICE_UNAVAILABLE,
        ErrorCode::Unavailable,
      );
    } else {
      assert_eq!(ok::<JobOutcome>(&owner_reply), owner);
    }
  }
}
