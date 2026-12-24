//! A claim that carries out a press, refused because the ECDH budget is spent. The device may be asleep afterwards,
//! so the server has to wake it again.

use std::collections::BTreeMap;

use rime_api::ApprovalWait;
use rusqlite::types::Value;

use super::*;

/// A request that waits for the user since `NOW`. The first notice went out then.
async fn waiting(f: &Fixture, devices: &[Id]) -> (Id, ApprovalWait) {
  for key in devices {
    f.main()
      .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [key])
      .unwrap();
  }
  let id = f.enqueue("pressed while the budget is spent").await;
  let claim = f.claim_http(id).await;
  ok::<JobStepReply>(&f.job_post(id, "steps", &bind(&claim, 7, 8)).await);
  let (_, approval) = wait(f, id, &claim).await;
  sent(f, NOW);
  (id, approval)
}

/// Every notice that was queued has left at `at`.
fn sent(f: &Fixture, at: u64) {
  let db = f.main();
  db.execute("DELETE FROM job_approval_pushes", []).unwrap();
  db.execute("UPDATE job_approval_waits SET pushed_at = ?1", [at])
    .unwrap();
}

/// Replaces the uses of the account's budget.
fn spend(f: &Fixture, uses: &[u64]) {
  let mut db = f.main();
  let tx = db.transaction().unwrap();
  tx.execute("DELETE FROM job_ecdh_uses", []).unwrap();
  for used_at in uses {
    tx.execute(
      "INSERT INTO job_ecdh_uses (account_id, device_key, pair_id, job_id, fence, peer, used_at)
       VALUES (?1, ?2, ?3, X'', 0, X'', ?4)",
      rusqlite::params![f.account, f.device_id(), f.pairs().signer, used_at],
    )
    .unwrap();
  }
  tx.commit().unwrap();
}

fn queued(f: &Fixture) -> Vec<(Id, u64)> {
  f.main()
    .prepare("SELECT device_key, next_attempt_at FROM job_approval_pushes ORDER BY next_attempt_at, device_key")
    .unwrap()
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

/// Both databases, table by table, without the rows that only stop a repeated HTTP request.
fn stored(f: &Fixture) -> BTreeMap<String, Vec<Vec<Value>>> {
  let mut tables = BTreeMap::new();
  for file in ["main.db", "local.db"] {
    let db = Connection::open(f.files.data().join(file)).unwrap();
    let names: Vec<String> = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'auth_replays'")
      .unwrap()
      .query_map([], |row| row.get(0))
      .unwrap()
      .collect::<Result<_, _>>()
      .unwrap();
    for name in names {
      let mut statement = db.prepare(&format!("SELECT * FROM \"{name}\"")).unwrap();
      let columns = statement.column_count();
      let rows = statement
        .query_map([], |row| (0..columns).map(|i| row.get(i)).collect())
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
      tables.insert(format!("{file} {name}"), rows);
    }
  }
  tables
}

async fn refused(f: &Fixture, device: &DeviceKey, id: Id, approval: &ApprovalWait) -> Option<u64> {
  let body = serde_json::to_vec(&claim_for(approval)).unwrap();
  let response = f.job_http(device, id, "claim", body).await;
  failure(
    &response,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  let detail: ApiError = serde_json::from_slice(&response.1).unwrap();
  detail.error.retry_after_ms
}

#[tokio::test]
async fn a_claim_without_budget_queues_one_notice_for_its_device_and_changes_nothing_else() {
  let f = shared_fixture(300).await;
  let (second, _, _) = f.second_device().await;
  let other = key_id(&second).to_bytes();
  let (id, approval) = waiting(&f, &[f.device_id(), other]).await;
  // The first use ends at 60, the second at 67. A decryption needs both.
  let uses: Vec<u64> = [0, 7]
    .into_iter()
    .chain((0..118).map(|_| 9))
    .map(|offset| NOW + offset)
    .collect();
  spend(&f, &uses);
  f.files.clock.set(NOW + 20);

  let before = stored(&f);
  let stale = ApprovalWait {
    fence: approval.fence + 1,
    ..approval.clone()
  };
  for (request, code) in [
    (claim_for(&stale), ErrorCode::LeaseLost),
    (JobClaimRequest::default(), ErrorCode::Conflict),
  ] {
    failure(
      &f.job_post(id, "claim", &request).await,
      StatusCode::CONFLICT,
      code,
    );
  }
  assert_eq!(stored(&f), before);

  assert_eq!(
    refused(&f, &f.device, id, &approval).await,
    Some(40_000),
    "the answer stays as it was"
  );
  assert_eq!(queued(&f), [(f.device_id(), NOW + 67)]);
  let after = stored(&f);
  let changed: Vec<&str> = before
    .iter()
    .filter(|(table, rows)| after[*table] != **rows)
    .map(|(table, _)| table.as_str())
    .collect();
  assert_eq!(
    changed,
    ["main.db job_approval_pushes", "main.db job_approval_waits"]
  );
  f.main()
    .execute("UPDATE job_approval_waits SET repeats = repeats - 1", [])
    .unwrap();
  assert_eq!(
    stored(&f)["main.db job_approval_waits"],
    before["main.db job_approval_waits"],
    "only the count of the notices"
  );
  f.main()
    .execute("UPDATE job_approval_waits SET repeats = repeats + 1", [])
    .unwrap();

  // An open page asks again every few seconds.
  for offset in 21..40 {
    f.files.clock.set(NOW + offset);
    refused(&f, &f.device, id, &approval).await;
  }
  assert_eq!(stored(&f), after);

  // Another device that is refused gets its own notice, until it is revoked.
  refused(&f, &second, id, &approval).await;
  assert_eq!(queued(&f).len(), 2);
  sent(&f, NOW + 40);
  f.store
    .revoke(Tombstone {
      account: f.account,
      device: other,
      pair: None,
      at: NOW + 40,
    })
    .await
    .unwrap();
  let body = serde_json::to_vec(&claim_for(&approval)).unwrap();
  failure(
    &f.job_http(&second, id, "claim", body).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  assert_eq!(queued(&f), []);

  // At the time of the notice the claim leaves room for one more use.
  f.files.clock.set(NOW + 67);
  ok::<JobClaim>(&f.job_post(id, "claim", &claim_for(&approval)).await);
  let in_window: u64 = f
    .main()
    .query_row(
      "SELECT count(*) FROM job_ecdh_uses WHERE used_at > ?1",
      [NOW + 7],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(in_window, 119);
}

#[tokio::test]
async fn notices_after_a_refusal_share_the_count_the_spacing_and_the_deadline() {
  let f = shared_fixture(300).await;
  let (id, approval) = waiting(&f, &[f.device_id()]).await;
  let device = f.device_id();
  let refuse = async |spent: u64, at: u64| {
    spend(&f, &[NOW + spent; 120]);
    f.files.clock.set(NOW + at);
    refused(&f, &f.device, id, &approval).await;
    queued(&f)
  };
  // Never less than 15 seconds after the last notice, although the budget has room sooner.
  sent(&f, NOW + 60);
  assert_eq!(refuse(10, 65).await, [(device, NOW + 75)]);
  sent(&f, NOW + 75);

  // A lease that ends unfinished counts too.
  f.files.clock.set(NOW + 80);
  let claim: JobClaim = ok(&f.job_post(id, "claim", &claim_for(&approval)).await);
  let release = JobRelease {
    lease: lease(&claim),
  };
  assert_eq!(
    f.job_post(id, "release", &release).await.0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(queued(&f), [(device, NOW + 90)]);
  // This notice is on its way when the device, awake for another reason, is refused. The next one keeps its distance.
  assert_eq!(refuse(35, 92).await, [(device, NOW + 107)]);
  sent(&f, NOW + 107);

  assert_eq!(refuse(150, 155).await, [(device, NOW + 210)]);
  sent(&f, NOW + 210);
  // At the deadline it is too late. That takes nothing from the count.
  assert_eq!(refuse(240, 241).await, []);
  assert_eq!(refuse(239, 241).await, [(device, NOW + 299)]);
  sent(&f, NOW + 242);
  assert_eq!(refuse(200, 243).await, [], "five for one wait");

  f.files.clock.set(NOW + 300);
  assert_ne!(
    f.job_post(id, "claim", &claim_for(&approval)).await.0,
    StatusCode::OK
  );
  assert_eq!(queued(&f), []);
}
