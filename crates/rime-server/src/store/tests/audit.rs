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
  assert!(db.confirm_restore().unwrap());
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
  db.mark_unresolved_audit().unwrap();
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
  db.mark_unresolved_audit().unwrap();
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
