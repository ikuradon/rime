use rime_core::sync::{MAX_BROWSERS, MAX_RECOVERERS};

use super::{jobs::LeaseProbe, *};

const GRACE: u64 = 72 * 3600;

fn kit_spec(
  key: &DeviceKey,
  pair: &DeviceDkg,
  purpose: KeyPurpose,
  ledger: &[[u8; 33]],
  kind: DeviceKind,
) -> EnrollmentSpec {
  EnrollmentSpec::Reshare {
    purpose,
    source_pair: Hex32::from_bytes(&pair.share.pair_id().to_bytes()),
    new_device_key: key_id(key),
    new_device_name: "new member".into(),
    new_device_kind: kind,
    known_shares_digest: Hex32::from_bytes(&known_shares_digest(ledger).unwrap()),
  }
}

async fn list(app: &Router, key: &DeviceKey, now: u64) -> DeviceList {
  ok(&signed_at(app, key, "GET", DEVICES, vec![], now).await)
}

fn member<'a>(list: &'a DeviceList, key: &DeviceKey) -> &'a rime_api::DeviceInfo {
  list
    .devices
    .iter()
    .find(|entry| entry.device_key == key_id(key))
    .unwrap()
}

fn ledger(list: &DeviceList, purpose: KeyPurpose) -> Vec<[u8; 33]> {
  list
    .devices
    .iter()
    .flat_map(|device| &device.pairs)
    .filter(|pair| pair.purpose == purpose)
    .map(|pair| pair.device_share.to_bytes())
    .collect()
}

pub(super) async fn add(
  app: &Router,
  source: &DeviceKey,
  new: &DeviceKey,
  pairs: &(DeviceDkg, DeviceDkg),
  kind: DeviceKind,
  generation: Option<u64>,
) -> (DeviceDkg, DeviceDkg) {
  let roster = list(app, source, NOW).await;
  let a = reshare(
    start(
      app,
      source,
      kit_spec(
        new,
        &pairs.0,
        KeyPurpose::User,
        &ledger(&roster, KeyPurpose::User),
        kind,
      ),
    )
    .await,
    source,
    new,
    &pairs.0,
  );
  let b = reshare(
    start(
      app,
      source,
      kit_spec(
        new,
        &pairs.1,
        KeyPurpose::Signer,
        &ledger(&roster, KeyPurpose::Signer),
        kind,
      ),
    )
    .await,
    source,
    new,
    &pairs.1,
  );
  let pending: PendingEnrollments =
    ok(&signed(app, new, "GET", "/v1/devices/self/enrollments", vec![]).await);
  assert_eq!(pending.enrollments.len(), 2);
  assert!(
    pending
      .enrollments
      .iter()
      .all(|e| e.kit_generation == generation)
  );
  let a_pair = contribute(app, source, new, &a).await;
  let b_pair = contribute(app, source, new, &b).await;
  activate(app, new, &a.ticket, &a_pair).await;
  activate(app, new, &b.ticket, &b_pair).await;
  (a_pair, b_pair)
}

#[tokio::test]
async fn kit_generations_preserve_existing_grace_and_allow_pending_and_cancelled_recovery() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let browser = DeviceKey::generate(&mut OsRng);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let k3 = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &browser).await;
  let first = add(
    &app,
    &browser,
    &k1,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let roster = list(&app, &browser, NOW).await;
  assert_eq!(roster.current_kit_generation, Some(1));
  assert_eq!(member(&roster, &k1).kind, DeviceKind::RecoveryKit);

  let oldest_lease = LeaseProbe::start(&files, &store, &app, &k1, true).await;
  let second = add(
    &app,
    &browser,
    &k2,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(2),
  )
  .await;
  oldest_lease.assert_requeued(&files, NOW);
  let roster = list(&app, &k1, NOW).await;
  assert_eq!(roster.current_kit_generation, Some(2));
  assert_eq!(member(&roster, &k1).state, DeviceState::RevocationPending);
  assert_eq!(member(&roster, &k1).revocation_at, Some(NOW + GRACE));
  failure(
    &signed(&app, &k1, "PUT", SELF_PUSH, json(&subscription())).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  failure(
    &signed(&app, &k1, "POST", &revoke_path(&k2), b"{}".to_vec()).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let forbidden = kit_spec(
    &k3,
    &first.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
    DeviceKind::RecoveryKit,
  );
  failure(
    &signed(&app, &k1, "POST", START, start_body(forbidden)).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );

  let recovered = DeviceKey::generate(&mut OsRng);
  add(&app, &k1, &recovered, &first, DeviceKind::Browser, None).await;
  files.clock.set(NOW + 5);
  let rotating_lease = LeaseProbe::start(&files, &store, &app, &k2, true).await;
  let third = add(&app, &k2, &k3, &second, DeviceKind::RecoveryKit, Some(3)).await;
  rotating_lease.assert_requeued(&files, NOW + 5);
  assert_replacement_can_recover(&app, &k3, &third).await;
  let roster = list(&app, &recovered, NOW).await;
  assert_eq!(roster.current_kit_generation, Some(3));
  assert_eq!(member(&roster, &k1).revocation_at, Some(NOW + GRACE));
  assert_eq!(member(&roster, &k2).state, DeviceState::Revoked);
  assert_eq!(member(&roster, &k2).revocation_at, Some(NOW + 5));
  assert!(
    member(&roster, &k2)
      .pairs
      .iter()
      .all(|p| p.state == PairState::Revoked)
  );
  assert_eq!(
    signed(
      &app,
      &k1,
      "POST",
      &format!("{}/cancel", revoke_path(&k1)),
      b"{}".to_vec()
    )
    .await
    .0,
    StatusCode::NO_CONTENT,
  );
  let roster = list(&app, &recovered, NOW).await;
  assert_eq!(roster.current_kit_generation, Some(3));
  assert_eq!(member(&roster, &k1).state, DeviceState::Active);
  assert_eq!(member(&roster, &k1).revocation_at, None);
  add(
    &app,
    &k1,
    &DeviceKey::generate(&mut OsRng),
    &first,
    DeviceKind::Browser,
    None,
  )
  .await;
}

async fn assert_replacement_can_recover(
  app: &Router,
  kit: &DeviceKey,
  pairs: &(DeviceDkg, DeviceDkg),
) {
  let roster = list(app, kit, NOW).await;
  let entry = member(&roster, kit);
  assert_eq!(entry.pairs.len(), 2);
  for (purpose, pair) in [(KeyPurpose::User, &pairs.0), (KeyPurpose::Signer, &pairs.1)] {
    assert!(entry.pairs.iter().any(|entry| entry.purpose == purpose
      && entry.state == PairState::Active
      && entry.pair_id.to_bytes() == pair.share.pair_id().to_bytes()));
  }
  add(
    app,
    kit,
    &DeviceKey::generate(&mut OsRng),
    pairs,
    DeviceKind::Browser,
    None,
  )
  .await;
}

#[tokio::test]
async fn grace_boundary_revokes_and_prevents_a_pending_recovery_at_t2() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let browser = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &browser).await;
  let kit_pairs = add(
    &app,
    &browser,
    &kit,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let lease = LeaseProbe::start(&files, &store, &app, &kit, true).await;
  let path = revoke_path(&kit);
  let response: RevokeDeviceResponse =
    ok(&signed(&app, &browser, "POST", &path, b"{}".to_vec()).await);
  assert_eq!(response.state, DeviceState::RevocationPending);
  assert_eq!(response.effective_at, NOW + GRACE);
  assert_eq!(response.revoked_pairs.len(), 0);
  lease.assert_requeued(&files, NOW);
  let before = response.effective_at - 1;
  files.clock.set(before);
  let roster = list(&app, &kit, before).await;
  assert_eq!(member(&roster, &kit).state, DeviceState::RevocationPending);
  failure(
    &audit::read(&app, &kit, "0", before).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let new = DeviceKey::generate(&mut OsRng);
  let spec = kit_spec(
    &new,
    &kit_pairs.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
    DeviceKind::Browser,
  );
  // Test helpers use NOW; their requests use a scoped signing time for the recovery's setup.
  let ticket = ok(&signed_at(&app, &kit, "POST", START, start_body(spec), before).await);
  let row = reshare(ticket, &kit, &new, &kit_pairs.0);
  let pair = contribute_at(&app, &kit, &new, &row, before).await;
  let storage = answer_at(&app, &new, &row.ticket, &pair, before).await;
  files.clock.set(response.effective_at);
  failure(
    &signed_at(
      &app,
      &new,
      "POST",
      &message_path(&row.ticket),
      json(&storage),
      response.effective_at,
    )
    .await,
    StatusCode::GONE,
    ErrorCode::EnrollmentClosed,
  );
  failure(
    &signed_at(
      &app,
      &kit,
      "POST",
      &format!("{path}/cancel"),
      b"{}".to_vec(),
      response.effective_at,
    )
    .await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let notice: RevocationNotice = ok(
    &signed_at(
      &app,
      &kit,
      "GET",
      "/v1/devices/self/revocation",
      vec![],
      response.effective_at,
    )
    .await,
  );
  assert_eq!(notice.revoked_at, response.effective_at);
  assert_eq!(notice.revoked_pairs.len(), 2);
  assert_eq!(phase(&files, &row.ticket), "closed");
  assert_eq!(
    list(&app, &browser, response.effective_at)
      .await
      .current_kit_generation,
    None
  );
}

#[tokio::test]
async fn timer_revokes_at_grace_deadline_after_restart_and_self_revoke_is_immediate() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let browser = DeviceKey::generate(&mut OsRng);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &browser).await;
  add(
    &app,
    &browser,
    &k1,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let immediate = LeaseProbe::start(&files, &store, &app, &k1, true).await;
  let revoked: RevokeDeviceResponse =
    ok(&signed(&app, &k1, "POST", &revoke_path(&k1), b"{}".to_vec()).await);
  assert_eq!(revoked.state, DeviceState::Revoked);
  assert_eq!(revoked.effective_at, NOW);
  immediate.assert_requeued(&files, NOW);

  add(
    &app,
    &browser,
    &k2,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(2),
  )
  .await;
  let deadline = LeaseProbe::start(&files, &store, &app, &k2, true).await;
  // Seed a pending kit with a live lease, as could exist before lease
  // closure at the start of grace.
  sql(&files)
    .execute(
      "UPDATE devices SET state = 'revocation_pending', revocation_at = ?1 WHERE device_key = ?2",
      rusqlite::params![NOW + GRACE, key_id(&k2).to_bytes()],
    )
    .unwrap();
  drop(app);
  drop(store);
  files.clock.set(NOW + GRACE);
  let store = files.store();
  let clock = files.clock.clone();
  let timer_store = store.clone();
  let timer = tokio::spawn(async move { timer_store.maintain_enrollments(clock).await });
  tokio::time::timeout(Duration::from_secs(5), async {
    while row_count(
      &sql(&files),
      "SELECT count(*) FROM devices WHERE state = 'revoked'",
    ) != 2
    {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
  })
  .await
  .unwrap();
  assert!(
    store
      .pair_revoked(deadline.access.account, deadline.access.device, [0; 32])
      .await
      .unwrap()
  );
  // The start already gave up the lease, and the job is due at once.
  deadline.assert_requeued(&files, 0);
  timer.abort();
}

async fn check_slots(
  kind: DeviceKind,
  limit: usize,
  blocked_status: StatusCode,
  blocked_code: ErrorCode,
) {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &owner).await;
  let roster = list(&app, &owner, NOW).await;
  let existing = usize::from(kind == DeviceKind::Browser);
  seed_members(&files, &roster.account_id, kind, limit - existing - 1);
  let first = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let start_with = |key| {
    start_body(kit_spec(
      key,
      &pairs.0,
      KeyPurpose::User,
      &known(&pairs.0),
      kind,
    ))
  };
  let (left, right) = tokio::join!(
    signed(&app, &owner, "POST", START, start_with(&first)),
    signed(&app, &owner, "POST", START, start_with(&second)),
  );
  let (holder, waiting, result) = if left.0 == StatusCode::OK {
    (&first, &second, &left)
  } else {
    (&second, &first, &right)
  };
  failure(
    if left.0 == StatusCode::OK {
      &right
    } else {
      &left
    },
    blocked_status,
    blocked_code,
  );
  let a = reshare(ok(result), &owner, holder, &pairs.0);
  let b = reshare(
    start(
      &app,
      &owner,
      kit_spec(holder, &pairs.1, KeyPurpose::Signer, &known(&pairs.1), kind),
    )
    .await,
    &owner,
    holder,
    &pairs.1,
  );
  let a_pair = contribute(&app, &owner, holder, &a).await;
  let b_pair = contribute(&app, &owner, holder, &b).await;
  activate(&app, holder, &a.ticket, &a_pair).await;
  activate(&app, holder, &b.ticket, &b_pair).await;
  failure(
    &signed(&app, &owner, "POST", START, start_with(waiting)).await,
    blocked_status,
    blocked_code,
  );
}

fn seed_members(files: &Files, account: &Hex32, kind: DeviceKind, count: usize) {
  let mut db = sql(files);
  let tx = db.transaction().unwrap();
  for index in 0..count {
    let key = DeviceKey::generate(&mut OsRng).public_key().to_bytes();
    let generation = (kind == DeviceKind::RecoveryKit).then_some(index + 2);
    tx.execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state, kit_generation)
       VALUES (?1, ?2, 'pre-existing', ?3, 0, 'active', ?4)",
      rusqlite::params![key, account.to_bytes(), NOW, generation],
    ).unwrap();
  }
  tx.commit().unwrap();
}

#[tokio::test]
async fn concurrent_admit_counts_one_slot_per_browser_or_kit() {
  check_slots(
    DeviceKind::Browser,
    MAX_BROWSERS,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  )
  .await;
  check_slots(
    DeviceKind::RecoveryKit,
    MAX_RECOVERERS,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  )
  .await;
}

#[tokio::test]
async fn t2_rechecks_admission_if_existing_devices_exhaust_its_reservation() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let child = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &owner).await;
  let roster = list(&app, &owner, NOW).await;
  let enrollment = reshare(
    start(
      &app,
      &owner,
      reshare_spec(&child, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &owner,
    &child,
    &a,
  );
  let pair = contribute(&app, &owner, &child, &enrollment).await;
  let proof = answer(&app, &child, &enrollment.ticket, &pair).await;
  // Model pre-existing authority above the limit, independently of the gated start path.
  seed_members(
    &files,
    &roster.account_id,
    DeviceKind::Browser,
    MAX_BROWSERS - 1,
  );
  failure(
    &message(&app, &child, &enrollment.ticket, &proof).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(phase(&files, &enrollment.ticket), "closed");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    2
  );
}

#[tokio::test]
async fn kit_recovery_can_resume_after_a_and_checks_source_account_and_purpose() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let stranger = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let child = DeviceKey::generate(&mut OsRng);
  let original = activate_account(&app, &owner).await;
  let (foreign_a, _) = activate_account(&app, &stranger).await;
  let (kit_a, kit_b) = add(
    &app,
    &owner,
    &kit,
    &original,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let roster = list(&app, &kit, NOW).await;
  let known_a = ledger(&roster, KeyPurpose::User);
  let known_b = ledger(&roster, KeyPurpose::Signer);
  for spec in [
    reshare_spec(&child, &foreign_a, KeyPurpose::User, &known_a),
    reshare_spec(&child, &kit_a, KeyPurpose::Signer, &known_b),
  ] {
    failure(
      &signed(&app, &kit, "POST", START, start_body(spec)).await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
  }
  let a = reshare(
    start(
      &app,
      &kit,
      reshare_spec(&child, &kit_a, KeyPurpose::User, &known_a),
    )
    .await,
    &kit,
    &child,
    &kit_a,
  );
  let pair = contribute(&app, &kit, &child, &a).await;
  activate(&app, &child, &a.ticket, &pair).await;
  failure(
    &signed(&app, &child, "GET", DEVICES, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  drop(app);
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let b = reshare(
    start(
      &app,
      &kit,
      reshare_spec(&child, &kit_b, KeyPurpose::Signer, &known_b),
    )
    .await,
    &kit,
    &child,
    &kit_b,
  );
  let pair = contribute(&app, &kit, &child, &b).await;
  activate(&app, &child, &b.ticket, &pair).await;
  let _: RevokeDeviceResponse =
    ok(&signed(&app, &kit, "POST", &revoke_path(&kit), b"{}".to_vec()).await);
  let after = list(&app, &child, NOW).await;
  assert_eq!(member(&after, &child).state, DeviceState::Active);
  assert_eq!(member(&after, &kit).state, DeviceState::Revoked);
  let later = DeviceKey::generate(&mut OsRng);
  failure(
    &signed(
      &app,
      &kit,
      "POST",
      START,
      start_body(reshare_spec(
        &later,
        &kit_a,
        KeyPurpose::User,
        &ledger(&after, KeyPurpose::User),
      )),
    )
    .await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
}

#[tokio::test]
async fn kit_cannot_become_current_with_a_counterpart_revoked_in_local_db() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let (a, b) = activate_account(&app, &owner).await;
  let user = reshare(
    start(
      &app,
      &owner,
      kit_spec(
        &kit,
        &a,
        KeyPurpose::User,
        &known(&a),
        DeviceKind::RecoveryKit,
      ),
    )
    .await,
    &owner,
    &kit,
    &a,
  );
  let signer = reshare(
    start(
      &app,
      &owner,
      kit_spec(
        &kit,
        &b,
        KeyPurpose::Signer,
        &known(&b),
        DeviceKind::RecoveryKit,
      ),
    )
    .await,
    &owner,
    &kit,
    &b,
  );
  let kit_a = contribute(&app, &owner, &kit, &user).await;
  let kit_b = contribute(&app, &owner, &kit, &signer).await;
  activate(&app, &kit, &user.ticket, &kit_a).await;
  let roster = list(&app, &owner, NOW).await;
  assert_eq!(member(&roster, &kit).state, DeviceState::Enrolling);
  failure(
    &audit::read(&app, &kit, "0", NOW).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let main = sql(&files);
  main
    .execute_batch(
      "CREATE TRIGGER defer_main_revocation BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
    )
    .unwrap();
  let mark = Tombstone {
    account: user.ticket.account_id.to_bytes(),
    device: key_id(&kit).to_bytes(),
    pair: Some(kit_a.share.pair_id().to_bytes()),
    at: NOW,
  };
  assert!(store.revoke(mark).await.is_err());
  assert_eq!(phase(&files, &user.ticket), "active");
  activate(&app, &kit, &signer.ticket, &kit_b).await;
  let roster = list(&app, &owner, NOW).await;
  assert_eq!(roster.current_kit_generation, None);
  assert_eq!(member(&roster, &kit).state, DeviceState::Enrolling);
}

/// Both purposes up to the kit page's last step: the new device holds its shares, and nothing is active yet.
async fn offer(
  app: &Router,
  source: &DeviceKey,
  new: &DeviceKey,
  pairs: &(DeviceDkg, DeviceDkg),
  kind: DeviceKind,
) -> [(EnrollmentTicket, DeviceDkg); 2] {
  let roster = list(app, source, NOW).await;
  let mut offered = Vec::new();
  for (purpose, pair) in [(KeyPurpose::User, &pairs.0), (KeyPurpose::Signer, &pairs.1)] {
    let spec = kit_spec(new, pair, purpose, &ledger(&roster, purpose), kind);
    let row = reshare(start(app, source, spec).await, source, new, pair);
    let share = contribute(app, source, new, &row).await;
    offered.push((row.ticket, share));
  }
  offered.try_into().ok().unwrap()
}

async fn cancel(app: &Router, key: &DeviceKey, ticket: &EnrollmentTicket) -> (StatusCode, Vec<u8>) {
  message(app, key, ticket, &Message::Cancel {}).await
}

#[tokio::test]
async fn giving_up_a_kit_ends_only_that_attempt() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let [kept, lost, other, tab] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  let pairs = activate_account(&app, &owner).await;
  let kit = DeviceKind::RecoveryKit;
  add(&app, &owner, &kept, &pairs, kit, Some(1)).await;
  let given_up = offer(&app, &owner, &lost, &pairs, kit).await;
  let running = offer(&app, &owner, &other, &pairs, kit).await;
  let joining = offer(&app, &owner, &tab, &pairs, DeviceKind::Browser).await;

  // The lost kit page already prepared its last step.
  let late = answer(&app, &lost, &given_up[0].0, &given_up[0].1).await;
  for (ticket, _) in &given_up {
    assert_eq!(
      ok::<Reply>(&cancel(&app, &owner, ticket).await),
      Reply::Cancelled {}
    );
    failure(
      &cancel(&app, &owner, ticket).await,
      StatusCode::GONE,
      ErrorCode::EnrollmentClosed,
    );
  }
  failure(
    &message(&app, &lost, &given_up[0].0, &late).await,
    StatusCode::GONE,
    ErrorCode::EnrollmentClosed,
  );
  let roster = list(&app, &owner, NOW).await;
  assert!(
    roster
      .devices
      .iter()
      .all(|entry| entry.device_key != key_id(&lost))
  );
  assert_eq!(member(&roster, &kept).state, DeviceState::Active);
  assert_eq!(member(&roster, &other).state, DeviceState::Enrolling);
  assert_eq!(member(&roster, &tab).state, DeviceState::Enrolling);

  // The other kit still finishes, and an active enrollment is not cancelled.
  for (ticket, share) in &running {
    activate(&app, &other, ticket, share).await;
    failure(
      &cancel(&app, &owner, ticket).await,
      StatusCode::CONFLICT,
      ErrorCode::Conflict,
    );
  }
  let roster = list(&app, &owner, NOW).await;
  assert_eq!(member(&roster, &other).state, DeviceState::Active);
  assert_eq!(member(&roster, &tab).state, DeviceState::Enrolling);
  // Additions started from one share list cannot both become active, so the browser shows that it was still open.
  for (ticket, _) in &joining {
    assert_eq!(
      ok::<Reply>(&cancel(&app, &owner, ticket).await),
      Reply::Cancelled {}
    );
  }
}

#[tokio::test]
async fn an_unfinished_kit_leaves_the_list_and_a_half_active_one_never_replaces_a_kit() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let [kept, half, unused] = std::array::from_fn(|_| DeviceKey::generate(&mut OsRng));
  let pairs = activate_account(&app, &owner).await;
  let kit = DeviceKind::RecoveryKit;
  add(&app, &owner, &kept, &pairs, kit, Some(1)).await;
  let [user, signer] = offer(&app, &owner, &half, &pairs, kit).await;
  offer(&app, &owner, &unused, &pairs, kit).await;

  // One half became active just before the user gave up.
  activate(&app, &half, &user.0, &user.1).await;
  let late = answer(&app, &half, &signer.0, &signer.1).await;
  assert_eq!(
    ok::<Reply>(&cancel(&app, &owner, &signer.0).await),
    Reply::Cancelled {}
  );
  failure(
    &message(&app, &half, &signer.0, &late).await,
    StatusCode::GONE,
    ErrorCode::EnrollmentClosed,
  );
  let roster = list(&app, &owner, NOW).await;
  assert_eq!(member(&roster, &half).state, DeviceState::Enrolling);
  assert_eq!(member(&roster, &unused).state, DeviceState::Enrolling);

  let expired = NOW + 15 * 60;
  files.clock.set(expired);
  let roster = list(&app, &owner, expired).await;
  assert_eq!(member(&roster, &kept).state, DeviceState::Active);
  // Its pair stays in the share ledger, so the row stays too, without a live pair.
  assert!(
    member(&roster, &half)
      .pairs
      .iter()
      .all(|pair| pair.state == PairState::Revoked)
  );
  assert!(
    roster
      .devices
      .iter()
      .all(|entry| entry.device_key != key_id(&unused))
  );
}
