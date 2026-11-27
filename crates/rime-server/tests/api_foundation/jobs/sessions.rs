use rime_api::{ClientSession, ClientSessionList, EndSessionRequest, StartSessionRequest};
use rusqlite::params;

use super::*;

const SESSIONS: &str = "/v1/sessions";
const END: &str = "/v1/sessions/end";

async fn change(
  fixture: &Fixture,
  device: &DeviceKey,
  target: &str,
  body: &impl Serialize,
) -> (StatusCode, Vec<u8>) {
  signed_at(
    &fixture.app,
    device,
    "POST",
    target,
    serde_json::to_vec(body).unwrap(),
    fixture.files.clock.now(),
  )
  .await
}

fn start_request(fixture: &Fixture, expected_generation: u64) -> StartSessionRequest {
  StartSessionRequest {
    account_id: Hex32::from_bytes(&fixture.account),
    client_key: Hex32::from_bytes(&fixture.client_id()),
    expected_generation,
    op_id: Hex32::from_bytes(&random()),
  }
}

fn end_request(fixture: &Fixture, expected_generation: u64, end: SessionEnd) -> EndSessionRequest {
  let start = start_request(fixture, expected_generation);
  EndSessionRequest {
    op_id: start.op_id,
    account_id: start.account_id,
    client_key: start.client_key,
    expected_generation,
    end,
  }
}

#[tokio::test]
async fn sessions_authenticate_scope_replay_and_preserve_block_order() {
  let f = Fixture::new().await;
  let approve = start_request(&f, 0);
  let known: ClientSession = ok(&change(&f, &f.device, SESSIONS, &approve).await);
  assert_eq!((known.state, known.generation), (ClientState::Known, 1));
  let same_state: ClientSession = ok(&change(&f, &f.device, SESSIONS, &start_request(&f, 1)).await);
  assert_eq!(same_state, known);
  let mut mismatch = approve.clone();
  mismatch.expected_generation = 1;
  failure(
    &change(&f, &f.device, SESSIONS, &mismatch).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let mut wrong_account = start_request(&f, 1);
  wrong_account.account_id = Hex32::from_bytes(&random());
  failure(
    &change(&f, &f.device, SESSIONS, &wrong_account).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );

  let block = end_request(&f, 0, SessionEnd::Block);
  let blocked: ClientSession = ok(&change(&f, &f.device, END, &block).await);
  assert_eq!(
    (blocked.state, blocked.generation),
    (ClientState::Blocked, 2)
  );
  let replayed: ClientSession = ok(&change(&f, &f.device, SESSIONS, &approve).await);
  assert_eq!(replayed, known);
  let visible: ClientSessionList =
    ok(&signed_at(&f.app, &f.device, "GET", SESSIONS, vec![], NOW).await);
  assert_eq!(visible.sessions, vec![blocked.clone()]);
  let logout = end_request(&f, 1, SessionEnd::Logout);
  failure(
    &change(&f, &f.device, END, &logout).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let logout = end_request(&f, 2, SessionEnd::Logout);
  let still_blocked: ClientSession = ok(&change(&f, &f.device, END, &logout).await);
  assert_eq!(still_blocked, blocked);
  failure(
    &change(&f, &f.device, SESSIONS, &start_request(&f, 1)).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let visible: ClientSessionList =
    ok(&signed_at(&f.app, &f.device, "GET", SESSIONS, vec![], NOW).await);
  assert_eq!(visible.sessions, vec![blocked]);
  let reopened: ClientSession = ok(&change(&f, &f.device, SESSIONS, &start_request(&f, 2)).await);
  assert_eq!(
    (reopened.state, reopened.generation),
    (ClientState::Known, 3)
  );

  let (device, _, _) = f.second_device().await;
  for (state, until) in [
    ("enrolling", None),
    ("revocation_pending", Some(NOW + 60)),
    ("revoked", None),
  ] {
    f.main()
      .execute(
        "UPDATE devices SET state = ?1, revocation_at = ?2 WHERE device_key = ?3",
        params![state, until, key_id(&device).to_bytes()],
      )
      .unwrap();
    failure(
      &change(&f, &device, END, &block).await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
    failure(
      &signed_at(&f.app, &device, "GET", SESSIONS, vec![], NOW).await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
  }
}

#[tokio::test]
async fn session_limits_keep_blocks_and_prune_only_old_logouts() {
  let f = Fixture::new().await;
  let blocked: ClientSession =
    ok(&change(&f, &f.device, END, &end_request(&f, 0, SessionEnd::Block)).await);
  let mut db = f.main();
  let tx = db.transaction().unwrap();
  for n in 0_u32..1023 {
    let mut client = [0; 32];
    client[..4].copy_from_slice(&n.to_be_bytes());
    let (state, changed_at) = match n {
      ..256 => ("known", NOW),
      256 => ("logged_out", NOW - 30 * 24 * 60 * 60),
      257 => ("logged_out", NOW - 1),
      _ => ("blocked", NOW - 30 * 24 * 60 * 60),
    };
    tx.execute(
      "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, ?3, NULL, ?4, ?5)",
      params![f.signer(), client, state, f.device_id(), changed_at],
    )
    .unwrap();
  }
  tx.commit().unwrap();
  let approve = start_request(&f, blocked.generation);
  failure(
    &change(&f, &f.device, SESSIONS, &approve).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  let mut another_block = end_request(&f, 0, SessionEnd::Block);
  another_block.client_key = Hex32::from_bytes(Keys::generate().public_key().as_bytes());
  failure(
    &change(&f, &f.device, END, &another_block).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let new_blocked: ClientSession = ok(&change(&f, &f.device, END, &another_block).await);
  assert_eq!(new_blocked.state, ClientState::Blocked);
  let count: u64 = db
    .query_row(
      "SELECT count(*) FROM job_client_sessions WHERE state = 'logged_out'",
      [],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(count, 1);
  let still_blocked: ClientSession =
    ok(&change(&f, &f.device, END, &end_request(&f, 1, SessionEnd::Logout)).await);
  assert_eq!(still_blocked, blocked);
}

#[tokio::test]
async fn completing_opaque_replies_does_not_imply_approval_and_late_logout_keeps_block() {
  let f = Fixture::new().await;
  for label in ["refused connect", "error reply", "other method"] {
    let access = f.access(&f.claim(f.enqueue(label).await).await);
    let (ticket, completion) = f.response(&access, label, None).await;
    f.store
      .finish_job(access, ticket, completion, f.files.clock.clone())
      .await
      .unwrap();
  }
  let visible: ClientSessionList =
    ok(&signed_at(&f.app, &f.device, "GET", SESSIONS, vec![], NOW).await);
  assert_eq!(visible.sessions, []);
  let access = f.access(&f.claim(f.enqueue("logout queued earlier").await).await);
  let block: ClientSession =
    ok(&change(&f, &f.device, END, &end_request(&f, 0, SessionEnd::Block)).await);
  let late = SessionUpdate {
    begin: None,
    end: Some(SessionEnd::Logout),
    relays: None,
  };
  let (ticket, completion) = f.response(&access, "logout", Some(late)).await;
  f.store
    .finish_job(access, ticket, completion, f.files.clock.clone())
    .await
    .unwrap();
  let visible: ClientSessionList =
    ok(&signed_at(&f.app, &f.device, "GET", SESSIONS, vec![], NOW).await);
  assert_eq!(visible.sessions, vec![block]);
}
