use std::time::Duration;

use super::*;

#[path = "publication/cancellation.rs"]
mod cancellation;
#[path = "publication/discovery.rs"]
mod discovery;

const INTERRUPT_MAIN: &str =
  "CREATE TRIGGER interrupt_publication BEFORE INSERT ON log_repair_publications
  BEGIN SELECT RAISE(ABORT, 'injected publication failure'); END;";
const INTERRUPT_LOCAL: &str =
  "CREATE TRIGGER interrupt_reconciliation BEFORE DELETE ON log_repair_publish_intents
  BEGIN SELECT RAISE(ABORT, 'injected reconciliation failure'); END;";
const INTERRUPT_COMMIT: &str = "CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);
  CREATE TABLE commit_child(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER interrupt_commit AFTER INSERT ON log_repair_publications BEGIN
    INSERT INTO commit_child VALUES (1);
  END;";

async fn staged(incident: &Incident) -> (LogRepairRound, DeviceKey, PublishEpoch) {
  staged_round(incident, 1).await
}

async fn staged_round(
  incident: &Incident,
  generation: u64,
) -> (LogRepairRound, DeviceKey, PublishEpoch) {
  let LogRepairReply::Begun { round, .. } = ok(
    &control(
      &incident.app,
      &incident.kit,
      &begin(&incident.account, &incident.range, generation),
      NOW,
    )
    .await,
  ) else {
    panic!("expected a repair round")
  };
  assert!(matches!(
    ok(
      &control(
        &incident.app,
        &incident.kit,
        &incident.revoke(round.clone(), &[]),
        NOW
      )
      .await
    ),
    LogRepairReply::Revoked { .. }
  ));
  let browser = DeviceKey::generate(&mut OsRng);
  let evidence = reshare_repair(incident, &browser, NOW).await;
  let candidate = incident.candidate(&round, &evidence, &browser, false);
  stage_v2(&incident.app, &browser, &candidate, NOW).await;
  (round, browser, candidate.publish(random()))
}

fn local(files: &Files) -> Connection {
  let local = Connection::open(files.data().join("local.db")).unwrap();
  local.pragma_update(None, "foreign_keys", true).unwrap();
  local
}

fn ratchet(local: &Connection, account: &Hex32) -> (u64, Vec<u8>) {
  local
    .query_row(
      "SELECT version, value FROM counters WHERE subject = ?1 AND kind = 5",
      [account.to_bytes()],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap()
}

fn pending_operation(local: &Connection, account: [u8; 32]) -> (Vec<u8>, Option<Vec<u8>>) {
  local
    .query_row(
      "SELECT operation, rolled_back_operation FROM log_repair_publish_intents WHERE account_id = ?1",
      [account],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap()
}

fn bind_prior_browser(incident: &Incident) {
  let main = sql(&incident.files);
  let repair = random::<32>();
  // Only the prior publication's registry binding is relevant to this
  // fixture. Its sequence stays outside the tested log history.
  main
    .execute(
      "INSERT INTO log_repair_publications VALUES (?1, ?2, 0, X'00')",
      params![incident.account.to_bytes(), repair],
    )
    .unwrap();
  main
    .execute(
      "UPDATE enrollments SET log_repair_id = ?1 WHERE recipient = ?2",
      params![repair, key_id(&incident.honest).to_bytes()],
    )
    .unwrap();
}

async fn run_until(store: &Store, files: &Files, now: u64, predicate: impl Fn() -> bool) {
  files.clock.set(now);
  let timer = tokio::spawn({
    let store = store.clone();
    let clock = files.clock.clone();
    async move { store.maintain_enrollments(clock).await }
  });
  let result = tokio::time::timeout(Duration::from_secs(5), async {
    while !predicate() {
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await;
  timer.abort();
  let _ = timer.await;
  result.unwrap();
}

async fn assert_closed_sync(app: &Router, browser: &DeviceKey, request: &PublishEpoch, now: u64) {
  assert_eq!(
    at(app, browser, "GET", AFTER, vec![], now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_eq!(
    publish_v2(app, browser, request, now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
}

async fn hold_after_structural_failures(incident: &Incident, local: &Connection) {
  local
    .execute("UPDATE log_repair_rounds SET revoked = 0", [])
    .unwrap();
  for (attempts, offset) in [(1, 0), (2, 1), (3, 3)] {
    run_until(&incident.store, &incident.files, NOW + offset, || {
      row_count(
        local,
        "SELECT coalesce(sum(attempts), 0) FROM log_repair_attempts",
      ) == attempts
    })
    .await;
  }
  local
    .execute("UPDATE log_repair_rounds SET revoked = 1", [])
    .unwrap();
}

#[tokio::test]
async fn held_uncommitted_publication_is_idle_during_maintenance_and_restart() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let main = sql(&incident.files);
  let local = local(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  hold_after_structural_failures(&incident, &local).await;
  main
    .execute_batch("DROP TRIGGER interrupt_publication")
    .unwrap();
  let account = incident.account.to_bytes();
  let operation = pending_operation(&local, account);
  let assert_unchanged = || {
    let attempts: i64 = local
      .query_row(
        "SELECT attempts FROM log_repair_attempts WHERE account_id = ?1",
        [account],
        |row| row.get(0),
      )
      .unwrap();
    assert_eq!(attempts, 3);
    assert_eq!(pending_operation(&local, account), operation);
    assert_eq!(
      row_count(&main, "SELECT count(*) FROM log_repair_publications"),
      0
    );
    assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 0);
    assert_eq!(row_count(&local, "SELECT count(*) FROM isolation"), 0);
  };
  let now = NOW + 7;
  // Another account provides a durable observation that maintenance ran.
  local.execute(
    "INSERT INTO log_repair_publish_intents (account_id, operation, payload) VALUES (?1, ?1, X'00')",
    [random::<32>()],
  ).unwrap();
  run_until(&incident.store, &incident.files, now, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_holds WHERE stage = 'X'",
    ) == 1
  })
  .await;
  // A read through the writer waits for the entire tick, regardless of account order.
  let status = incident.store.repair_status().await.unwrap();
  assert_unchanged();
  assert!(status.contains("held stage=U"));
  assert_closed_sync(&incident.app, &browser, &request, now).await;

  let Incident {
    files, store, app, ..
  } = incident;
  drop((store, app));
  let store = shared_store(&files);
  assert_unchanged();
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("held stage=U")
  );
  let app = files.app(store, ORIGIN, Registration::Open);
  assert_closed_sync(&app, &browser, &request, now).await;
}

#[tokio::test]
async fn repair_release_cli_reports_a_hold_reconciled_during_startup() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let local = local(&incident.files);
  let main = sql(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  hold_after_structural_failures(&incident, &local).await;
  main
    .execute_batch("DROP TRIGGER interrupt_publication")
    .unwrap();
  local.execute_batch(INTERRUPT_LOCAL).unwrap();
  let error = incident
    .store
    .release_repair(incident.account.to_bytes())
    .await
    .unwrap_err();
  assert!(error.to_string().contains("stage C"));
  assert_eq!(ratchet(&local, &incident.account).0, request.base.seq);
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM log_repair_publications"),
    1
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_holds WHERE state = 'held' AND stage = 'C'"
    ),
    1
  );

  let Incident {
    files,
    account,
    store,
    app,
    honest,
    ..
  } = incident;
  drop((store, app));
  // An erroneous second publication must fail even if reconciliation can proceed.
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  let release = || {
    Command::new(env!("CARGO_BIN_EXE_rime-server"))
      .args(["repair", "release", account.as_str()])
      .env("RIME_DATA_DIR", files.data())
      .env("RIME_MASTER_KEY_FILE", files.key())
      .env("RIME_JOB_PROTOCOL", "shared")
      .output()
      .unwrap()
  };
  let failed = release();
  assert_eq!(failed.status.code(), Some(1));
  assert!(String::from_utf8_lossy(&failed.stderr).contains("injected reconciliation failure"));
  assert_eq!(ratchet(&local, &account).0, request.base.seq);
  local
    .execute_batch(
      "DROP TRIGGER interrupt_reconciliation; UPDATE log_repair_attempts SET next_at = 0",
    )
    .unwrap();

  let completed = release();
  assert_eq!(
    completed.status.code(),
    Some(0),
    "{}",
    String::from_utf8_lossy(&completed.stderr)
  );
  assert_eq!(
    String::from_utf8_lossy(&completed.stdout).trim(),
    "Repair publication reconciled during startup. No release needed.",
  );
  assert_eq!(ratchet(&local, &account).0, request.checkpoint.seq);
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM log_repair_publications"),
    1
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT (SELECT count(*) FROM intent) + (SELECT count(*) FROM log_repair_publish_intents)
     + (SELECT count(*) FROM log_repair_holds) + (SELECT count(*) FROM log_repair_attempts)"
    ),
    0
  );
  let absent = release();
  assert_eq!(absent.status.code(), Some(1));
  assert!(
    String::from_utf8_lossy(&absent.stderr).contains("repair publication has no hold to release")
  );

  let now = NOW + 3;
  let app = files.app(shared_store(&files), ORIGIN, Registration::Open);
  let head: SyncHead = ok(&publish_v2(&app, &browser, &request, now).await);
  assert_eq!(head, head_of(&request.checkpoint));
  assert_eq!(
    at(&app, &honest, "GET", AFTER, vec![], now).await.0,
    StatusCode::OK
  );
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "one durable hold is observed through attempts, restart, and release"
)]
async fn hold_survives_interleaved_failures_restart_and_interrupted_release() {
  let incident = Incident::new().await;
  let main = sql(&incident.files);
  let local = local(&incident.files);
  let pending: RevokeDeviceResponse = ok(
    &signed(
      &incident.app,
      &incident.honest,
      "POST",
      &revoke_path(&incident.alternate),
      b"{}".to_vec(),
    )
    .await,
  );
  let (round, browser, request) = staged(&incident).await;
  bind_prior_browser(&incident);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_publish_intents WHERE operation = rolled_back_operation"
    ),
    1
  );
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 0);
  for (index, offset, revoked) in [(1, 0, false), (2, 1, true), (3, 3, false), (4, 7, false)] {
    local
      .execute("UPDATE log_repair_rounds SET revoked = ?1", [revoked])
      .unwrap();
    run_until(&incident.store, &incident.files, NOW + offset, || {
      row_count(
        &local,
        "SELECT coalesce(sum(attempts), 0) FROM log_repair_attempts",
      ) == index
    })
    .await;
  }
  local
    .execute("UPDATE log_repair_rounds SET revoked = 1", [])
    .unwrap();
  let status = incident.store.repair_status().await.unwrap();
  assert!(status.contains("held stage=U classification=structural structural=3 attempts=4"));
  let now = pending.effective_at.max(round.expires_at);
  incident.files.clock.set(now);
  for key in [&incident.kit, &incident.honest] {
    let list: DeviceList = ok(&signed_at(&incident.app, key, "GET", DEVICES, vec![], now).await);
    assert_eq!(list.repair_target_count, Some(1));
  }
  assert_eq!(
    at(
      &incident.app,
      &incident.alternate,
      "GET",
      DEVICES,
      vec![],
      now
    )
    .await
    .0,
    StatusCode::FORBIDDEN
  );
  assert_eq!(
    at(&incident.app, &browser, "GET", DEVICES, vec![], now)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_closed_sync(&incident.app, &browser, &request, now).await;
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_rounds WHERE ended = 0"
    ),
    1
  );
  assert_eq!(
    local
      .query_row(
        "SELECT count(*) FROM tombstones WHERE device_key = ?1",
        [key_id(&incident.alternate).to_bytes()],
        |row| row.get::<_, i64>(0)
      )
      .unwrap(),
    0
  );

  let Incident {
    files,
    store,
    app,
    account,
    honest,
    ..
  } = incident;
  assert!(
    store
      .release_repair(account.to_bytes())
      .await
      .unwrap_err()
      .to_string()
      .contains("remains held")
  );
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("held stage=U classification=temporary")
  );
  local
    .execute("UPDATE log_repair_holds SET state = 'releasing'", [])
    .unwrap();
  local
    .execute("INSERT INTO isolation VALUES (?1, 5)", [account.to_bytes()])
    .unwrap();
  main
    .execute_batch("DROP TRIGGER interrupt_publication")
    .unwrap();
  drop((store, app));
  let store = shared_store(&files);
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("releasing (interrupted) stage=U")
  );
  assert!(store.release_repair(account.to_bytes()).await.is_err());
  assert_eq!(
    at(&app, &honest, "GET", DEVICES, vec![], now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert!(store.recover_sync_log(account.to_bytes()).await.unwrap());
  assert_closed_sync(&app, &browser, &request, now).await;

  let other = random::<32>();
  local
    .execute("INSERT INTO intent VALUES (?1, 0)", [other])
    .unwrap();
  local
    .execute(
      "INSERT INTO intent_targets VALUES (?1, ?2, 7, NULL, NULL, 0, X'')",
      params![other, account.to_bytes()],
    )
    .unwrap();
  assert!(store.release_repair(account.to_bytes()).await.is_err());
  local
    .execute("DELETE FROM intent WHERE op_uuid = ?1", [other])
    .unwrap();
  main
    .execute_batch(
      "CREATE TEMP TABLE removed_parts AS SELECT * FROM sync_parts;
    DELETE FROM sync_parts;",
    )
    .unwrap();
  assert!(store.release_repair(account.to_bytes()).await.is_err());
  main
    .execute_batch("INSERT INTO sync_parts SELECT * FROM removed_parts;")
    .unwrap();
  store.release_repair(account.to_bytes()).await.unwrap();
  let head: SyncHead = ok(&publish_v2(&app, &browser, &request, now).await);
  assert_eq!(head, head_of(&request.checkpoint));
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_holds"),
    0
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_attempts"),
    0
  );
}

async fn assert_closed_sync_after_publish(
  incident: &Incident,
  browser: &DeviceKey,
  request: &PublishEpoch,
) {
  assert_eq!(
    publish_v2(&incident.app, browser, request, NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_closed_sync(&incident.app, browser, request, NOW).await;
}

#[tokio::test]
async fn committed_publication_stays_closed_until_restore_reconciles_it() {
  let incident = Incident::new().await;
  let (round, browser, request) = staged(&incident).await;
  bind_prior_browser(&incident);
  let mailbox = d1_test_mailbox(&incident.app, NOW).await;
  let local = local(&incident.files);
  local.execute_batch(INTERRUPT_LOCAL).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  assert_repair_browser_authority(&incident.app, &browser, &mailbox, NOW, false).await;
  assert_eq!(
    at(
      &incident.app,
      &incident.honest,
      "GET",
      "/v1/security-changes/after/0",
      vec![],
      NOW
    )
    .await
    .0,
    StatusCode::OK
  );
  assert_eq!(
    at(&incident.app, &browser, "GET", DEVICES, vec![], NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_eq!(ratchet(&local, &incident.account).0, request.base.seq);
  run_until(&incident.store, &incident.files, NOW, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_attempts WHERE stage = 'C' AND attempts = 1",
    ) == 1
  })
  .await;
  local
    .execute(
      "INSERT INTO log_repair_holds VALUES (?1, 'held', 'U', 'temporary', ?2)",
      params![incident.account.to_bytes(), NOW],
    )
    .unwrap();
  discovery::assert_committed_repair_closed(&incident, round).await;
  local
    .execute(
      "UPDATE log_repair_holds SET state = 'releasing', stage = 'C'",
      [],
    )
    .unwrap();
  let snapshot = incident.files.root.join("committed-repair.db");
  incident.store.backup(snapshot.clone(), NOW).await.unwrap();
  let Incident {
    files,
    store,
    app,
    account,
    ..
  } = incident;
  drop((store, app));
  fs::copy(&snapshot, files.data().join("main.db")).unwrap();
  local
    .execute("INSERT INTO isolation VALUES (?1, 5)", [account.to_bytes()])
    .unwrap();
  let store = shared_store(&files);
  assert_eq!(ratchet(&local, &account).0, request.base.seq);
  assert!(store.repair_status().await.unwrap().contains("stage=C"));
  local
    .execute_batch("DROP TRIGGER interrupt_reconciliation")
    .unwrap();
  local
    .execute("UPDATE log_repair_attempts SET next_at = 0", [])
    .unwrap();
  assert!(store.confirm_restore().await.unwrap());
  assert_eq!(ratchet(&local, &account).0, request.checkpoint.seq);
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_publish_intents"),
    0
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM isolation WHERE kind = 5"),
    1
  );
  assert!(store.recover_sync_log(account.to_bytes()).await.unwrap());
  let app = files.app(store, ORIGIN, Registration::Open);
  let head: SyncHead = ok(&publish_v2(&app, &browser, &request, NOW).await);
  assert_eq!(head, head_of(&request.checkpoint));
  assert_repair_browser_authority(&app, &browser, &mailbox, NOW, true).await;
}

#[tokio::test]
async fn failed_commit_keeps_generic_intent_and_becomes_indeterminate_after_restore() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let backup = incident.files.root.join("uncommitted-repair.db");
  incident.store.backup(backup.clone(), NOW).await.unwrap();
  let main = sql(&incident.files);
  main.execute_batch(INTERRUPT_COMMIT).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  let local = local(&incident.files);
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_publish_intents WHERE rolled_back_operation IS NULL"
    ),
    1
  );
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM log_repair_publications"),
    0
  );
  assert!(
    incident
      .store
      .repair_status()
      .await
      .unwrap()
      .contains("stage=U")
  );
  assert_eq!(
    at(&incident.app, &incident.kit, "GET", DEVICES, vec![], NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  let Incident {
    files,
    store,
    app,
    account,
    ..
  } = incident;
  drop((store, app, main));
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let store = shared_store(&files);
  assert!(store.confirm_restore().await.unwrap());
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("held stage=X classification=indeterminate")
  );
  assert!(store.release_repair(account.to_bytes()).await.is_err());
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(ratchet(&local, &account).0, request.base.seq);
  let app = files.app(store, ORIGIN, Registration::Open);
  assert_closed_sync(&app, &browser, &request, NOW).await;
}

#[tokio::test]
async fn retry_replaces_rollback_proof_and_durable_backoff_skips_early_ticks() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let local = local(&incident.files);
  let main = sql(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  let previous: Vec<u8> = local
    .query_row(
      "SELECT rolled_back_operation FROM log_repair_publish_intents",
      [],
      |row| row.get(0),
    )
    .unwrap();
  local
    .execute(
      "UPDATE log_repair_publish_intents SET restore_run = NULL",
      [],
    )
    .unwrap();
  assert!(
    incident
      .store
      .repair_status()
      .await
      .unwrap()
      .contains("stage=X")
  );
  local
    .execute(
      "UPDATE log_repair_publish_intents SET restore_run = X''",
      [],
    )
    .unwrap();
  main
    .execute_batch("DROP TRIGGER interrupt_publication")
    .unwrap();
  main.execute_batch(INTERRUPT_COMMIT).unwrap();
  run_until(&incident.store, &incident.files, NOW, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_attempts WHERE stage = 'U' AND attempts = 1",
    ) == 1
  })
  .await;
  let current = pending_operation(&local, incident.account.to_bytes());
  assert_ne!(current.0, previous);
  assert!(current.1.is_none());

  // The other account's hold proves that maintenance ran while the first
  // publication was still before its next durable attempt.
  local.execute(
    "INSERT INTO log_repair_publish_intents (account_id, operation, payload) VALUES (?1, ?1, X'00')",
    [random::<32>()],
  ).unwrap();
  run_until(&incident.store, &incident.files, NOW - 299, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_holds WHERE stage = 'X'",
    ) == 1
  })
  .await;
  incident.store.repair_status().await.unwrap();
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_attempts WHERE stage = 'U' AND attempts = 1"
    ),
    1
  );
  // With the clock rolled back one more second, the old deadline is
  // more than 300 seconds away. An actual retry replaces the operation.
  run_until(&incident.store, &incident.files, NOW - 300, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_attempts WHERE stage = 'U' AND attempts = 2",
    ) == 1
  })
  .await;
  let retried = pending_operation(&local, incident.account.to_bytes());
  assert_ne!(retried.0, current.0);
  assert!(retried.1.is_none());
  local
    .execute("DELETE FROM intent WHERE op_uuid = ?1", [&retried.0])
    .unwrap();
  local
    .execute(
      "UPDATE log_repair_publish_intents SET rolled_back_operation = ?2 WHERE operation = ?1",
      params![retried.0, previous],
    )
    .unwrap();
  run_until(&incident.store, &incident.files, NOW, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_holds WHERE stage = 'X'",
    ) == 2
  })
  .await;
  assert_closed_sync(&incident.app, &browser, &request, NOW).await;
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "all route checks observe the same unreadable publication"
)]
async fn damaged_publication_remains_closed_even_when_the_hold_cannot_be_written() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let mailbox = d1_test_mailbox(&incident.app, NOW).await;
  let local = local(&incident.files);
  local.execute_batch(INTERRUPT_LOCAL).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  let main = sql(&incident.files);
  let backup = incident.files.root.join("damaged-repair.db");
  // Capture a snapshot containing a commit whose pending candidate can no longer be read.
  local
    .execute("UPDATE log_repair_publish_intents SET payload = X'01'", [])
    .unwrap();
  incident.store.backup(backup.clone(), NOW).await.unwrap();
  let Incident {
    files,
    store,
    app,
    account,
    honest,
    honest_pairs,
    writer,
    ..
  } = incident;
  drop((store, app, main));
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let store = shared_store(&files);
  // An applied generic operation cannot substitute for the damaged publication evidence.
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(ratchet(&local, &account).0, request.base.seq);
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("pending stage=X")
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_attempts"),
    0
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_holds"),
    0
  );
  local
    .execute_batch(
      "CREATE TRIGGER interrupt_hold BEFORE INSERT ON log_repair_holds
     BEGIN SELECT RAISE(ABORT, 'injected hold failure'); END;",
    )
    .unwrap();
  assert!(store.confirm_restore().await.unwrap());
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(ratchet(&local, &account).0, request.base.seq);
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_attempts"),
    0
  );
  local
    .execute(
      "DELETE FROM intent WHERE op_uuid = (SELECT operation FROM log_repair_publish_intents)",
      [],
    )
    .unwrap();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  assert_closed_sync(&app, &browser, &request, NOW).await;
  assert_repair_browser_authority(&app, &browser, &mailbox, NOW, false).await;
  assert!(
    !store
      .scopes_closed(vec![Scope {
        subject: account.to_bytes(),
        kind: CounterKind::LogHead
      }])
      .await
      .unwrap()
  );
  for (key, path) in [
    (&browser, DEVICES),
    (&honest, DEVICES),
    (&browser, REVOCATION),
  ] {
    assert_eq!(
      at(&app, key, "GET", path, vec![], NOW).await.0,
      StatusCode::SERVICE_UNAVAILABLE
    );
  }
  assert_eq!(
    at(&app, &browser, "PUT", SELF_PUSH, json(&subscription()), NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert!(
    at(
      &app,
      &browser,
      "GET",
      "/v1/devices/self/push/probe",
      vec![],
      NOW
    )
    .await
    .0
    .is_client_error()
  );
  assert_eq!(
    at(&app, &browser, "GET", "/v1/sessions", vec![], NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  let new = DeviceKey::generate(&mut OsRng);
  let main = sql(&files);
  let count = row_count(&main, "SELECT count(*) FROM enrollments");
  let start = start_body(reshare_spec(&new, &honest_pairs.0, KeyPurpose::User, &[]));
  assert_eq!(
    at(&app, &honest, "POST", START, start, NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_eq!(row_count(&main, "SELECT count(*) FROM enrollments"), count);
  assert_eq!(
    at(&app, &writer, "GET", REVOCATION, vec![], NOW).await.0,
    StatusCode::OK
  );
  let other = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &other).await;
  assert_eq!(
    at(&app, &other, "GET", DEVICES, vec![], NOW).await.0,
    StatusCode::OK
  );
  local.execute_batch("DROP TRIGGER interrupt_hold").unwrap();
  run_until(&store, &files, NOW, || {
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_attempts WHERE stage = 'X' AND attempts = 1",
    ) == 1
  })
  .await;
  assert!(
    store
      .repair_status()
      .await
      .unwrap()
      .contains("held stage=X classification=indeterminate")
  );
}
