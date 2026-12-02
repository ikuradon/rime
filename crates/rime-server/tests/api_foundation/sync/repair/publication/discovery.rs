use super::*;

fn chain_paths(incident: &Incident) -> [String; 3] {
  let seq = incident.range.previous.seq;
  [
    AFTER.into(),
    format!("/v1/sync/checkpoints/{seq}/parts/0"),
    format!("/v1/sync/checkpoints/{seq}/wraps"),
  ]
}

async fn assert_chain_status(incident: &Incident, key: &DeviceKey, now: u64, status: StatusCode) {
  for path in chain_paths(incident) {
    assert_eq!(
      at(&incident.app, key, "GET", &path, vec![], now).await.0,
      status,
      "{path}"
    );
  }
}

pub(super) async fn assert_committed_repair_closed(incident: &Incident, round: LogRepairRound) {
  assert_chain_status(
    incident,
    &incident.alternate,
    NOW,
    StatusCode::SERVICE_UNAVAILABLE,
  )
  .await;
  let inquiry = begin(&incident.account, &incident.range, 2);
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  for request in [inquiry, cancel] {
    assert_eq!(
      control(&incident.app, &incident.alternate, &request, NOW)
        .await
        .0,
      StatusCode::SERVICE_UNAVAILABLE
    );
  }
}

async fn earlier_cancellation(incident: &Incident) -> LogRepairControl {
  let LogRepairReply::Begun { round, .. } = ok(
    &control(
      &incident.app,
      &incident.kit,
      &begin(&incident.account, &incident.range, 1),
      NOW,
    )
    .await,
  ) else {
    panic!("expected a repair round")
  };
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  assert_eq!(
    ok::<LogRepairReply>(&control(&incident.app, &incident.kit, &cancel, NOW).await),
    LogRepairReply::Cancelled {}
  );
  cancel
}

async fn assert_held_writes_closed(
  incident: &Incident,
  browser: &DeviceKey,
  round: &LogRepairRound,
  candidate: &PublishEpoch,
  now: u64,
) {
  let mut takeover = begin(&incident.account, &incident.range, 3);
  let LogRepairControl::Begin { replace, .. } = &mut takeover else {
    unreachable!()
  };
  *replace = Some(round.clone());
  for request in [takeover, incident.revoke(round.clone(), &[])] {
    assert_eq!(
      control(&incident.app, &incident.alternate, &request, now)
        .await
        .0,
      StatusCode::SERVICE_UNAVAILABLE
    );
  }
  let mut same_round = begin(&incident.account, &incident.range, 3);
  let LogRepairControl::Begin { repair_id, .. } = &mut same_round else {
    unreachable!()
  };
  *repair_id = round.repair_id.clone();
  assert_eq!(
    control(&incident.app, &incident.alternate, &same_round, now)
      .await
      .0,
    StatusCode::CONFLICT
  );
  let part = format!("{EPOCHS}/{}/parts", incident.epoch.header.epoch);
  let wraps_path = format!("{EPOCHS}/{}/wraps", incident.epoch.header.epoch);
  for (method, path, body) in [
    ("GET", SELF_KEYS, vec![]),
    ("POST", RECORDS, json(&incident.failed)),
    ("POST", part.as_str(), json(&incident.epoch.parts[0])),
    ("POST", wraps_path.as_str(), json(&wraps(&incident.epoch))),
    ("POST", EPOCHS, json(candidate)),
  ] {
    assert_eq!(
      at(&incident.app, &incident.alternate, method, path, body, now)
        .await
        .0,
      StatusCode::SERVICE_UNAVAILABLE,
      "{method} {path}"
    );
  }
  let roster: DeviceList = ok(
    &signed_at(
      &incident.app,
      &incident.alternate,
      "GET",
      DEVICES,
      vec![],
      now,
    )
    .await,
  );
  let recipient = DeviceKey::generate(&mut OsRng);
  let spec = reshare_spec(
    &recipient,
    &incident.alternate_pairs.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
  );
  assert_eq!(
    signed_at(
      &incident.app,
      &incident.alternate,
      "POST",
      START,
      start_body(spec),
      now
    )
    .await
    .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_closed_sync(&incident.app, browser, candidate, now).await;
}

#[tokio::test]
async fn another_kit_can_read_discover_and_cancel_a_held_round() {
  let incident = Incident::new().await;
  let old_cancel = earlier_cancellation(&incident).await;
  let (_, browser, candidate) = staged_round(&incident, 2).await;
  let local = local(&incident.files);
  let main = sql(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &candidate).await;
  let inquiry = begin(&incident.account, &incident.range, 3);
  assert_chain_status(
    &incident,
    &incident.alternate,
    NOW,
    StatusCode::SERVICE_UNAVAILABLE,
  )
  .await;
  assert_eq!(
    control(&incident.app, &incident.alternate, &inquiry, NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  hold_after_structural_failures(&incident, &local).await;
  // The round stays occupied throughout the hold, including after its ordinary deadline.
  let now = NOW + 1801;
  incident.files.clock.set(now);
  assert_chain_status(&incident, &incident.alternate, now, StatusCode::OK).await;
  let chain: SyncRecords = ok(
    &at(
      &incident.app,
      &incident.alternate,
      "GET",
      AFTER,
      vec![],
      now,
    )
    .await,
  );
  assert_eq!(chain.head, candidate.base);
  assert_eq!(
    ok::<LogRepairReply>(&control(&incident.app, &incident.kit, &old_cancel, now).await),
    LogRepairReply::Cancelled {}
  );

  let reply = control(&incident.app, &incident.alternate, &inquiry, now).await;
  let LogRepairReply::Begun { round, .. } = ok(&reply) else {
    panic!("expected held round evidence")
  };
  assert_eq!(round.generation, 2);
  assert_held_round_bound_to_publication(&incident, &local, &round, &old_cancel, now).await;
  assert_held_writes_closed(&incident, &browser, &round, &candidate, now).await;
  assert!(
    incident
      .store
      .release_repair(incident.account.to_bytes())
      .await
      .is_err()
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM log_repair_rounds WHERE ended = 0"
    ),
    1
  );
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM log_repair_publications"),
    0
  );
  assert_eq!(
    ok::<LogRepairReply>(
      &control(
        &incident.app,
        &incident.alternate,
        &LogRepairControl::Cancel { op_id: op(), round },
        now
      )
      .await
    ),
    LogRepairReply::Cancelled {}
  );
  assert_eq!(
    control(&incident.app, &incident.alternate, &inquiry, now).await,
    reply
  );
}

async fn assert_held_round_bound_to_publication(
  incident: &Incident,
  local: &Connection,
  round: &LogRepairRound,
  saved_cancel: &LogRepairControl,
  now: u64,
) {
  let mut inconsistent = round.clone();
  inconsistent.range.head.hash = Hex32::from_bytes(&[0; 32]);
  let set_round = |round| {
    local
      .execute(
        "UPDATE log_repair_rounds SET round = ?1 WHERE ended = 0",
        [json(round)],
      )
      .unwrap();
  };
  set_round(&inconsistent);
  assert_eq!(
    control(&incident.app, &incident.kit, saved_cancel, now)
      .await
      .0,
    StatusCode::CONFLICT
  );
  set_round(round);
}

#[tokio::test]
async fn held_discovery_and_reads_require_the_same_kit_evidence_as_cancel() {
  let incident = Incident::new().await;
  let (_, browser, request) = staged(&incident).await;
  let local = local(&incident.files);
  let main = sql(&incident.files);
  main.execute_batch(INTERRUPT_MAIN).unwrap();
  assert_closed_sync_after_publish(&incident, &browser, &request).await;
  hold_after_structural_failures(&incident, &local).await;
  let now = NOW + 3;
  let inquiry = begin(&incident.account, &incident.range, 2);
  assert_chain_status(
    &incident,
    &incident.honest,
    now,
    StatusCode::SERVICE_UNAVAILABLE,
  )
  .await;
  main
    .execute(
      "UPDATE devices SET kit_generation = 100 WHERE device_key = ?1",
      [key_id(&incident.honest).to_bytes()],
    )
    .unwrap();
  assert_chain_status(&incident, &incident.honest, now, StatusCode::FORBIDDEN).await;
  assert_eq!(
    control(&incident.app, &incident.honest, &inquiry, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  let alternate = key_id(&incident.alternate).to_bytes();
  local
    .execute(
      "UPDATE log_repair_rounds SET displaced_kit = ?1",
      [alternate],
    )
    .unwrap();
  assert_chain_status(&incident, &incident.alternate, now, StatusCode::FORBIDDEN).await;
  assert_eq!(
    control(&incident.app, &incident.alternate, &inquiry, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  local
    .execute("UPDATE log_repair_rounds SET displaced_kit = NULL", [])
    .unwrap();
  main
    .execute(
      "UPDATE devices SET state = 'revocation_pending', revocation_at = ?2 WHERE device_key = ?1",
      params![alternate, now],
    )
    .unwrap();
  assert_chain_status(&incident, &incident.alternate, now, StatusCode::FORBIDDEN).await;
  assert_eq!(
    control(&incident.app, &incident.alternate, &inquiry, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  main
    .execute(
      "UPDATE devices SET state = 'active', revocation_at = NULL WHERE device_key = ?1",
      [alternate],
    )
    .unwrap();
  main
    .execute(
      "UPDATE devices SET kit_generation = NULL WHERE device_key = ?1",
      [alternate],
    )
    .unwrap();
  assert_chain_status(
    &incident,
    &incident.alternate,
    now,
    StatusCode::SERVICE_UNAVAILABLE,
  )
  .await;
  assert_eq!(
    control(&incident.app, &incident.alternate, &inquiry, now)
      .await
      .0,
    StatusCode::FORBIDDEN
  );
  main
    .execute(
      "UPDATE devices SET kit_generation = 2 WHERE device_key = ?1",
      [alternate],
    )
    .unwrap();
  assert_held_evidence_rejections(&incident, &local, &inquiry, now).await;
}

async fn assert_held_evidence_rejections(
  incident: &Incident,
  local: &Connection,
  inquiry: &LogRepairControl,
  now: u64,
) {
  for (change, undo) in [
    (
      "UPDATE log_repair_holds SET state = 'releasing'",
      "UPDATE log_repair_holds SET state = 'held'",
    ),
    (
      "UPDATE log_repair_publish_intents SET restore_run = NULL",
      "UPDATE log_repair_publish_intents SET restore_run = X''",
    ),
    (
      "INSERT INTO isolation SELECT account_id, 5 FROM log_repair_publish_intents",
      "DELETE FROM isolation",
    ),
    (
      "INSERT INTO intent VALUES (zeroblob(32), 0);
       INSERT INTO intent_targets SELECT zeroblob(32), account_id, 6, NULL, NULL, 1, X'' FROM log_repair_publish_intents",
      "DELETE FROM intent WHERE op_uuid = zeroblob(32)",
    ),
  ] {
    local.execute_batch(change).unwrap();
    assert_chain_status(
      incident,
      &incident.alternate,
      now,
      StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
    assert_eq!(
      control(&incident.app, &incident.alternate, inquiry, now)
        .await
        .0,
      StatusCode::SERVICE_UNAVAILABLE
    );
    local.execute_batch(undo).unwrap();
  }
}
