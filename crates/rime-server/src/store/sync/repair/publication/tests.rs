use super::*;
use crate::store::tests::Files;

fn seed_pending(db: &Database, account: Id) {
  db.local
    .execute(
      "INSERT INTO log_repair_publish_intents (account_id, operation, payload)
     VALUES (?1, ?1, X'00')",
      [account],
    )
    .unwrap();
}

#[test]
fn repair_hold_alone_closes_log_head() {
  let files = Files::new();
  let mut db = files.open();
  let account = [1; 32];
  seed_pending(&db, account);
  let log = scope(account, CounterKind::LogHead);
  assert!(!db.scopes_closed(&[log]).unwrap());
  for now in [10_000, 10_001, 10_003] {
    db.record_repair_failure(account, now, "U", "structural")
      .unwrap();
  }
  assert!(db.scopes_closed(&[log]).unwrap());
  assert!(
    !db
      .scopes_closed(&[scope(account, CounterKind::DeviceList)])
      .unwrap()
  );
  assert!(
    !db
      .scopes_closed(&[scope([2; 32], CounterKind::LogHead)])
      .unwrap()
  );
}

#[test]
fn temporary_hold_requires_count_and_elapsed_time() {
  let files = Files::new();
  let mut db = files.open();
  let account = [1; 32];
  seed_pending(&db, account);
  for trial in 0..9 {
    db.record_repair_failure(account, 10_000 + trial, "U", "temporary")
      .unwrap();
  }
  assert_eq!(db.hold_stage(account).unwrap(), None);
  db.record_repair_failure(account, 11_799, "U", "temporary")
    .unwrap();
  assert_eq!(db.hold_stage(account).unwrap(), None);
  db.record_repair_failure(account, 9_999, "U", "temporary")
    .unwrap();
  assert_eq!(db.hold_stage(account).unwrap(), None);
  db.record_repair_failure(account, 11_800, "U", "temporary")
    .unwrap();
  assert_eq!(db.hold_stage(account).unwrap().as_deref(), Some("U"));
  let next: u64 = db
    .local
    .query_row(
      "SELECT next_at FROM log_repair_attempts WHERE account_id = ?1",
      [account],
      |row| row.get(0),
    )
    .unwrap();
  assert_eq!(next, 12_100);

  let account = [2; 32];
  seed_pending(&db, account);
  db.record_repair_failure(account, 10_000, "C", "temporary")
    .unwrap();
  for trial in 1..9 {
    db.record_repair_failure(account, 11_800 + trial, "C", "temporary")
      .unwrap();
  }
  assert_eq!(db.hold_stage(account).unwrap(), None);
  db.record_repair_failure(account, 11_810, "C", "temporary")
    .unwrap();
  assert_eq!(db.hold_stage(account).unwrap().as_deref(), Some("C"));
}

#[test]
fn failed_hold_write_keeps_the_last_durable_attempt() {
  let files = Files::new();
  let mut db = files.open();
  let account = [1; 32];
  seed_pending(&db, account);
  for now in [10_000, 10_001] {
    db.record_repair_failure(account, now, "U", "structural")
      .unwrap();
  }
  db.local
    .execute_batch(
      "CREATE TRIGGER fail_hold BEFORE INSERT ON log_repair_holds
    BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    )
    .unwrap();
  assert!(
    db.record_repair_failure(account, 10_003, "U", "structural")
      .is_err()
  );
  drop(db);
  let mut db = files.open();
  // The fake publication is X on opening. Its failed hold still leaves
  // both the backoff and the counters at the last committed trial.
  let counters: (u64, u64, u64) = db
    .local
    .query_row(
      "SELECT structural, attempts, next_at FROM log_repair_attempts WHERE account_id = ?1",
      [account],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap();
  assert_eq!(counters, (2, 2, 10_003));
  db.local.execute_batch("DROP TRIGGER fail_hold").unwrap();
  db.reconcile_repair_publications(10_003).unwrap();
  assert_eq!(db.hold_stage(account).unwrap().as_deref(), Some("X"));
}
