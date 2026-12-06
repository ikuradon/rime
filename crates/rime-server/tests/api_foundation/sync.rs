use rime_api::{
  AppendSyncRecord, AppendSyncReply, EpochPart, EpochStaged, EpochWraps, Hex64, PublishEpoch,
  PushMessage, SyncEntry, SyncHead, SyncKeyWraps, SyncRecords,
};
use rime_core::{
  device::{
    CheckpointDraft, EpochKeys, RecordDraft, SealedCheckpoint, TrustAnchor, seal_checkpoint,
    seal_record,
  },
  server::head_of,
  sync::{seal_marked_checkpoint, seal_marked_record},
};
use rime_server::store::CounterKind;
use rusqlite::params;

use super::*;

#[path = "sync/repair.rs"]
mod repair;

const RECORDS: &str = "/v1/sync/records";
const EPOCHS: &str = "/v1/sync/epochs";
const AFTER: &str = "/v1/sync/records/after/0";
const SELF_KEYS: &str = "/v1/sync/keys/self";

struct RestoreLog {
  files: Files,
  author: DeviceKey,
  account: Hex32,
  head: SyncHead,
  backup: PathBuf,
}

impl RestoreLog {
  async fn new() -> Self {
    let files = Files::new();
    let store = files.store();
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    let author = DeviceKey::generate(&mut OsRng);
    activate_account(&app, &author).await;
    let roster: DeviceList = ok(&signed(&app, &author, "GET", DEVICES, vec![]).await);
    let account = roster.account_id;
    let anchor = genesis(&account, &author);
    let epoch = checkpoint(
      &author,
      &anchor,
      version(&files, &account, 2),
      &[author.public_key()],
      &[],
      &[],
    );
    let base = stage_publish(&app, &author, &epoch, NOW).await;
    let write = record(&author, &epoch.keys, &base, &[random()]);
    let head = head_of(&write.record.header);
    assert_eq!(
      ok::<AppendSyncReply>(&append(&app, &author, &write, NOW).await),
      AppendSyncReply::Appended { seq: head.seq },
    );
    let backup = files.root.join("matching-head.db");
    store.backup(backup.clone(), NOW).await.unwrap();
    drop((app, store));
    Self {
      files,
      author,
      account,
      head,
      backup,
    }
  }

  fn restore(&self) {
    fs::copy(&self.backup, self.files.data().join("main.db")).unwrap();
    for db in [sql(&self.files), self.local()] {
      let stored: (u64, [u8; 32]) = db
        .query_row(
          "SELECT version, value FROM counters WHERE subject = ?1 AND kind = ?2",
          params![self.account.to_bytes(), CounterKind::LogHead as i64],
          |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
      assert_eq!(stored, (self.head.seq, self.head.hash.to_bytes()));
    }
  }

  fn local(&self) -> Connection {
    Connection::open(self.files.data().join("local.db")).unwrap()
  }

  fn isolated(&self) -> bool {
    self
      .local()
      .query_row(
        "SELECT EXISTS (SELECT 1 FROM isolation WHERE account_id = ?1 AND kind = ?2)",
        params![self.account.to_bytes(), CounterKind::LogHead as i64],
        |r| r.get(0),
      )
      .unwrap()
  }
}

#[tokio::test]
async fn first_restore_isolates_matching_head_with_missing_history_or_tag_index() {
  for delete in [
    "DELETE FROM sync_parts",
    "DELETE FROM sync_tags",
    "DELETE FROM sync_push_outbox WHERE seq = 2;
     DELETE FROM sync_tags WHERE seq = 2;
     DELETE FROM sync_entries WHERE seq = 2;",
  ] {
    let log = RestoreLog::new().await;
    log.restore();
    sql(&log.files).execute_batch(delete).unwrap();
    assert!(!log.isolated());
    let store = log.files.store();
    assert!(store.confirm_restore().await.unwrap());
    assert!(log.isolated(), "history must be verified after {delete}");
    assert!(
      store
        .recover_sync_log(log.account.to_bytes())
        .await
        .is_err()
    );
    drop(store);

    let store = log.files.store();
    assert!(!store.confirm_restore().await.unwrap());
    let app = log.files.app(store, ORIGIN, Registration::Open);
    failure(
      &signed(&app, &log.author, "GET", AFTER, vec![]).await,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
    assert_eq!(
      signed(&app, &log.author, "GET", DEVICES, vec![]).await.0,
      StatusCode::OK
    );
  }
}

#[tokio::test]
async fn first_restore_keeps_complete_matching_head_readable() {
  let log = RestoreLog::new().await;
  log.restore();
  assert!(!log.isolated());
  let store = log.files.store();
  assert!(store.confirm_restore().await.unwrap());
  assert!(!log.isolated());
  let app = log.files.app(store, ORIGIN, Registration::Open);
  let entries: SyncRecords = ok(&signed(&app, &log.author, "GET", AFTER, vec![]).await);
  assert_eq!(entries.head, log.head);
  assert_eq!(entries.records.len(), 2);
}

#[tokio::test]
async fn recover_sync_log_keeps_isolation_when_commit_is_unresolved() {
  let log = RestoreLog::new().await;
  log.restore();
  let mut local = log.local();
  let tx = local.transaction().unwrap();
  let sequence: i64 = tx
    .query_row("SELECT commit_seq FROM ratchet", [], |r| r.get(0))
    .unwrap();
  let operation: [u8; 32] = random();
  let account = log.account.to_bytes();
  let kind = CounterKind::LogHead as i64;
  // The surviving intent has no matching applied operation in the backup.
  tx.execute(
    "INSERT INTO intent VALUES (?1, ?2)",
    params![operation, sequence],
  )
  .unwrap();
  tx.execute(
    "INSERT INTO intent_targets VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    params![
      operation,
      account,
      kind,
      log.head.seq,
      log.head.hash.to_bytes(),
      log.head.seq + 1,
      random::<32>()
    ],
  )
  .unwrap();
  tx.execute(
    "INSERT INTO isolation VALUES (?1, ?2)",
    params![account, kind],
  )
  .unwrap();
  tx.commit().unwrap();
  drop(local);

  let store = log.files.store();
  assert!(store.confirm_restore().await.unwrap());
  let error = store.recover_sync_log(account).await.unwrap_err();
  assert_eq!(
    error.to_string(),
    "an unverified write still affects this log"
  );
  assert!(log.isolated());
}

#[tokio::test]
async fn failed_append_rolls_back_and_concurrent_appends_share_one_head() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let author = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &author).await;
  let roster: DeviceList = ok(&signed(&app, &author, "GET", DEVICES, vec![]).await);
  let account = roster.account_id;
  let anchor = genesis(&account, &author);
  let epoch = checkpoint(
    &author,
    &anchor,
    version(&files, &account, 2),
    &[author.public_key()],
    &[],
    &[],
  );
  let head = stage_publish(&app, &author, &epoch, NOW).await;
  let first = record(&author, &epoch.keys, &head, &[random()]);
  let second = record(&author, &epoch.keys, &head, &[random()]);
  let db = sql(&files);
  db.execute_batch(
    "CREATE TRIGGER fail_sync_push BEFORE INSERT ON sync_push_outbox
     BEGIN SELECT RAISE(ABORT, 'test log rollback'); END;",
  )
  .unwrap();
  failure(
    &append(&app, &author, &first, NOW).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(version(&files, &account, 5), head.seq);
  assert_eq!(row_count(&db, "SELECT count(*) FROM sync_entries"), 1);
  assert_eq!(row_count(&db, "SELECT count(*) FROM sync_tags"), 0);
  db.execute_batch("DROP TRIGGER fail_sync_push").unwrap();

  let (first, second) = tokio::join!(
    append(&app, &author, &first, NOW),
    append(&app, &author, &second, NOW)
  );
  let replies: [AppendSyncReply; 2] = [ok(&first), ok(&second)];
  assert!(replies.contains(&AppendSyncReply::Appended { seq: 2 }));
  assert!(replies.contains(&AppendSyncReply::Behind { head: 2 }));
  assert_eq!(row_count(&db, "SELECT count(*) FROM sync_entries"), 2);
  assert_eq!(row_count(&db, "SELECT count(*) FROM sync_tags"), 1);
  assert_eq!(row_count(&db, "SELECT count(*) FROM sync_push_outbox"), 2);
}

pub(super) fn version(files: &Files, account: &Hex32, kind: i64) -> u64 {
  sql(files)
    .query_row(
      "SELECT version FROM counters WHERE subject = ?1 AND kind = ?2",
      params![account.to_bytes(), kind],
      |r| r.get(0),
    )
    .unwrap()
}

pub(super) fn genesis(account: &Hex32, author: &DeviceKey) -> TrustAnchor {
  TrustAnchor::first(account.to_bytes(), author.public_key())
}

pub(super) fn checkpoint(
  author: &DeviceKey,
  anchor: &TrustAnchor,
  version: u64,
  browsers: &[PublicKey],
  kits: &[PublicKey],
  carried_tags: &[[u8; 32]],
) -> SealedCheckpoint {
  checkpoint_for(false, author, anchor, version, browsers, kits, carried_tags)
}

pub(super) fn marked_checkpoint(
  author: &DeviceKey,
  anchor: &TrustAnchor,
  version: u64,
  browsers: &[PublicKey],
  kits: &[PublicKey],
  carried_tags: &[[u8; 32]],
) -> SealedCheckpoint {
  checkpoint_for(true, author, anchor, version, browsers, kits, carried_tags)
}

fn checkpoint_for(
  marked: bool,
  author: &DeviceKey,
  anchor: &TrustAnchor,
  version: u64,
  browsers: &[PublicKey],
  kits: &[PublicKey],
  carried_tags: &[[u8; 32]],
) -> SealedCheckpoint {
  let members: Vec<_> = browsers.iter().chain(kits).copied().collect();
  let state = vec![21; 40_000];
  let seal = if marked {
    seal_marked_checkpoint
  } else {
    seal_checkpoint
  };
  seal(
    author,
    EpochKeys::generate(anchor.account(), anchor.epoch() + 1, &mut OsRng),
    &CheckpointDraft {
      member_version: version,
      members: &members,
      publishers: browsers,
      recoverers: kits,
      grant: None,
      base: anchor.head(),
      candidate: random(),
      created_at: NOW,
      provisional: &[],
      state: &state,
      carried_tags,
    },
    &mut OsRng,
  )
  .unwrap()
}

fn wraps(candidate: &SealedCheckpoint) -> EpochWraps {
  let part = &candidate.parts[0];
  EpochWraps {
    epoch: part.epoch,
    member_version: part.member_version,
    base: part.base.clone(),
    candidate: part.candidate.clone(),
    wraps: candidate.wraps.clone(),
  }
}

async fn part(
  app: &Router,
  author: &DeviceKey,
  part: &EpochPart,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  signed_at(
    app,
    author,
    "POST",
    &format!("{EPOCHS}/{}/parts", part.epoch),
    json(part),
    now,
  )
  .await
}

pub(super) async fn stage(
  app: &Router,
  author: &DeviceKey,
  candidate: &SealedCheckpoint,
  now: u64,
) {
  for piece in &candidate.parts {
    let _: EpochStaged = ok(&part(app, author, piece, now).await);
  }
  stage_wraps(app, author, &wraps(candidate), now).await;
}

async fn stage_wraps(app: &Router, author: &DeviceKey, wraps: &EpochWraps, now: u64) {
  let result: EpochStaged = ok(&send_wraps(app, author, wraps, now).await);
  assert_eq!(result.parts_missing, [] as [u32; 0]);
  assert_eq!(result.wraps_received as usize, wraps.wraps.len());
}

async fn send_wraps(
  app: &Router,
  author: &DeviceKey,
  wraps: &EpochWraps,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  signed_at(
    app,
    author,
    "POST",
    &format!("{EPOCHS}/{}/wraps", wraps.epoch),
    json(wraps),
    now,
  )
  .await
}

async fn stage_missing_part(app: &Router, author: &DeviceKey, missing: &EpochPart) {
  let receipt: EpochStaged = ok(&part(app, author, missing, NOW).await);
  assert_eq!(receipt.parts_received, missing.total);
  assert_eq!(receipt.parts_missing, [] as [u32; 0]);
}

async fn publish(
  app: &Router,
  author: &DeviceKey,
  request: &PublishEpoch,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  signed_at(app, author, "POST", EPOCHS, json(request), now).await
}

pub(super) async fn stage_publish(
  app: &Router,
  author: &DeviceKey,
  candidate: &SealedCheckpoint,
  now: u64,
) -> SyncHead {
  stage(app, author, candidate, now).await;
  let head: SyncHead = ok(&publish(app, author, &candidate.publish(random()), now).await);
  assert_eq!(head, head_of(&candidate.header));
  head
}

pub(super) fn record(
  author: &DeviceKey,
  keys: &EpochKeys,
  base: &SyncHead,
  tags: &[[u8; 32]],
) -> AppendSyncRecord {
  record_for(false, author, keys, base, tags)
}

pub(super) fn marked_record(
  author: &DeviceKey,
  keys: &EpochKeys,
  base: &SyncHead,
  tags: &[[u8; 32]],
) -> AppendSyncRecord {
  record_for(true, author, keys, base, tags)
}

fn record_for(
  marked: bool,
  author: &DeviceKey,
  keys: &EpochKeys,
  base: &SyncHead,
  tags: &[[u8; 32]],
) -> AppendSyncRecord {
  let seal = if marked {
    seal_marked_record
  } else {
    seal_record
  };
  AppendSyncRecord {
    op_id: op(),
    suppress_push: None,
    record: seal(
      author,
      keys,
      &RecordDraft {
        after: base,
        created_at: NOW,
        unique_tags: tags.to_vec(),
        plaintext: b"test permission",
      },
      &mut OsRng,
    )
    .unwrap(),
  }
}

pub(super) async fn append(
  app: &Router,
  author: &DeviceKey,
  record: &AppendSyncRecord,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  signed_at(app, author, "POST", RECORDS, json(record), now).await
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "one candidate race through staging, restart, and readback"
)]
async fn candidate_staging_isolated_across_devices_and_restart() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let first = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &first).await;
  kits::add(&app, &first, &second, &pairs, DeviceKind::Browser, None).await;
  let roster: DeviceList = ok(&signed(&app, &first, "GET", DEVICES, vec![]).await);
  let account = roster.account_id;
  let version = version(&files, &account, 2);
  let both = [first.public_key(), second.public_key()];
  let start = genesis(&account, &first);
  let outsider = checkpoint(&second, &start, version, &both, &[], &[]);
  stage(&app, &second, &outsider, NOW).await;
  failure(
    &publish(&app, &second, &outsider.publish(random()), NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let initial = checkpoint(&first, &start, version, &both, &[], &[]);
  stage_publish(&app, &first, &initial, NOW).await;
  let anchor = initial.anchor();
  let left = checkpoint(&first, &anchor, version, &both, &[], &[]);
  let right = checkpoint(&second, &anchor, version, &both, &[], &[]);
  assert_eq!(left.parts.len(), 2);
  let (a, b) = tokio::join!(
    part(&app, &first, &left.parts[0], NOW),
    part(&app, &second, &right.parts[1], NOW),
  );
  let (a, b): (EpochStaged, EpochStaged) = (ok(&a), ok(&b));
  assert_eq!(a.parts_missing, [1]);
  assert_eq!(b.parts_missing, [0]);
  let mut changed = left.parts[0].clone();
  changed.unique_tags.push(op());
  failure(
    &part(&app, &first, &changed, NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let pending_seq = left.header.seq;
  failure(
    &signed(
      &app,
      &second,
      "GET",
      &format!("/v1/sync/checkpoints/{pending_seq}/parts/0"),
      vec![],
    )
    .await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  let left_publish = left.publish(random());
  let right_publish = right.publish(random());
  failure(
    &publish(&app, &first, &left_publish, NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );

  // The publishing client drops its in-memory attempt and resumes from disk.
  let journal = files.root.join("candidate.json");
  fs::write(&journal, json(&(&left_publish, &left.parts, wraps(&left)))).unwrap();
  drop((left, left_publish, app, store));
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let (resumed_left, left_parts, left_wraps): (PublishEpoch, Vec<EpochPart>, EpochWraps) =
    serde_json::from_slice(&fs::read(journal).unwrap()).unwrap();
  let right_wraps = wraps(&right);
  for (author, wraps, previous) in [(&first, &left_wraps, a), (&second, &right_wraps, b)] {
    let receipt: EpochStaged = ok(&send_wraps(&app, author, wraps, NOW).await);
    assert_eq!(receipt.candidate, previous.candidate);
    assert_eq!(receipt.parts_received, previous.parts_received);
    assert_eq!(receipt.parts_missing, previous.parts_missing);
  }
  let ((), ()) = tokio::join!(
    stage_missing_part(&app, &first, &left_parts[1]),
    stage_missing_part(&app, &second, &right.parts[0])
  );
  let (a, b) = tokio::join!(
    publish(&app, &first, &resumed_left, NOW),
    publish(&app, &second, &right_publish, NOW),
  );
  let (winner, loser, winning_author, winning_request, winning_parts) = if a.0 == StatusCode::OK {
    (a, b, &first, &resumed_left, &left_parts)
  } else {
    (b, a, &second, &right_publish, &right.parts)
  };
  failure(&loser, StatusCode::CONFLICT, ErrorCode::Conflict);
  let head: SyncHead = ok(&winner);
  assert_eq!(head, head_of(&winning_request.checkpoint));
  assert_eq!(
    ok::<SyncHead>(&publish(&app, winning_author, winning_request, NOW).await),
    head
  );

  let entries: SyncRecords = ok(&signed(&app, &second, "GET", AFTER, vec![]).await);
  let [_, SyncEntry::Checkpoint { header, checkpoint }] = entries.records.as_slice() else {
    panic!("expected two checkpoints");
  };
  assert_eq!(entries.head, head);
  let mut parts = Vec::new();
  for index in 0..checkpoint.part_count {
    let target = format!("/v1/sync/checkpoints/{}/parts/{index}", head.seq);
    parts.push(ok::<EpochPart>(
      &signed(&app, &second, "GET", &target, vec![]).await,
    ));
  }
  let target = format!("/v1/sync/checkpoints/{}/wraps", head.seq);
  let fetched: SyncKeyWraps = ok(&signed(&app, &second, "GET", &target, vec![]).await);
  assert_eq!(&parts, winning_parts);
  assert_eq!(
    rime_api::wraps_root(&fetched.wraps),
    winning_request.wraps_root.to_bytes()
  );
  let opened = anchor
    .open(&second, header, checkpoint, &parts, &fetched.wraps)
    .unwrap();
  assert_eq!(opened.anchor.head(), &head);
  assert_eq!(opened.author, winning_author.public_key());
  let own: SyncKeyWraps = ok(&signed(&app, &second, "GET", SELF_KEYS, vec![]).await);
  assert_eq!(own.wraps.len(), 2);
  assert!(
    own
      .wraps
      .iter()
      .all(|wrap| wrap.recipient_key == key_id(&second))
  );
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "covers append outcomes across two epochs"
)]
async fn append_preconditions_idempotency_and_cross_epoch_tags() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let author = DeviceKey::generate(&mut OsRng);
  let outsider = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &author).await;
  activate_account(&app, &outsider).await;
  let roster: DeviceList = ok(&signed(&app, &author, "GET", DEVICES, vec![]).await);
  let account = roster.account_id;
  let version = version(&files, &account, 2);
  let start = genesis(&account, &author);
  let browser = [author.public_key()];
  let first = checkpoint(&author, &start, version, &browser, &[], &[]);
  let before = record(&author, &first.keys, start.head(), &[]);
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &before, NOW).await),
    AppendSyncReply::RotationRequired {
      member_version: version
    }
  );
  let head = stage_publish(&app, &author, &first, NOW).await;
  let outsider_keys: SyncKeyWraps = ok(&signed(&app, &outsider, "GET", SELF_KEYS, vec![]).await);
  assert_eq!(outsider_keys.wraps, [] as [rime_api::SyncKeyWrap; 0]);
  failure(
    &signed(
      &app,
      &outsider,
      "GET",
      "/v1/sync/checkpoints/1/wraps",
      vec![],
    )
    .await,
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );

  let tag = random();
  let append_1 = record(&author, &first.keys, &head, &[tag]);
  let mut invalid = append_1.clone();
  invalid.record.header.sig = Hex64::from_bytes(&[0; 64]);
  failure(
    &append(&app, &author, &invalid, NOW).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  failure(
    &append(&app, &outsider, &append_1, NOW).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let expected = AppendSyncReply::Appended { seq: 2 };
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &append_1, NOW).await),
    expected
  );
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &append_1, NOW).await),
    expected
  );
  let mut reuse = record(&author, &first.keys, &head, &[]);
  reuse.op_id = append_1.op_id.clone();
  failure(
    &append(&app, &author, &reuse, NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let stale = record(&author, &first.keys, &head, &[]);
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &stale, NOW).await),
    AppendSyncReply::Behind { head: 2 }
  );
  let wrong_head = SyncHead { seq: 2, hash: op() };
  let wrong_hash = record(&author, &first.keys, &wrong_head, &[]);
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &wrong_hash, NOW).await),
    AppendSyncReply::Behind { head: 2 }
  );

  let anchor = first
    .anchor()
    .extend(&[append_1.record.header], Some(&browser))
    .unwrap();
  let duplicate = checkpoint(&author, &anchor, version, &browser, &[], &[tag]);
  stage(&app, &author, &duplicate, NOW).await;
  failure(
    &publish(&app, &author, &duplicate.publish(random()), NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let carried = random();
  let second = checkpoint(&author, &anchor, version, &browser, &[], &[carried]);
  let head = stage_publish(&app, &author, &second, NOW).await;
  let previous_epoch = record(&author, &first.keys, &head, &[]);
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &author, &previous_epoch, NOW).await),
    AppendSyncReply::RotationRequired {
      member_version: version
    }
  );
  for (taken, seq) in [(tag, 2), (carried, 3)] {
    let replay_tag = record(&author, &second.keys, &head, &[taken]);
    assert_eq!(
      ok::<AppendSyncReply>(&append(&app, &author, &replay_tag, NOW).await),
      AppendSyncReply::TagTaken { seq }
    );
  }

  let db = sql(&files);
  let messages: Vec<PushMessage> = db
    .prepare("SELECT message FROM sync_push_outbox ORDER BY seq")
    .unwrap()
    .query_map([], |r| r.get::<_, Vec<u8>>(0))
    .unwrap()
    .map(|item| serde_json::from_slice(&item.unwrap()).unwrap())
    .collect();
  assert_eq!(
    messages,
    (1..=3)
      .map(|head| PushMessage::Sync {
        account_id: account.clone(),
        head
      })
      .collect::<Vec<_>>()
  );
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "checks the authorization matrix through kit grace expiry"
)]
async fn sync_roles_membership_match_and_candidate_expiry() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let browser = DeviceKey::generate(&mut OsRng);
  let enrolling = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &browser).await;
  let enroll = start(
    &app,
    &browser,
    reshare_spec(&enrolling, &pairs.0, KeyPurpose::User, &known(&pairs.0)),
  )
  .await;
  assert_eq!(
    ok::<SyncKeyWraps>(&signed(&app, &enrolling, "GET", SELF_KEYS, vec![]).await).wraps,
    [] as [rime_api::SyncKeyWrap; 0]
  );
  failure(
    &signed(&app, &enrolling, "GET", AFTER, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let account = enroll.account_id;
  let browsers = [browser.public_key()];
  let anchor = genesis(&account, &browser);
  let previous_version = version(&files, &account, 2);
  let initial = checkpoint(&browser, &anchor, previous_version, &browsers, &[], &[]);
  stage_publish(&app, &browser, &initial, NOW).await;

  let stale = checkpoint(
    &browser,
    &initial.anchor(),
    previous_version,
    &browsers,
    &[],
    &[],
  );
  stage(&app, &browser, &stale, NOW).await;
  kits::add(
    &app,
    &browser,
    &kit,
    &pairs,
    DeviceKind::RecoveryKit,
    Some(1),
  )
  .await;
  let member_version = version(&files, &account, 2);
  assert!(member_version > previous_version);
  let rotated = record(&browser, &initial.keys, initial.anchor().head(), &[]);
  assert_eq!(
    ok::<AppendSyncReply>(&append(&app, &browser, &rotated, NOW).await),
    AppendSyncReply::RotationRequired { member_version }
  );
  failure(
    &publish(&app, &browser, &stale.publish(random()), NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  failure(
    &part(&app, &browser, &stale.parts[0], NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let missing_kit = checkpoint(
    &browser,
    &initial.anchor(),
    member_version,
    &browsers,
    &[],
    &[],
  );
  stage(&app, &browser, &missing_kit, NOW).await;
  failure(
    &publish(&app, &browser, &missing_kit.publish(random()), NOW).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );

  let next = checkpoint(
    &browser,
    &initial.anchor(),
    member_version,
    &browsers,
    &[kit.public_key()],
    &[],
  );
  stage(&app, &browser, &next, NOW).await;
  let publish_op = next.publish(random());
  files.clock.set(NOW + 3600);
  failure(
    &publish(&app, &browser, &publish_op, NOW + 3600).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let receipt: EpochStaged = ok(&part(&app, &browser, &next.parts[0], NOW + 3600).await);
  assert_eq!(receipt.parts_missing, [1]);
  assert_eq!(receipt.wraps_received, 0);
  let head = stage_publish(&app, &browser, &next, NOW + 3600).await;
  let revoke: RevokeDeviceResponse = ok(
    &signed_at(
      &app,
      &browser,
      "POST",
      &revoke_path(&kit),
      b"{}".to_vec(),
      NOW + 3600,
    )
    .await,
  );
  assert_eq!(revoke.state, DeviceState::RevocationPending);
  let during = revoke.effective_at - 1;
  files.clock.set(during);
  let keys: SyncKeyWraps = ok(&signed_at(&app, &kit, "GET", SELF_KEYS, vec![], during).await);
  assert_eq!(keys.wraps.len(), 1);
  assert_eq!(keys.wraps[0].recipient_key, key_id(&kit));
  for target in [
    AFTER.into(),
    format!("/v1/sync/checkpoints/{}/parts/0", head.seq),
    format!("/v1/sync/checkpoints/{}/wraps", head.seq),
  ] {
    assert_eq!(
      signed_at(&app, &kit, "GET", &target, vec![], during)
        .await
        .0,
      StatusCode::OK
    );
  }
  failure(
    &append(&app, &kit, &record(&kit, &next.keys, &head, &[]), during).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let at = revoke.effective_at;
  files.clock.set(at);
  failure(
    &signed_at(&app, &kit, "GET", SELF_KEYS, vec![], at).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  failure(
    &signed_at(&app, &kit, "GET", AFTER, vec![], at).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let rotation: AppendSyncReply = ok(
    &append(
      &app,
      &browser,
      &record(&browser, &next.keys, &head, &[]),
      at,
    )
    .await,
  );
  assert!(
    matches!(rotation, AppendSyncReply::RotationRequired { member_version: new } if new > member_version)
  );
}
