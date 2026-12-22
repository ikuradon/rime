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
  // Reconstruct 0603 on a populated, offline database or backup.
  db.execute_batch(
    "BEGIN;
     ALTER TABLE job_approval_waits DROP COLUMN pushed_at;
     ALTER TABLE job_approval_waits DROP COLUMN repeats;
     DROP TABLE repair_push_snapshots;
     ALTER TABLE devices_changed DROP COLUMN repair_target_count;
     DROP TABLE log_repair_publications;
     DROP TABLE log_repair_evidence_floor;
     DROP INDEX repair_enrollment_binding;
     DROP INDEX repair_enrollment_evidence;
     ALTER TABLE enrollments DROP COLUMN log_repair_id;
     ALTER TABLE enrollments DROP COLUMN member_activation_version;
     ALTER TABLE enrollments DROP COLUMN member_activation_hash;
     ALTER TABLE enrollments DROP COLUMN member_activation_seq;
     ALTER TABLE enrollments DROP COLUMN activation_member_version;
     ALTER TABLE enrollments DROP COLUMN activation_hash;
     ALTER TABLE enrollments DROP COLUMN activation_seq;
     DROP INDEX active_reshares_by_donor;
     DELETE FROM schema_migrations WHERE number IN (604, 605, 606);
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
      "SELECT count(*) FROM schema_migrations WHERE number IN (604, 605, 606)"
    ),
    3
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
  let restored = rows(&upgraded, enrollments_query);
  assert_eq!(restored.len(), enrollments.len());
  for (old, new) in enrollments.iter().zip(&restored) {
    assert_eq!(&new[..old.len()], old);
    assert_eq!(new[old.len()..], [const { Value::Null }; 7]);
  }
  let devices_preserved = rows(&upgraded, devices_query) == devices;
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
