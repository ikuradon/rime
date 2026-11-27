use rime_api::{TakeoverRequest, TakeoverTicket, TransferInfo, TransferList, TransferState};
use rime_core::{
  UnsignedEvent,
  persist::{PersistedSignNonce, SignNonceBinding, commit_for_job},
  server::{
    Activation, Challenge, EnrollmentInfo, EnrollmentRegistry, LookupError, RegistryStatus,
    TakeoverProof, accept_import,
  },
  sign::{aggregate, commit, sign_event, sign_event_id},
};

use super::{jobs::LeaseProbe, *};

const GRACE: u64 = 72 * 3600;
const DAY: u64 = 24 * 3600;

struct OpenRegistry;

impl EnrollmentRegistry for OpenRegistry {
  fn status(&self, _: &EnrollmentInfo) -> Result<RegistryStatus, LookupError> {
    Ok(RegistryStatus::default())
  }
}

struct Attempt {
  old: DeviceKey,
  old_a: EnrollmentTicket,
  new: DeviceKey,
  new_a: EnrollmentTicket,
  takeover: TakeoverRequest,
  signature: [u8; 64],
  storage: Message,
  nsec: Zeroizing<String>,
}

impl Attempt {
  async fn prepare(app: &Router, old_is_active: bool) -> Self {
    let old = DeviceKey::generate(&mut OsRng);
    let nsec = Zeroizing::new(
      nostr::prelude::Keys::generate()
        .secret_key()
        .to_bech32()
        .unwrap(),
    );
    create(app, &old).await;
    let (old_a, pair) = imported(app, &old, &nsec).await;
    activate(app, &old, &old_a, &pair).await;
    if old_is_active {
      let (ticket, pair) = dkg(app, &old, KeyPurpose::Signer).await;
      activate(app, &old, &ticket, &pair).await;
    }
    Self::prepare_import(app, old, old_a, nsec).await
  }

  async fn prepare_import(
    app: &Router,
    old: DeviceKey,
    old_a: EnrollmentTicket,
    nsec: Zeroizing<String>,
  ) -> Self {
    let new = DeviceKey::generate(&mut OsRng);
    create(app, &new).await;
    let new_a = start(app, &new, EnrollmentSpec::Import {}).await;
    let imported = import_nsec(
      nsec.clone(),
      new_a.account_id.to_bytes(),
      new_a.enrollment_id.to_bytes(),
      ORIGIN,
      NOW + 900,
      &mut OsRng,
    )
    .unwrap();
    let takeover = TakeoverRequest {
      op_id: op(),
      proof: wire(&imported.takeover),
      expires_at: NOW + 900,
    };
    let reply = message(
      app,
      &new,
      &new_a,
      &Message::ImportShares {
        for_server: wire(&imported.for_server),
      },
    )
    .await;
    assert!(matches!(ok::<Reply>(&reply), Reply::Accepted { .. }));
    let signature = cooperative_signature(imported);
    // The original HTTP pair uses the same device share and binding.
    let (challenge_id, challenge) = challenge(app, &new, &new_a, op()).await;
    let storage = check(challenge_id, &challenge, &signature.0, &signature.1);
    Self {
      old,
      old_a,
      new,
      new_a,
      takeover,
      signature: signature.2,
      storage,
      nsec,
    }
  }

  async fn ready(&self, app: &Router) {
    failure(
      &message(app, &self.new, &self.new_a, &self.storage).await,
      StatusCode::CONFLICT,
      ErrorCode::KeyInUse,
    );
  }

  fn endpoint(&self, suffix: &str) -> String {
    format!("{START}/{}{suffix}", self.new_a.enrollment_id.as_str())
  }

  async fn submit(&self, app: &Router, request: &TakeoverRequest) -> (StatusCode, Vec<u8>) {
    signed(
      app,
      &self.new,
      "POST",
      &self.endpoint("/takeover"),
      json(request),
    )
    .await
  }

  async fn complete(&self, app: &Router, now: u64) -> TransferInfo {
    ok(
      &signed_at(
        app,
        &self.new,
        "POST",
        &self.endpoint("/transfer/complete"),
        b"{}".to_vec(),
        now,
      )
      .await,
    )
  }

  async fn status(&self, app: &Router, now: u64) -> TransferInfo {
    ok(
      &signed_at(
        app,
        &self.new,
        "GET",
        &self.endpoint("/transfer"),
        vec![],
        now,
      )
      .await,
    )
  }
}

fn cooperative_signature(
  import: rime_core::device::NsecImport,
) -> (PairShare, EnrollmentBinding, [u8; 64]) {
  let account = import.context.account;
  let binding = import.context.binding();
  let mut record =
    accept_import(&account, &import.context.enrollment_id, import.for_server).unwrap();
  let Challenge::Check(challenge) = record.storage_challenge(&OpenRegistry, &mut OsRng).unwrap()
  else {
    panic!("expected storage challenge")
  };
  let check = store_and_respond(
    &import.device,
    &mut DeviceSlots::default(),
    &binding,
    &challenge,
    &mut OsRng,
  )
  .unwrap();
  let Activation::Prepared(prepared) = record.activate(&check, &OpenRegistry).unwrap() else {
    panic!("expected verified storage")
  };
  let server = record.mark_stored(*prepared).unwrap();
  let event = UnsignedEvent {
    pubkey: import.device.public_key(),
    created_at: NOW,
    kind: 1,
    tags: vec![],
    content: "test".into(),
  };
  let (device_nonce, device_commit) = commit(&import.device, &mut OsRng);
  let job = random();
  let (stored, server_commit) = commit_for_job(&server, account, job, 1, &mut OsRng).unwrap();
  let nonce = PersistedSignNonce::open(
    stored.as_bytes(),
    &SignNonceBinding {
      account,
      pair: server.pair_id(),
      purpose: CorePurpose::User,
      job_id: job,
      fence: 1,
    },
  )
  .unwrap();
  let ds = sign_event(
    &import.device,
    device_nonce,
    &event,
    &device_commit,
    &server_commit,
  )
  .unwrap();
  let ss = sign_event_id(&server, nonce, &event.id(), &device_commit, &server_commit).unwrap();
  let signature = aggregate(&server, &event, &device_commit, &server_commit, &ds, &ss)
    .unwrap()
    .sig;
  (import.device, binding, signature)
}

#[tokio::test]
async fn takeover_checks_proof_bounds_and_old_side_cancels_during_grace() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  failure(
    &attempt.submit(&app, &attempt.takeover).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  attempt.ready(&app).await;
  let mut request = attempt.takeover.clone();
  let mut framed = URL_SAFE_NO_PAD.decode(request.proof.as_str()).unwrap();
  framed[6..].copy_from_slice(&attempt.signature);
  TakeoverProof::from_bytes(&framed).expect("framed signature must reach the proof verifier");
  request.proof = B64::try_from(URL_SAFE_NO_PAD.encode(framed)).unwrap();
  failure(
    &attempt.submit(&app, &request).await,
    StatusCode::UNPROCESSABLE_ENTITY,
    ErrorCode::CheckFailed,
  );
  request = attempt.takeover.clone();
  request.expires_at += 1;
  failure(
    &attempt.submit(&app, &request).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  assert_eq!(ticket.transfer.effective_at, NOW + GRACE);
  assert_eq!(ticket.transfer.expires_at, NOW + GRACE + DAY);
  assert_eq!(
    ok::<TakeoverTicket>(&attempt.submit(&app, &attempt.takeover).await),
    ticket
  );
  let list: TransferList = ok(&signed(&app, &attempt.old, "GET", "/v1/transfers", vec![]).await);
  assert_eq!(list.outgoing, vec![ticket.transfer.clone()]);
  assert_eq!(attempt.complete(&app, NOW).await, ticket.transfer);
  let cancel = format!(
    "/v1/transfers/{}/cancel",
    ticket.transfer.transfer_id.as_str()
  );
  let cancelled: TransferInfo =
    ok(&signed(&app, &attempt.old, "POST", &cancel, b"{}".to_vec()).await);
  assert_eq!(cancelled.state, TransferState::Cancelled);
  assert_eq!(attempt.status(&app, NOW).await, cancelled);
  assert_eq!(attempt.complete(&app, NOW).await, cancelled);
  assert_eq!(phase(&files, &attempt.old_a), "active");
  assert_eq!(phase(&files, &attempt.new_a), "closed");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose LIKE 'transfer-%'"
    ),
    0
  );
}

#[tokio::test]
async fn active_kit_as_sole_old_device_gets_transfer_grace_and_can_cancel() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let browser = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let nsec = Zeroizing::new(
    nostr::prelude::Keys::generate()
      .secret_key()
      .to_bech32()
      .unwrap(),
  );
  create(&app, &browser).await;
  let (user, a) = imported(&app, &browser, &nsec).await;
  activate(&app, &browser, &user, &a).await;
  let (signer, b) = dkg(&app, &browser, KeyPurpose::Signer).await;
  activate(&app, &browser, &signer, &b).await;
  kits::add(
    &app,
    &browser,
    &kit,
    &(a, b),
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let _: RevokeDeviceResponse = ok(
    &signed(
      &app,
      &browser,
      "POST",
      &revoke_path(&browser),
      b"{}".to_vec(),
    )
    .await,
  );
  let roster: DeviceList = ok(&signed(&app, &kit, "GET", DEVICES, vec![]).await);
  assert_eq!(
    roster
      .devices
      .iter()
      .filter(|device| device.state == DeviceState::Active)
      .map(|device| (device.device_key.clone(), device.kind))
      .collect::<Vec<_>>(),
    [(key_id(&kit), DeviceKind::RecoveryKit)]
  );
  let attempt = Attempt::prepare_import(&app, browser, user, nsec).await;
  attempt.ready(&app).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  assert_eq!(ticket.transfer.effective_at, NOW + GRACE);
  assert_eq!(
    attempt.complete(&app, NOW).await.state,
    TransferState::Pending
  );
  let list: TransferList = ok(&signed(&app, &kit, "GET", "/v1/transfers", vec![]).await);
  assert_eq!(
    list.outgoing.as_slice(),
    std::slice::from_ref(&ticket.transfer)
  );
  let cancel = format!(
    "/v1/transfers/{}/cancel",
    ticket.transfer.transfer_id.as_str()
  );
  let cancelled: TransferInfo = ok(&signed(&app, &kit, "POST", &cancel, vec![]).await);
  assert_eq!(cancelled.state, TransferState::Cancelled);
  assert_eq!(attempt.status(&app, NOW).await, cancelled);
}

#[tokio::test]
async fn transfer_waits_for_saved_share_and_expires_without_revoking_old_pairs() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  attempt.ready(&app).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  // A ticket whose waiting records cannot be read must never remove authority.
  sql(&files)
    .execute(
      "DELETE FROM sealed_records WHERE purpose LIKE 'transfer-%'",
      [],
    )
    .unwrap();
  files.clock.set(ticket.transfer.effective_at);
  assert_eq!(
    attempt
      .complete(&app, ticket.transfer.effective_at)
      .await
      .state,
    TransferState::Pending
  );
  files.clock.set(ticket.transfer.expires_at);
  assert_eq!(
    attempt
      .complete(&app, ticket.transfer.expires_at)
      .await
      .state,
    TransferState::Expired
  );
  assert_eq!(phase(&files, &attempt.old_a), "active");
  assert_eq!(phase(&files, &attempt.new_a), "closed");
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM tombstones"),
    0
  );
}

#[tokio::test]
async fn old_transfer_cannot_move_an_a_released_and_acquired_by_another_account() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  attempt.ready(&app).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  let _: RevokeDeviceResponse = ok(
    &signed(
      &app,
      &attempt.old,
      "POST",
      &revoke_path(&attempt.old),
      b"{}".to_vec(),
    )
    .await,
  );
  let third = DeviceKey::generate(&mut OsRng);
  create(&app, &third).await;
  let (owner, pair) = imported(&app, &third, &attempt.nsec).await;
  activate(&app, &third, &owner, &pair).await;
  files.clock.set(ticket.transfer.effective_at);
  assert_eq!(
    attempt
      .complete(&app, ticket.transfer.effective_at)
      .await
      .state,
    TransferState::Expired
  );
  assert_eq!(phase(&files, &owner), "active");
  assert_eq!(phase(&files, &attempt.new_a), "closed");
}

#[tokio::test]
async fn restarted_timer_completes_at_effective_time_and_leaves_old_b() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  attempt.ready(&app).await;
  let (b, pair) = dkg(&app, &attempt.new, KeyPurpose::Signer).await;
  activate(&app, &attempt.new, &b, &pair).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  let user_lease = LeaseProbe::start(&files, &store, &app, &attempt.old, true).await;
  let signer_only_lease = LeaseProbe::start(&files, &store, &app, &attempt.old, false).await;
  drop(app);
  drop(store);
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let now = ticket.transfer.effective_at;
  files.clock.set(now);
  let timer_store = store.clone();
  let timer = tokio::spawn(async move {
    timer_store
      .maintain_enrollments(Arc::new(FrozenClock(now)))
      .await;
  });
  tokio::time::timeout(Duration::from_secs(5), async {
    while attempt.status(&app, now).await.state != TransferState::Completed {
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
  })
  .await
  .unwrap();
  user_lease.assert_requeued(&files, now);
  assert!(
    store
      .renew_job(signer_only_lease.access, 30, files.clock.clone())
      .await
      .is_ok()
  );
  timer.abort();
  let after: DeviceList = ok(&signed_at(&app, &attempt.old, "GET", DEVICES, vec![], now).await);
  assert_eq!(
    after.devices[0]
      .pairs
      .iter()
      .map(|p| (p.purpose, p.state))
      .collect::<Vec<_>>(),
    [
      (KeyPurpose::Signer, PairState::Active),
      (KeyPurpose::User, PairState::Revoked)
    ]
  );
  assert_eq!(phase(&files, &attempt.new_a), "active");
  assert_eq!(
    attempt.complete(&app, now).await.state,
    TransferState::Completed
  );
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM devices_changed"),
    3
  );
}

struct FrozenClock(u64);

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "restores one SQLite file after real cross-feature operations"
)]
async fn old_main_cannot_rewind_revocation_nonce_log_ownership_transfer_or_list() {
  use super::sync;
  use rime_api::{AppendSyncReply, SyncRecords};
  use rime_core::server::head_of;
  use rime_server::store::jobs::{ClaimPairs, JobAccess, JobError, SigningStart};

  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  attempt.ready(&app).await;
  let (b, pair) = dkg(&app, &attempt.new, KeyPurpose::Signer).await;
  activate(&app, &attempt.new, &b, &pair).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);

  let author = DeviceKey::generate(&mut OsRng);
  let revoked = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &author).await;
  kits::add(&app, &author, &revoked, &pairs, DeviceKind::Browser, None).await;
  let roster: DeviceList = ok(&signed(&app, &author, "GET", DEVICES, vec![]).await);
  let account = roster.account_id;
  let anchor = sync::genesis(&account, &author);
  let browsers = [author.public_key(), revoked.public_key()];
  let epoch = sync::checkpoint(
    &author,
    &anchor,
    sync::version(&files, &account, 2),
    &browsers,
    &[],
    &[],
  );
  let first = sync::stage_publish(&app, &author, &epoch, NOW).await;
  let probe = LeaseProbe::start(&files, &store, &app, &author, true).await;
  let intent = probe.response_intent();
  let local_path = files.data().join("local.db");
  let has_secret_nonce = || {
    Connection::open(&local_path)
      .unwrap()
      .query_row(
        "SELECT EXISTS (SELECT 1 FROM secret_nonces WHERE id = ?1)",
        [intent.round],
        |row| row.get::<_, bool>(0),
      )
      .unwrap()
  };
  assert!(has_secret_nonce());
  let backup = files.root.join("before-security-writes.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  assert!(matches!(
    store
      .begin_job_signature(probe.access.clone(), intent, files.clock.clone())
      .await,
    Ok(SigningStart::Ready(..))
  ));
  assert!(!has_secret_nonce());
  let tag = random();
  let record = sync::record(&author, &epoch.keys, &first, &[tag]);
  assert_eq!(
    ok::<AppendSyncReply>(&sync::append(&app, &author, &record, NOW).await),
    AppendSyncReply::Appended { seq: 2 }
  );

  let now = ticket.transfer.effective_at;
  files.clock.set(now);
  let revoke: RevokeDeviceResponse = ok(
    &signed_at(
      &app,
      &author,
      "POST",
      &revoke_path(&revoked),
      b"{}".to_vec(),
      now,
    )
    .await,
  );
  assert_eq!(revoke.state, DeviceState::Revoked);
  assert_eq!(
    attempt.complete(&app, now).await.state,
    TransferState::Completed
  );
  let list_version = sync::version(&files, &account, 1);
  let owner_version = sync::version(&files, &attempt.new_a.account_id, 4);
  let after = files.root.join("after-security-writes.db");
  store.backup(after.clone(), now).await.unwrap();
  let auth = sign(&author, "GET", DEVICES, &[], now).to_header();
  assert_eq!(
    send(&app, request("GET", DEVICES, Some(&auth), vec![], 1))
      .await
      .0,
    StatusCode::OK
  );
  drop((app, store));

  let db_file = files.data().join("main.db");
  fs::copy(backup, &db_file).unwrap();
  let backed_up_reference: bool = sql(&files)
    .query_row(
      "SELECT EXISTS (SELECT 1 FROM nonce_refs WHERE nonce_id = ?1 AND consumed = 0)",
      [intent.round],
      |row| row.get(0),
    )
    .unwrap();
  assert!(backed_up_reference);
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let fetch = "/v1/sync/records/after/0";
  failure(
    &signed_at(&app, &author, "GET", fetch, vec![], now).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(store.confirm_restore().await.unwrap());
  failure(
    &send(&app, request("GET", DEVICES, Some(&auth), vec![], 1)).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );
  failure(
    &signed_at(&app, &revoked, "GET", fetch, vec![], now).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let roster: DeviceList = ok(&signed_at(&app, &author, "GET", DEVICES, vec![], now).await);
  assert!(
    roster
      .devices
      .iter()
      .any(|d| d.device_key == key_id(&revoked) && d.state == DeviceState::Revoked)
  );
  assert!(sync::version(&files, &account, 1) > list_version);
  failure(
    &signed_at(&app, &author, "GET", fetch, vec![], now).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(matches!(
    ok::<AppendSyncReply>(&sync::append(&app, &author, &record, now).await),
    AppendSyncReply::RotationRequired { .. }
  ));
  assert!(store.recover_sync_log(account.to_bytes()).await.is_err());
  assert!(matches!(
    store
      .begin_job_signature(probe.access.clone(), intent, files.clock.clone())
      .await,
    Err(JobError::Unavailable)
  ));
  let local = Connection::open(&local_path).unwrap();
  let ratchet: (u64, Vec<u8>) = local
    .query_row(
      "SELECT version, value FROM counters WHERE subject = ?1 AND kind = 5",
      [account.to_bytes()],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .unwrap();
  let committed = head_of(&record.record.header);
  assert_eq!(ratchet, (committed.seq, committed.hash.to_bytes().to_vec()));
  assert!(!has_secret_nonce());
  assert_eq!(row_count(&local, "SELECT count(*) FROM secret_nonces"), 0);
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM nonce_refs"),
    0
  );
  assert_eq!(
    row_count(&sql(&files), "SELECT count(*) FROM job_signing_rounds"),
    0
  );
  let retained_owner: u64 = local
    .query_row(
      "SELECT version FROM counters WHERE subject = ?1 AND kind = 4",
      [attempt.new_a.account_id.to_bytes()],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(retained_owner, owner_version);
  drop(local);
  for (method, suffix, body) in [
    ("GET", "/transfer", vec![]),
    ("POST", "/transfer/complete", b"{}".to_vec()),
  ] {
    failure(
      &signed_at(
        &app,
        &attempt.new,
        method,
        &attempt.endpoint(suffix),
        body,
        now,
      )
      .await,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
  }
  failure(
    &signed_at(&app, &attempt.old, "GET", "/v1/transfers", vec![], now).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  let old_roster: DeviceList =
    ok(&signed_at(&app, &attempt.old, "GET", DEVICES, vec![], now).await);
  assert!(
    old_roster
      .devices
      .iter()
      .flat_map(|device| &device.pairs)
      .all(|pair| pair.purpose != KeyPurpose::User || pair.state == PairState::Revoked)
  );
  assert_eq!(phase(&files, &attempt.old_a), "closed");
  drop((app, store));

  // Matching head alone is insufficient when the tag index is missing.
  fs::copy(&after, &db_file).unwrap();
  sql(&files)
    .execute(
      "DELETE FROM sync_tags WHERE account_id = ?1",
      [account.to_bytes()],
    )
    .unwrap();
  let store = files.store();
  assert!(store.confirm_restore().await.unwrap());
  assert!(store.recover_sync_log(account.to_bytes()).await.is_err());
  drop(store);

  fs::copy(&after, db_file).unwrap();
  let store = files.store();
  assert!(store.confirm_restore().await.unwrap());
  assert!(store.recover_sync_log(account.to_bytes()).await.unwrap());
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let restored: SyncRecords = ok(&signed_at(&app, &author, "GET", fetch, vec![], now).await);
  assert_eq!(restored.head, committed);
  assert_eq!(restored.records.len(), 2);
  let anchor = epoch
    .anchor()
    .extend(&[record.record.header], Some(&browsers))
    .unwrap();
  let next = sync::checkpoint(
    &author,
    &anchor,
    sync::version(&files, &account, 2),
    &browsers[..1],
    &[],
    &[],
  );
  let head = sync::stage_publish(&app, &author, &next, now).await;
  assert_eq!(head.seq, committed.seq + 1);
  let duplicate = sync::record(&author, &next.keys, &head, &[tag]);
  assert_eq!(
    ok::<AppendSyncReply>(&sync::append(&app, &author, &duplicate, now).await),
    AppendSyncReply::TagTaken { seq: committed.seq }
  );
  let claim = store
    .claim_job(
      probe.access.job,
      account.to_bytes(),
      key_id(&author).to_bytes(),
      ClaimPairs {
        signer: pairs.1.share.pair_id().to_bytes(),
        user: Some(pairs.0.share.pair_id().to_bytes()),
        seconds: 30,
      },
      files.clock.clone(),
    )
    .await
    .unwrap();
  assert_eq!(claim.sync_head, head.seq);
  assert_ne!(claim.lease.lease_id, probe.access.lease.lease_id);
  let access = JobAccess {
    lease: rime_api::LeaseRef {
      lease_id: claim.lease.lease_id,
      fence: claim.lease.fence,
    },
    ..probe.access
  };
  assert!(matches!(
    store
      .begin_job_signature(access, intent, files.clock.clone())
      .await,
    Err(JobError::LeaseLost)
  ));
  let db = sql(&files);
  let owner: [u8; 32] = db
    .query_row(
      "SELECT account_id FROM account_keys WHERE purpose = 'user' AND public_key = ?1",
      [ticket.transfer.user_key.to_bytes()],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(owner, attempt.new_a.account_id.to_bytes());
  let transfer: String = db
    .query_row(
      "SELECT state FROM transfers WHERE id = ?1",
      [ticket.transfer.transfer_id.to_bytes()],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(transfer, "completed");
}

impl Clock for FrozenClock {
  fn now(&self) -> u64 {
    self.0
  }
}

#[tokio::test]
async fn old_owner_without_an_active_device_has_no_wait() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, false).await;
  attempt.ready(&app).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  assert_eq!(ticket.transfer.effective_at, NOW);
  assert_eq!(
    attempt.complete(&app, NOW).await.state,
    TransferState::Completed
  );
  assert_eq!(phase(&files, &attempt.old_a), "closed");
  assert_eq!(phase(&files, &attempt.new_a), "active");
}

#[tokio::test]
async fn audit_feed_projects_each_transfer_side_and_keeps_retries_at_the_same_position() {
  use super::audit::page;
  use rime_api::{SecurityChange, SecurityEventKind};

  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let attempt = Attempt::prepare(&app, true).await;
  attempt.ready(&app).await;
  let (b, pair) = dkg(&app, &attempt.new, KeyPurpose::Signer).await;
  activate(&app, &attempt.new, &b, &pair).await;
  let ticket: TakeoverTicket = ok(&attempt.submit(&app, &attempt.takeover).await);
  let before = page(&app, &attempt.old, "0", NOW).await;
  let now = ticket.transfer.effective_at;
  files.clock.set(now);
  assert_eq!(
    attempt.complete(&app, now).await.state,
    TransferState::Completed
  );
  let out = page(&app, &attempt.old, before.end_cursor.as_str(), now).await;
  let incoming = page(&app, &attempt.new, "0", now).await;
  assert!(matches!(&out.entries[..], [SecurityChange::Fact {
    event_kind: SecurityEventKind::TransferOut, actor: None, target, occurred_at, ..
  }] if *target == ticket.transfer.user_key && *occurred_at == now));
  assert!(matches!(&incoming.entries[..],
    [SecurityChange::Fact {
       event_kind: SecurityEventKind::TransferIn, actor: Some(actor), target, occurred_at, ..
     }, SecurityChange::Fact { event_kind: SecurityEventKind::DeviceAdded, .. }]
     if *actor == key_id(&attempt.new) && *target == ticket.transfer.user_key && *occurred_at == now
  ));
  assert_eq!(
    attempt.complete(&app, now).await.state,
    TransferState::Completed
  );
  assert_eq!(
    page(&app, &attempt.old, before.end_cursor.as_str(), now).await,
    out
  );
  assert_eq!(page(&app, &attempt.new, "0", now).await, incoming);
}
