use rusqlite::OptionalExtension as _;

use super::*;

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn held_cancel_requires_live_uncommitted_evidence_and_an_eligible_kit() {
  let incident = Incident::new().await;
  let (round, browser, request) = staged(&incident).await;
  let account = incident.account.to_bytes();
  let main = sql(&incident.files);
  let local = local(&incident.files);
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: round.clone(),
  };
  main.execute_batch(INTERRUPT_COMMIT).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  assert_eq!(
    control(&incident.app, &incident.kit, &cancel, NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  for attempt in 1..=10 {
    run_until(
      &incident.store,
      &incident.files,
      NOW + (attempt - 1) * 300,
      || {
        row_count(
          &local,
          "SELECT coalesce(sum(attempts), 0) FROM log_repair_attempts",
        ) == i64::try_from(attempt).unwrap()
      },
    )
    .await;
  }
  let now = NOW + 2700;
  assert!(
    incident
      .store
      .repair_status()
      .await
      .unwrap()
      .contains("held stage=U")
  );
  let (operation, rollback) = pending_operation(&local, account);
  assert_eq!(rollback, None);
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM shared_log_intents"),
    1
  );
  assert_eq!(
    control(&incident.app, &incident.honest, &cancel, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  // A currently registered kit must still be a recoverer in the pinned log.
  main
    .execute(
      "UPDATE devices SET kit_generation = 100 WHERE device_key = ?1",
      [key_id(&incident.honest).to_bytes()],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.honest, &cancel, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  main
    .execute(
      "UPDATE devices SET kit_generation = NULL WHERE device_key = ?1",
      [key_id(&incident.honest).to_bytes()],
    )
    .unwrap();

  for (db, change, undo) in [
    (&local, "UPDATE log_repair_holds SET state = 'releasing'", "UPDATE log_repair_holds SET state = 'held'"),
    (&local, "UPDATE log_repair_holds SET stage = 'X'", "UPDATE log_repair_holds SET stage = 'U'"),
    (&local, "UPDATE log_repair_publish_intents SET restore_run = NULL", "UPDATE log_repair_publish_intents SET restore_run = X''"),
    (&local, "UPDATE log_repair_publish_intents SET restore_run = randomblob(32)", "UPDATE log_repair_publish_intents SET restore_run = X''"),
    (&local, "UPDATE intent SET base_seq = base_seq + 10000", "UPDATE intent SET base_seq = base_seq - 10000"),
    (&local, "UPDATE counters SET version = version + 1 WHERE kind = 5", "UPDATE counters SET version = version - 1 WHERE kind = 5"),
    (&main, "UPDATE counters SET version = version + 1 WHERE kind = 5", "UPDATE counters SET version = version - 1 WHERE kind = 5"),
    (&local, "INSERT INTO isolation SELECT account_id, 5 FROM log_repair_publish_intents", "DELETE FROM isolation"),
    (&local, "INSERT INTO intent VALUES (zeroblob(32), 0);
        INSERT INTO intent_targets SELECT zeroblob(32), account_id, 6, NULL, NULL, 1, X'' FROM log_repair_publish_intents",
      "DELETE FROM intent WHERE op_uuid = zeroblob(32)"),
  ] {
    db.execute_batch(change).unwrap();
    assert_eq!(
      control(&incident.app, &incident.kit, &cancel, now).await.0,
      StatusCode::SERVICE_UNAVAILABLE,
      "{change}"
    );
    assert_eq!(pending_operation(&local, account).0, operation);
    db.execute_batch(undo).unwrap();
  }
  for db in [&main, &local] {
    db.execute(
      "UPDATE counters SET value = zeroblob(32) WHERE kind = 5",
      [],
    )
    .unwrap();
    assert_eq!(
      control(&incident.app, &incident.kit, &cancel, now).await.0,
      StatusCode::SERVICE_UNAVAILABLE
    );
    db.execute(
      "UPDATE counters SET value = ?1 WHERE kind = 5",
      [request.base.hash.to_bytes()],
    )
    .unwrap();
  }
  main
    .execute("INSERT INTO applied_ops VALUES (?1, 1000000)", [&operation])
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.kit, &cancel, now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  main
    .execute("DELETE FROM applied_ops WHERE op_uuid = ?1", [&operation])
    .unwrap();
  main.execute_batch("DROP TRIGGER interrupt_commit").unwrap();
  main
    .execute(
      "INSERT INTO log_repair_publications VALUES (?1, ?2, ?3, X'00')",
      params![account, round.repair_id.to_bytes(), request.base.seq],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.kit, &cancel, now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  main
    .execute("DELETE FROM log_repair_publications", [])
    .unwrap();
  let payload: Vec<u8> = local
    .query_row(
      "SELECT payload FROM log_repair_publish_intents",
      [],
      |row| row.get(0),
    )
    .unwrap();
  let mut wrong_payload: serde_json::Value = serde_json::from_slice(&payload).unwrap();
  let other_repair = random::<32>();
  wrong_payload["repair_id"] = serde_json::to_value(other_repair).unwrap();
  local
    .execute(
      "UPDATE log_repair_publish_intents SET repair_id = ?1, payload = ?2",
      params![other_repair, serde_json::to_vec(&wrong_payload).unwrap()],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.kit, &cancel, now).await.0,
    StatusCode::CONFLICT
  );
  local
    .execute(
      "UPDATE log_repair_publish_intents SET repair_id = ?1, payload = ?2",
      params![round.repair_id.to_bytes(), payload],
    )
    .unwrap();
  let mut wrong_round = round;
  wrong_round.repair_id = Hex32::from_bytes(&random());
  assert_eq!(
    control(
      &incident.app,
      &incident.kit,
      &LogRepairControl::Cancel {
        op_id: op(),
        round: wrong_round
      },
      now,
    )
    .await
    .0,
    StatusCode::CONFLICT
  );

  // A failed local commit must leave even the round and browser tombstone intact.
  local.execute_batch(INTERRUPT_LOCAL).unwrap();
  assert_eq!(
    control(&incident.app, &incident.kit, &cancel, now).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_rounds WHERE ended = 0"
    ),
    1
  );
  assert_eq!(row_count(&local, "SELECT count(*) FROM intent"), 1);
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_holds"),
    1
  );
  assert_eq!(row_count(&local, "SELECT count(*) FROM tombstones"), 1);
  local
    .execute_batch("DROP TRIGGER interrupt_reconciliation")
    .unwrap();
  let deadline = now - 1;
  main
    .execute(
      "UPDATE devices SET state = 'revocation_pending', revocation_at = ?2 WHERE device_key = ?1",
      params![key_id(&incident.alternate).to_bytes(), deadline],
    )
    .unwrap();

  assert_eq!(
    ok::<LogRepairReply>(&control(&incident.app, &incident.kit, &cancel, now).await),
    LogRepairReply::Cancelled {}
  );
  for table in [
    "intent",
    "intent_targets",
    "shared_log_intents",
    "log_repair_publish_intents",
    "log_repair_attempts",
    "log_repair_holds",
  ] {
    assert_eq!(
      row_count(&local, &format!("SELECT count(*) FROM {table}")),
      0,
      "{table}"
    );
  }
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM log_repair_publications"),
    0
  );
  let audit_state: String = local
    .query_row(
      "SELECT state FROM audit_outbox WHERE operation = ?1",
      [&operation],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(audit_state, "aborted");
  assert_eq!(row_count(&local, "SELECT count(*) FROM tombstones"), 2);
  assert_eq!(
    ratchet(&local, &incident.account),
    (request.base.seq, request.base.hash.to_bytes().to_vec())
  );
  assert_eq!(
    ratchet(&main, &incident.account),
    ratchet(&local, &incident.account)
  );
  let finalized_deadline = || {
    local
      .query_row(
        "SELECT revoked_at FROM tombstones WHERE device_key = ?1",
        [key_id(&incident.alternate).to_bytes()],
        |row| row.get::<_, u64>(0),
      )
      .optional()
      .unwrap()
  };
  assert_eq!(finalized_deadline(), None);
  run_until(&incident.store, &incident.files, now, || {
    finalized_deadline().is_some()
  })
  .await;
  assert_eq!(finalized_deadline(), Some(deadline));
  assert_eq!(
    at(&incident.app, &incident.honest, "GET", DEVICES, vec![], now)
      .await
      .0,
    StatusCode::OK
  );
  assert_eq!(
    at(&incident.app, &incident.honest, "GET", AFTER, vec![], now)
      .await
      .0,
    StatusCode::OK
  );
  assert_eq!(
    publish_v2(&incident.app, &browser, &request, now).await.0,
    StatusCode::FORBIDDEN
  );
  assert!(incident.store.release_repair(account).await.is_err());
}

async fn assert_ineligible_alternate_cannot_cancel(
  incident: &Incident,
  main: &Connection,
  local: &Connection,
  cancel: &LogRepairControl,
  now: u64,
) {
  local
    .execute(
      "UPDATE log_repair_rounds SET displaced_kit = ?1",
      [key_id(&incident.alternate).to_bytes()],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.alternate, cancel, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  local
    .execute("UPDATE log_repair_rounds SET displaced_kit = NULL", [])
    .unwrap();
  main
    .execute(
      "UPDATE devices SET kit_generation = NULL WHERE device_key = ?1",
      [key_id(&incident.alternate).to_bytes()],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.alternate, cancel, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  main
    .execute(
      "UPDATE devices SET kit_generation = 2 WHERE device_key = ?1",
      [key_id(&incident.alternate).to_bytes()],
    )
    .unwrap();
  main
    .execute(
      "UPDATE devices SET state = 'revocation_pending', revocation_at = ?2 WHERE device_key = ?1",
      params![key_id(&incident.alternate).to_bytes(), now],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.alternate, cancel, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  main
    .execute(
      "UPDATE devices SET state = 'active', revocation_at = NULL WHERE device_key = ?1",
      [key_id(&incident.alternate).to_bytes()],
    )
    .unwrap();
}

#[tokio::test]
async fn held_cancel_by_another_kit_is_replayed_after_restart() {
  let incident = Incident::new().await;
  let (round, browser, request) = staged(&incident).await;
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  let main = sql(&incident.files);
  let local = local(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  hold_after_structural_failures(&incident, &local).await;
  let (operation, rollback) = pending_operation(&local, incident.account.to_bytes());
  assert_eq!(rollback, Some(operation));
  let now = NOW + 3;
  local
    .execute(
      "UPDATE log_repair_publish_intents SET rolled_back_operation = NULL",
      [],
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.alternate, &cancel, now)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  local
    .execute(
      "UPDATE log_repair_publish_intents SET rolled_back_operation = operation",
      [],
    )
    .unwrap();
  assert_ineligible_alternate_cannot_cancel(&incident, &main, &local, &cancel, now).await;

  // Fail the main DB tombstone after the side DB cancellation has committed.
  main
    .execute_batch(
      "CREATE TRIGGER interrupt_cancel BEFORE INSERT ON tombstones
    BEGIN SELECT RAISE(ABORT, 'injected cancellation failure'); END;",
    )
    .unwrap();
  assert_eq!(
    control(&incident.app, &incident.alternate, &cancel, now)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_rounds WHERE ended = 1 AND cancel_op IS NOT NULL"
    ),
    1
  );
  let Incident {
    files,
    app,
    store,
    alternate,
    account,
    range,
    ..
  } = incident;
  drop((app, store));
  main.execute_batch("DROP TRIGGER interrupt_cancel").unwrap();
  let store = shared_store(&files);
  assert!(store.release_repair(account.to_bytes()).await.is_err());
  let app = files.app(store, ORIGIN, Registration::Open);
  let reply = control(&app, &alternate, &cancel, now).await;
  assert_eq!(ok::<LogRepairReply>(&reply), LogRepairReply::Cancelled {});
  assert_eq!(control(&app, &alternate, &cancel, now).await, reply);
  let mut different = cancel.clone();
  let LogRepairControl::Cancel { round, .. } = &mut different else {
    unreachable!()
  };
  round.generation += 1;
  assert_eq!(
    control(&app, &alternate, &different, now).await.0,
    StatusCode::CONFLICT
  );
  assert_eq!(row_count(&main, "SELECT count(*) FROM tombstones"), 2);
  assert_eq!(
    publish_v2(&app, &browser, &request, now).await.0,
    StatusCode::FORBIDDEN
  );
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&app, &alternate, &begin(&account, &range, 2), now).await)
  else {
    panic!("expected a new repair round")
  };
  assert_eq!(round.generation, 2);
}

#[tokio::test]
async fn held_cancel_and_operator_release_have_only_one_winner() {
  let incident = Incident::new().await;
  let (round, browser, request) = staged(&incident).await;
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  let main = sql(&incident.files);
  let local = local(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  hold_after_structural_failures(&incident, &local).await;
  main
    .execute_batch("DROP TRIGGER interrupt_publication")
    .unwrap();
  let now = NOW + 3;
  let (reply, release) = tokio::join!(
    control(&incident.app, &incident.alternate, &cancel, now),
    incident.store.release_repair(incident.account.to_bytes()),
  );
  if release.is_ok() {
    assert_eq!(reply.0, StatusCode::CONFLICT);
    assert_eq!(
      row_count(&main, "SELECT count(*) FROM log_repair_publications"),
      1
    );
    assert_eq!(
      row_count(
        &local,
        "SELECT count(*) FROM log_repair_rounds WHERE cancel_op IS NOT NULL"
      ),
      0
    );
    assert_eq!(
      ok::<SyncHead>(&publish_v2(&incident.app, &browser, &request, now).await),
      head_of(&request.checkpoint)
    );
  } else {
    assert_eq!(ok::<LogRepairReply>(&reply), LogRepairReply::Cancelled {});
    assert_eq!(
      row_count(&main, "SELECT count(*) FROM log_repair_publications"),
      0
    );
    assert_eq!(
      publish_v2(&incident.app, &browser, &request, now).await.0,
      StatusCode::FORBIDDEN
    );
  }
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_holds"),
    0
  );
}
