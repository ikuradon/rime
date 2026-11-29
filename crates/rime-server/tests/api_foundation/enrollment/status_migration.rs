use rime_server::store::{CounterKind, Scope};
use rusqlite::types::Value;

use super::*;

struct ActiveReshare {
  donor: DeviceKey,
  recipient: DeviceKey,
  enrollment: Hex32,
  reply: Reply,
  roster: DeviceList,
}

impl ActiveReshare {
  async fn enroll(files: &Files, app: &Router) -> Self {
    let donor = DeviceKey::generate(&mut OsRng);
    let recipient = DeviceKey::generate(&mut OsRng);
    let pairs = activate_account(app, &donor).await;
    let (pair, _) = kits::add(app, &donor, &recipient, &pairs, DeviceKind::Browser, None).await;
    let enrollment = active_enrollment(files, &pair);
    let reply = Reply::Active {
      pair_id: Hex32::from_bytes(&pair.share.pair_id().to_bytes()),
    };
    let roster = ok(&signed(app, &donor, "GET", DEVICES, vec![]).await);
    Self {
      donor,
      recipient,
      enrollment,
      reply,
      roster,
    }
  }

  async fn assert_readable(&self, app: &Router) {
    let (status, _, body) = donor_status(app, &self.donor, &self.enrollment).await;
    assert_eq!((status, body), (StatusCode::OK, json(&self.reply)));
    let roster: DeviceList = ok(&signed(app, &self.donor, "GET", DEVICES, vec![]).await);
    let roster_preserved = roster == self.roster;
    assert!(roster_preserved, "device roster changed");
    let messages = format!("{START}/{}/messages", self.enrollment.as_str());
    assert_eq!(
      ok::<Reply>(
        &signed(
          app,
          &self.recipient,
          "POST",
          &messages,
          json(&Message::StorageChallenge { op_id: op() })
        )
        .await
      ),
      self.reply
    );
  }
}

fn previous_schema(db: &Connection) {
  // Reconstruct 0603 on a populated, offline database or backup. The index
  // and migration ledger entry are the only schema differences in 0604.
  db.execute_batch(
    "BEGIN;
     DROP INDEX active_reshares_by_donor;
     DELETE FROM schema_migrations WHERE number = 604;
     COMMIT;",
  )
  .unwrap();
  assert_eq!(
    row_count(db, "SELECT max(number) FROM schema_migrations"),
    603
  );
}

fn assert_migrated(files: &Files) {
  let db = sql(files);
  assert_eq!(
    row_count(
      &db,
      "SELECT count(*) FROM schema_migrations WHERE number = 604"
    ),
    1
  );
  assert_eq!(
    row_count(
      &db,
      "SELECT count(*) FROM sqlite_schema WHERE type = 'index' AND name = 'active_reshares_by_donor'"
    ),
    1
  );
}

fn rows(db: &Connection, select: &str) -> Vec<Vec<Value>> {
  let mut stmt = db.prepare(select).unwrap();
  let columns = stmt.column_count();
  stmt
    .query_map([], |row| {
      (0..columns)
        .map(|column| row.get(column))
        .collect::<rusqlite::Result<_>>()
    })
    .unwrap()
    .collect::<rusqlite::Result<_>>()
    .unwrap()
}

#[tokio::test]
async fn migration_0604_preserves_existing_enrollments_and_devices() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let active = ActiveReshare::enroll(&files, &app).await;
  drop(app);

  let previous = sql(&files);
  previous_schema(&previous);
  let enrollments_query = "SELECT * FROM enrollments ORDER BY id";
  let devices_query = "SELECT * FROM devices ORDER BY device_key";
  let enrollments = rows(&previous, enrollments_query);
  let devices = rows(&previous, devices_query);
  assert!(!enrollments.is_empty() && !devices.is_empty());
  drop(previous);

  let app = files.app(files.store(), ORIGIN, Registration::Open);
  assert_migrated(&files);
  let upgraded = sql(&files);
  let enrollments_preserved = rows(&upgraded, enrollments_query) == enrollments;
  let devices_preserved = rows(&upgraded, devices_query) == devices;
  assert!(
    enrollments_preserved,
    "enrollment rows changed during migration"
  );
  assert!(devices_preserved, "device rows changed during migration");
  active.assert_readable(&app).await;
}

#[tokio::test]
async fn restore_0603_backup_migrates_with_and_without_ratchet_isolation() {
  for isolate in [false, true] {
    let files = Files::new();
    let store = files.store();
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    let active = ActiveReshare::enroll(&files, &app).await;
    let other = DeviceKey::generate(&mut OsRng);
    let scope = Scope {
      subject: create(&app, &other).await.to_bytes(),
      kind: CounterKind::Ownership,
    };
    let backup = files.root.join("before-0604.db");
    store.backup(backup.clone(), NOW).await.unwrap();
    if isolate {
      let (ticket, pair) = dkg(&app, &other, KeyPurpose::User).await;
      activate(&app, &other, &ticket, &pair).await;
    }
    drop((app, store));
    previous_schema(&Connection::open(&backup).unwrap());
    fs::copy(&backup, files.data().join("main.db")).unwrap();

    let store = files.store();
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    assert_migrated(&files);
    failure(
      &signed(
        &app,
        &active.donor,
        "GET",
        &status_path(&active.enrollment),
        vec![],
      )
      .await,
      StatusCode::SERVICE_UNAVAILABLE,
      ErrorCode::Unavailable,
    );
    assert!(store.confirm_restore().await.unwrap());
    assert_eq!(store.scopes_closed(vec![scope]).await.unwrap(), isolate);
    active.assert_readable(&app).await;
  }
}
