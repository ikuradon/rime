use super::*;
use crate::store::audit::Fact;

fn fact(kind: &'static str, identity: Id, at: u64) -> Fact {
  Fact {
    account: TARGET,
    kind,
    occurred_at: at,
    actor: Some(DEVICE),
    target: DEVICE,
    identity,
  }
}

#[test]
fn audit_cursors_survive_restore_and_old_facts_become_retention_gaps() {
  let files = Files::new();
  let mut db = files.open();
  db.backup(&files.backup(), NOW).unwrap();
  let recorded = Fact {
    actor: None,
    ..fact("device_revoked", DEVICE, NOW)
  };
  let mark = Tombstone {
    account: TARGET,
    device: DEVICE,
    pair: None,
    at: NOW,
  };
  db.revoke(mark).unwrap();
  db.revoke_by(
    Tombstone {
      at: NOW + 3,
      ..mark
    },
    Some([7; 32]),
  )
  .unwrap();
  assert_eq!(count(&db.local, "audit_outbox"), 1);
  drop(db);
  files.restore();
  let mut db = files.open();
  assert!(db.confirm_restore(NOW).unwrap());
  let next = fact("device_added", [77; 32], NOW + 1);
  let tx = db.local.transaction().unwrap();
  next.record(&tx, None).unwrap();
  tx.commit().unwrap();
  let mut rows = db
    .local
    .prepare("SELECT seq, occurred_at, actor FROM audit_outbox ORDER BY seq")
    .unwrap();
  let found = rows
    .query_map([], |row| {
      Ok((
        row.get::<_, u64>(0)?,
        row.get::<_, u64>(1)?,
        row.get::<_, Option<Id>>(2)?,
      ))
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap();
  assert_eq!(
    found,
    [
      (1, recorded.occurred_at, None),
      (2, next.occurred_at, Some(DEVICE))
    ]
  );
  db.prune_audit(NOW + 30 * 24 * 60 * 60).unwrap();
  let first: (String, Option<Id>) = db
    .local
    .query_row(
      "SELECT state, target FROM audit_outbox WHERE seq = 1",
      [],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap();
  assert_eq!(first, ("retention".into(), None));
  let cursor: u64 = db
    .local
    .query_row("SELECT issued_through FROM audit_cursors", [], |row| {
      row.get(0)
    })
    .unwrap();
  assert_eq!(cursor, 2);
}

#[test]
fn audit_confirmed_rollback_and_late_proof_keep_original_cursor_and_source_id() {
  let files = Files::new();
  let mut db = files.open();
  let committed = [5; 32];
  let aborted = [6; 32];
  let unresolved = [7; 32];
  let tx = db.local.transaction().unwrap();
  fact("key_imported", [11; 32], NOW)
    .record(&tx, Some(committed))
    .unwrap();
  fact("key_imported", [12; 32], NOW)
    .record(&tx, Some(aborted))
    .unwrap();
  fact("key_imported", [13; 32], NOW)
    .record(&tx, Some(unresolved))
    .unwrap();
  crate::store::audit::confirm(&tx, committed).unwrap();
  crate::store::audit::abort(&tx, aborted).unwrap();
  tx.commit().unwrap();
  db.mark_unresolved_audit(NOW).unwrap();
  let tx = db.local.transaction().unwrap();
  let original: (Id, u64) = tx
    .query_row(
      "SELECT source_id, occurred_at FROM audit_outbox WHERE state = 'gap'",
      [],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap();
  crate::store::audit::confirm(&tx, unresolved).unwrap();
  crate::store::audit::confirm(&tx, unresolved).unwrap();
  tx.commit().unwrap();
  let found = db
    .local
    .prepare("SELECT state, source_id, occurred_at FROM audit_outbox ORDER BY seq")
    .unwrap()
    .query_map([], |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, Option<Id>>(1)?,
        row.get::<_, Option<u64>>(2)?,
      ))
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap();
  assert_eq!(
    found.iter().map(|row| row.0.as_str()).collect::<Vec<_>>(),
    ["fact", "aborted", "gap", "fact"]
  );
  assert_eq!((found[2].1, found[2].2), (None, None));
  assert_eq!(
    (found[3].1, found[3].2),
    (Some(original.0), Some(original.1))
  );
}

#[test]
fn audit_prunes_old_gap_targets_and_preserves_recent_proof_material() {
  let files = Files::new();
  let mut db = files.open();
  let expired = [5; 32];
  let recent = [6; 32];
  let tx = db.local.transaction().unwrap();
  fact("key_imported", [11; 32], NOW)
    .record(&tx, Some(expired))
    .unwrap();
  fact("device_added", [12; 32], NOW + 1)
    .record(&tx, Some(recent))
    .unwrap();
  tx.commit().unwrap();
  db.mark_unresolved_audit(NOW).unwrap();
  db.prune_audit(NOW + RETENTION_SECONDS).unwrap();
  let tx = db.local.transaction().unwrap();
  crate::store::audit::confirm(&tx, expired).unwrap();
  crate::store::audit::confirm(&tx, recent).unwrap();
  tx.commit().unwrap();

  let (gaps_without_details, reissued): (u64, u64) = db
    .local
    .query_row(
      "SELECT
       (SELECT count(*) FROM audit_outbox WHERE state = 'gap' AND kind IS NULL AND actor IS NULL
         AND target IS NULL AND operation IS NULL AND source_id IS NULL AND occurred_at IS NULL),
       (SELECT count(*) FROM audit_outbox WHERE state = 'fact' AND seq = 3 AND operation = ?1)",
      [recent],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap();
  assert_eq!((gaps_without_details, reissued), (2, 1));
}

const GAP_OPERATION: Id = [8; 32];
const GAP_DEADLINE: u64 = NOW + RETENTION_SECONDS;

struct AuditClock(u64);

impl Clock for AuditClock {
  fn now(&self) -> u64 {
    self.0
  }
}

fn open_at(files: &Files, now: u64) -> Database {
  Database::open_with_job_protocol(
    &files.directory(),
    &files.key(),
    JobProtocol::Legacy,
    300,
    &AuditClock(now),
  )
  .unwrap()
}

fn restore_with_unproven_audit_intent() -> Files {
  let files = Files::new();
  let mut db = files.open();
  db.backup(&files.backup(), NOW).unwrap();
  let base = sequence(&db.main).unwrap();
  let tx = db.local.transaction().unwrap();
  tx.execute(
    "INSERT INTO intent VALUES (?1, ?2)",
    params![GAP_OPERATION, base],
  )
  .unwrap();
  fact("device_added", DEVICE, NOW)
    .record(&tx, Some(GAP_OPERATION))
    .unwrap();
  tx.commit().unwrap();
  drop(db);
  files.restore();
  files
}

fn assert_terminal_gap(db: &Database) {
  let row: (String, Id, u64, u64) = db
    .local
    .query_row(
      "SELECT state, account_id, seq, issued_through
     FROM audit_outbox JOIN audit_cursors USING (account_id)
     WHERE operation IS NULL AND source_id IS NULL AND kind IS NULL
       AND occurred_at IS NULL AND actor IS NULL AND target IS NULL",
      [],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap();
  assert_eq!(row, ("gap".into(), TARGET, 1, 1));
  assert_eq!(count(&db.local, "audit_outbox"), 1);
}

#[test]
fn audit_safe_mode_maintenance_redacts_gaps_at_retention_boundary() {
  let files = restore_with_unproven_audit_intent();
  let mut db = open_at(&files, GAP_DEADLINE - 1);
  assert!(db.in_safe_mode());
  db.maintain_enrollment_state(GAP_DEADLINE - 1).unwrap();
  let retained: (Id, Id, String) = db
    .local
    .query_row(
      "SELECT actor, target, kind FROM audit_outbox WHERE state = 'gap' AND operation = ?1",
      [GAP_OPERATION],
      |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap();
  assert_eq!(retained, (DEVICE, DEVICE, "device_added".into()));
  db.maintain_enrollment_state(GAP_DEADLINE).unwrap();
  assert!(db.in_safe_mode());
  assert_terminal_gap(&db);
  assert_eq!(count(&db.local, "intent"), 1);

  record_commit(&db.main, &GAP_OPERATION).unwrap();
  assert!(db.confirm_restore(GAP_DEADLINE + 1).unwrap());
  assert_terminal_gap(&db);
  assert_eq!(count(&db.local, "intent"), 0);
}

#[test]
fn audit_startup_redacts_expired_pending_rows_when_they_become_gaps() {
  let files = restore_with_unproven_audit_intent();
  let db = open_at(&files, GAP_DEADLINE);
  assert!(db.in_safe_mode());
  assert_terminal_gap(&db);
  assert_eq!(count(&db.local, "intent"), 1);
}

#[test]
fn audit_startup_prunes_expired_gaps_before_reconciling_returned_proof() {
  let files = restore_with_unproven_audit_intent();
  let db = open_at(&files, GAP_DEADLINE - 1);
  assert!(db.in_safe_mode());
  record_commit(&db.main, &GAP_OPERATION).unwrap();
  drop(db);

  let db = open_at(&files, GAP_DEADLINE);
  assert!(db.in_safe_mode());
  assert_terminal_gap(&db);
  assert_eq!(count(&db.local, "intent"), 0);
}

#[test]
fn audit_restore_confirmation_prunes_expired_gaps_before_reconciling_returned_proof() {
  let files = restore_with_unproven_audit_intent();
  let mut db = open_at(&files, GAP_DEADLINE - 1);
  assert!(db.in_safe_mode());
  record_commit(&db.main, &GAP_OPERATION).unwrap();
  assert!(db.confirm_restore(GAP_DEADLINE).unwrap());
  assert_terminal_gap(&db);
  assert_eq!(count(&db.local, "intent"), 0);
}

#[test]
fn audit_migration_redacts_terminal_gaps_without_reusing_legacy_sequences() {
  let db = Connection::open_in_memory().unwrap();
  db.execute_batch(include_str!("../migrations/0601-local.sql"))
    .unwrap();
  db.execute_batch(
    "INSERT INTO audit_cursors VALUES (X'01', 3);
     INSERT INTO audit_outbox VALUES
       (X'01', 1, NULL, X'11', 'device_added', 10, X'12', X'13', 'gap'),
       (X'01', 2, X'14', X'21', 'device_added', 10, X'22', X'23', 'gap'),
       (X'01', 3, NULL, X'31', NULL, 10, NULL, NULL, 'retention');",
  )
  .unwrap();
  db.execute_batch(include_str!("../migrations/0603-local.sql"))
    .unwrap();
  let found = db
    .prepare(
      "SELECT seq, state, hex(source_id), hex(target), issued_through
     FROM audit_outbox JOIN audit_cursors USING(account_id)
     ORDER BY seq",
    )
    .unwrap()
    .query_map([], |row| {
      Ok((
        row.get::<_, u64>(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, String>(2)?,
        row.get::<_, String>(3)?,
        row.get::<_, u64>(4)?,
      ))
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap();
  assert_eq!(
    found
      .iter()
      .map(|row| (row.0, row.1.as_str(), row.2.as_str(), row.3.as_str(), row.4))
      .collect::<Vec<_>>(),
    [
      (1, "gap", "", "", 3),
      (2, "gap", "21", "23", 3),
      (3, "retention", "31", "", 3)
    ],
  );
}
