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

#[tokio::test]
async fn a_new_connection_of_a_known_client_counts_as_applied_and_keeps_its_row() {
  let f = Fixture::new().await;
  let mut rows = Vec::new();
  for (label, client_generation) in [("first", 0), ("again", 1)] {
    let id = f.enqueue(label).await;
    let access = f.access(&f.claim(id).await);
    let begin = SessionUpdate {
      begin: Some(SessionBegin { client_generation }),
      end: None,
      relays: None,
    };
    let (ticket, completion) = f.response(&access, label, Some(begin)).await;
    f.store
      .finish_job(access, ticket, completion, f.files.clock.clone())
      .await
      .unwrap();
    assert!(f.outcome_http(id).await.session_applied, "{label}");
    rows.push(visible(&f).await);
  }
  assert_eq!(rows[0][0].generation, 1);
  assert_eq!(rows[0], rows[1]);
}

async fn visible(f: &Fixture) -> Vec<ClientSession> {
  let list: ClientSessionList = ok(
    &signed_at(
      &f.app,
      &f.device,
      "GET",
      SESSIONS,
      vec![],
      f.files.clock.now(),
    )
    .await,
  );
  list.sessions
}

/// I3b-2t 5.1.1 の F4・補題 L1 の前提を固定する（サーバのコードは変えない。前提が変われば、この試験が落ちる）。
/// - `logged_out` の行は、最後の変更からちょうど 30 日で消せる。1 秒前は消えない。`known`・`blocked` は消えない。
/// - 消えたあとは世代 0 として扱い、育て直すと、前に世代の不一致（conflict）で拒否した同じ要求を受理する（危うさ）。
/// - 対照: 成功の結果を保存した操作は、行が消えたあとも保存した結果を返す（拒否は覚えない）。
#[tokio::test]
async fn pruned_logouts_reset_the_generation_and_only_saved_successes_replay() {
  const RETENTION: u64 = 30 * 24 * 60 * 60;
  let f = Fixture::new().await;
  let client = Hex32::from_bytes(&f.client_id());
  let known: ClientSession = ok(&change(&f, &f.device, SESSIONS, &start_request(&f, 0)).await);
  assert_eq!((known.state, known.generation), (ClientState::Known, 1));
  let logout = end_request(&f, 1, SessionEnd::Logout);
  let ended: ClientSession = ok(&change(&f, &f.device, END, &logout).await);
  assert_eq!(
    (ended.state, ended.generation, ended.updated_at),
    (ClientState::LoggedOut, 2, NOW)
  );
  // 画面が世代 1 を見て送った開始の要求は、世代の不一致で拒否される（拒否は保存されない）。
  let stale = start_request(&f, 1);
  failure(
    &change(&f, &f.device, SESSIONS, &stale).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  // 古い `known`・`blocked` の行は、何日たっても整理しない。
  let mut db = f.main();
  let tx = db.transaction().unwrap();
  for (n, state) in [(1_u8, "known"), (2, "blocked")] {
    tx.execute(
      "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, ?3, NULL, ?4, ?5)",
      params![
        f.signer(),
        [n; 32],
        state,
        f.device_id(),
        NOW - 40 * 24 * 60 * 60
      ],
    )
    .unwrap();
  }
  tx.commit().unwrap();
  let others = |rows: &[ClientSession]| {
    rows
      .iter()
      .filter(|row| row.client_key != client)
      .map(|row| row.state)
      .collect::<Vec<_>>()
  };

  // 境界の 1 秒前: 消えない（世代は 2 のまま）。
  f.files.clock.set(NOW + RETENTION - 1);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let before = visible(&f).await;
  assert!(before.contains(&ended));
  failure(
    &change(&f, &f.device, SESSIONS, &stale).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );

  // ちょうど 30 日: 消える。`known`・`blocked` は残る。
  f.files.clock.set(NOW + RETENTION);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();
  let after = visible(&f).await;
  assert!(after.iter().all(|row| row.client_key != client));
  assert_eq!(
    others(&after).len(),
    2,
    "old known and blocked rows are kept"
  );

  // 対照: 成功を保存した操作は、行が消えても保存した結果を返す（何も変えない）。
  let replayed: ClientSession = ok(&change(&f, &f.device, END, &logout).await);
  assert_eq!(replayed, ended);
  assert!(visible(&f).await.iter().all(|row| row.client_key != client));

  // 世代 0 から育て直すと、前に conflict で拒否した同じ要求が受理される（R1 がサーバの拒否に依らない理由）。
  let regrown: ClientSession = ok(&change(&f, &f.device, SESSIONS, &start_request(&f, 0)).await);
  assert_eq!((regrown.state, regrown.generation), (ClientState::Known, 1));
  let accepted: ClientSession = ok(&change(&f, &f.device, SESSIONS, &stale).await);
  assert_eq!(
    (accepted.state, accepted.generation),
    (ClientState::Known, 1)
  );
}

#[tokio::test]
async fn a_device_gets_a_ticket_for_its_own_signer_only() {
  let f = Fixture::new().await;
  let ask = async |device: &DeviceKey| {
    let now = f.files.clock.now();
    signed_at(
      &f.app,
      device,
      "POST",
      "/v1/connect-tickets",
      Vec::new(),
      now,
    )
    .await
  };
  let ticket = async |device: &DeviceKey| {
    let reply: serde_json::Value = ok(&ask(device).await);
    reply["ticket"].as_str().unwrap().to_owned()
  };
  let (second, _, _) = f.second_device().await;
  let other = DeviceKey::generate(&mut OsRng);
  create(&f.app, &other).await;
  for purpose in [KeyPurpose::User, KeyPurpose::Signer] {
    let (enrollment, key) = dkg(&f.app, &other, purpose).await;
    activate(&f.app, &other, &enrollment, &key).await;
  }

  // The end, then a MAC over the signer and the end.
  let own = ticket(&f.device).await;
  let (end, mac) = own.split_at(16);
  assert_eq!(
    u64::from_str_radix(end, 16).unwrap(),
    f.files.clock.now() + 20 * 60
  );
  assert_eq!(ticket(&second).await, own);
  let foreign = ticket(&other).await;
  assert_eq!(&foreign[..16], end);
  assert_ne!(&foreign[16..], mac);

  let unknown = DeviceKey::generate(&mut OsRng);
  failure(
    &ask(&unknown).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  f.main()
    .execute(
      "UPDATE devices SET state = 'revoked' WHERE device_key = ?1",
      [key_id(&second).to_bytes()],
    )
    .unwrap();
  failure(
    &ask(&second).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
}
