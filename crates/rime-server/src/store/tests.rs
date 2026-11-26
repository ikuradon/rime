use std::{
  fs,
  io::{BufRead as _, BufReader, Write as _},
  os::unix::fs::PermissionsExt as _,
  path::{Path, PathBuf},
  process::{Command, Stdio},
  sync::mpsc,
  time::Duration,
};

use rime_api::{CreateAccountRequest, ErrorCode, Hex32, Registration};

use super::{accounts::operation_result, *};
use crate::kms::{Binding, KeyProvider, RETENTION_SECONDS, envelope_version};

const TARGET: Id = [11; 32];
const DEVICE: Id = [12; 32];
const SECRET: &[u8] = b"synthetic unwrapped server share kept out of SQLite";
const NONCE: &[u8] = b"synthetic secret nonce never written in plaintext";
const MASTER: &[u8; 32] = b"rime synthetic master key marker";
const PURPOSE: &str = "test-purpose";
const NOW: u64 = 1_790_000_000;

struct Files(PathBuf);

impl Files {
  fn new() -> Self {
    let id = Hex32::from_bytes(&random().unwrap());
    let path = std::env::temp_dir().join(format!("rime-store-{}", id.as_str()));
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    let this = Self(path);
    let mut file = OpenOptions::new()
      .mode(0o600)
      .create_new(true)
      .write(true)
      .open(this.key())
      .unwrap();
    file.write_all(MASTER).unwrap();
    this
  }

  fn directory(&self) -> PathBuf {
    self.0.join("data")
  }
  fn key(&self) -> PathBuf {
    self.0.join("master.key")
  }
  fn backup(&self) -> PathBuf {
    self.0.join("backup.db")
  }
  fn open(&self) -> Database {
    Database::open(&self.directory(), &self.key()).unwrap()
  }

  fn restore(&self) {
    let directory = self.directory();
    for suffix in ["main.db-wal", "main.db-shm"] {
      let path = directory.join(suffix);
      if path.exists() {
        fs::remove_file(path).unwrap();
      }
    }
    fs::copy(self.backup(), directory.join("main.db")).unwrap();
  }

  fn crash(&self, stage: &str, arg: Option<&str>) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
      .args(["--exact", "store::tests::crash_worker", "--nocapture"])
      .env("RIME_TEST_ROOT", &self.0)
      .env("RIME_TEST_STAGE", stage)
      .stdout(Stdio::piped());
    if let Some(arg) = arg {
      command.env("RIME_TEST_ARGUMENT", arg);
    }
    let mut child = command.spawn().unwrap();
    let out = child.stdout.take().unwrap();
    let (ready, checkpoint) = mpsc::channel();
    let reader = thread::spawn(move || {
      for line in BufReader::new(out).lines() {
        if line.is_ok_and(|line| line.contains("rime-checkpoint-reached")) {
          ready.send(()).unwrap();
          return;
        }
      }
    });
    let reached = checkpoint.recv_timeout(Duration::from_secs(15));
    let _ = child.kill();
    assert!(!child.wait().unwrap().success());
    reader.join().unwrap();
    reached.unwrap();
  }
}

impl Drop for Files {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}

fn update(subject: Id, kind: CounterKind, version: i64, value: &[u8]) -> CounterUpdate {
  CounterUpdate {
    scope: Scope { subject, kind },
    version,
    value: value.to_vec(),
  }
}

fn count(db: &Connection, table: &str) -> u64 {
  db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
    .unwrap()
}

fn guard(epoch: Option<Id>) -> NonceGuard {
  NonceGuard {
    epoch,
    scopes: Vec::new(),
    source: None,
  }
}

struct FixedClock;

impl Clock for FixedClock {
  fn now(&self) -> u64 {
    NOW
  }
}

fn account(code: Option<String>) -> AccountInput {
  AccountInput {
    key: DEVICE,
    now: NOW,
    request: CreateAccountRequest {
      op_id: Hex32::from_bytes(&[44; 32]),
      device_key: Hex32::from_bytes(&DEVICE),
      device_name: "synthetic browser".into(),
      invite_code: code,
    },
    operation: Operation {
      method: "POST".into(),
      target: "/v1/accounts".into(),
      body_hash: [45; 32],
    },
    registration: Registration::Invite,
    ip: None,
  }
}

const LIMITS: CreateLimits = CreateLimits {
  total: 20,
  per_ip: 5,
};

#[test]
fn crash_worker() {
  let Some(root) = std::env::var_os("RIME_TEST_ROOT") else {
    return;
  };
  let root = Path::new(&root);
  let mut db = Database::open(&root.join("data"), &root.join("master.key")).unwrap();
  db.checkpoint = |stage| {
    if std::env::var("RIME_TEST_STAGE").unwrap() == stage {
      {
        let mut out = std::io::stdout().lock();
        writeln!(out, "rime-checkpoint-reached").unwrap();
        out.flush().unwrap();
      }
      loop {
        thread::park();
      }
    }
  };
  let stage = std::env::var("RIME_TEST_STAGE").unwrap();
  let argument = std::env::var("RIME_TEST_ARGUMENT").ok();
  if stage.starts_with("key_") {
    db.rotate_keys(&FixedClock).unwrap();
  } else if stage.starts_with("restore_") {
    assert!(db.confirm_restore().unwrap());
  } else if stage.contains("nonce") {
    let id = Hex32::try_from(argument.unwrap()).unwrap().to_bytes();
    db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None))
      .unwrap();
  } else if stage == "tombstone_committed" {
    db.revoke(Tombstone {
      account: TARGET,
      device: DEVICE,
      pair: None,
      at: NOW,
    })
    .unwrap();
  } else if let Some(argument) = argument {
    db.create_account(&account(Some(argument)), LIMITS)
      .unwrap()
      .unwrap();
  } else {
    let updates = [
      update(TARGET, CounterKind::Ownership, 2, b"new owner"),
      update(DEVICE, CounterKind::Ownership, 2, b"new owner"),
    ];
    db.tracked(&updates, |_| Ok(())).unwrap();
  }
  panic!("child terminated before reaching checkpoint {stage}");
}

#[test]
fn sqlite_migrations_restart_and_retry_transactionally() {
  let files = Files::new();
  {
    let db = files.open();
    for connection in [&db.main, &db.local] {
      let journal: String = connection
        .pragma_query_value(None, "journal_mode", |r| r.get(0))
        .unwrap();
      let sync: u32 = connection
        .pragma_query_value(None, "synchronous", |r| r.get(0))
        .unwrap();
      assert_eq!((journal.as_str(), sync), ("wal", 2));
      assert_eq!(count(connection, "schema_migrations"), 1);
    }
  }
  let mut db = files.open();
  assert!(
    migrate(
      &mut db.main,
      &[(3, "CREATE TABLE partial (foo INTEGER); WRONG;")]
    )
    .is_err()
  );
  assert_eq!(count(&db.main, "schema_migrations"), 1);
  migrate(&mut db.main, &[(3, "CREATE TABLE partial (foo INTEGER);")]).unwrap();
  migrate(
    &mut db.main,
    &[
      (2, "CREATE TABLE lower_number (foo INTEGER);"),
      (3, "WRONG;"),
    ],
  )
  .unwrap();
  assert_eq!(count(&db.main, "schema_migrations"), 3);
  let id = db.id;
  drop(db);
  assert_eq!(files.open().id, id);
}

#[test]
fn reconcile_intent_at_each_commit_boundary() {
  for (stage, committed) in [
    ("intent_committed", false),
    ("before_main_commit", false),
    ("main_committed", true),
  ] {
    let files = Files::new();
    drop(files.open());
    files.crash(stage, None);
    let db = files.open();
    assert!(!db.in_safe_mode());
    assert_eq!(count(&db.local, "intent"), u64::from(!committed));
    for subject in [TARGET, DEVICE] {
      let scope = Scope {
        subject,
        kind: CounterKind::Ownership,
      };
      assert_eq!(db.scopes_closed(&[scope]).unwrap(), !committed);
    }
    assert_eq!(sequence(&db.main).unwrap(), i64::from(committed));
    assert_eq!(count(&db.local, "counters"), if committed { 2 } else { 0 });
  }
}

#[test]
fn confirmed_rollback_removes_intent() {
  let files = Files::new();
  let mut db = files.open();
  let change = update(TARGET, CounterKind::Membership, 1, b"");
  let result = db.tracked(&[change], |tx| {
    tx.execute("INSERT INTO accounts VALUES (?1)", [TARGET])?;
    anyhow::bail!("synthetic write failure");
  }) as Result<()>;
  assert!(result.is_err());
  assert_eq!(count(&db.main, "accounts"), 0);
  assert_eq!(count(&db.local, "intent"), 0);
}

#[test]
fn restoring_before_or_after_commit_keeps_ambiguous_scopes_closed() {
  for stage in ["before_main_commit", "main_committed"] {
    let files = Files::new();
    {
      let mut db = files.open();
      db.tracked(
        &[
          update(TARGET, CounterKind::Ownership, 1, b"old owner"),
          update(DEVICE, CounterKind::Ownership, 1, b"old owner"),
        ],
        |_| Ok(()),
      )
      .unwrap();
      db.backup(&files.backup(), NOW).unwrap();
    }
    files.crash(stage, None);
    files.restore();
    let mut db = files.open();
    assert!(db.in_safe_mode());
    assert!(db.confirm_restore().unwrap());
    assert_eq!(count(&db.local, "intent"), 1);
    drop(db);
    let db = files.open();
    assert!(!db.in_safe_mode());
    assert_eq!(count(&db.local, "isolation"), 0);
    for subject in [TARGET, DEVICE] {
      assert!(
        db.scopes_closed(&[Scope {
          subject,
          kind: CounterKind::Ownership
        }])
        .unwrap()
      );
      assert!(
        !db
          .scopes_closed(&[Scope {
            subject,
            kind: CounterKind::Membership
          }])
          .unwrap()
      );
    }
    assert_eq!(count(&db.local, "intent"), 1);
  }
}

#[test]
fn unmarked_older_main_detected_by_sequence() {
  let files = Files::new();
  drop(files.open());
  // Test-only raw copy, taken offline before the first tracked write.
  fs::copy(files.directory().join("main.db"), files.backup()).unwrap();
  {
    let mut db = files.open();
    db.tracked(&[update(TARGET, CounterKind::Membership, 4, b"")], |_| {
      Ok(())
    })
    .unwrap();
  }
  files.restore();
  let mut db = files.open();
  assert!(db.in_safe_mode());
  assert!(db.confirm_restore().unwrap());
  assert_eq!(
    db.main
      .query_row("SELECT version FROM counters WHERE kind = 2", [], |r| r
        .get::<_, i64>(0),)
      .unwrap(),
    5
  );
}

#[test]
fn restore_freezes_divergent_equal_version_and_preserves_higher_counters() {
  let files = Files::new();
  {
    let mut db = files.open();
    db.tracked(
      &[
        update(TARGET, CounterKind::LogHead, 1, b"ratchet head"),
        update(TARGET, CounterKind::Membership, 3, b""),
      ],
      |_| Ok(()),
    )
    .unwrap();
    db.backup(&files.backup(), NOW).unwrap();
  }
  files.restore();
  {
    let db = Connection::open(files.directory().join("main.db")).unwrap();
    db.execute(
      "UPDATE counters SET value = ?1 WHERE kind = 5",
      [b"divergent head"],
    )
    .unwrap();
    db.execute("UPDATE counters SET version = 10 WHERE kind = 2", [])
      .unwrap();
  }
  let mut db = files.open();
  assert!(db.confirm_restore().unwrap());
  let head = Scope {
    subject: TARGET,
    kind: CounterKind::LogHead,
  };
  assert!(db.scopes_closed(&[head]).unwrap());
  assert_eq!(
    db.main
      .query_row("SELECT version FROM counters WHERE kind = 2", [], |r| r
        .get::<_, i64>(0),)
      .unwrap(),
    10
  );
}

#[test]
fn restore_confirm_restarts_and_same_snapshot_reopens_safe_mode() {
  for stage in ["restore_main_repaired", "restore_local_confirmed"] {
    let files = Files::new();
    {
      let mut db = files.open();
      db.tracked(
        &[update(TARGET, CounterKind::LogHead, 1, b"old head")],
        |_| Ok(()),
      )
      .unwrap();
      db.tracked(
        &[update(TARGET, CounterKind::Ownership, 1, b"old owner")],
        |_| Ok(()),
      )
      .unwrap();
      db.backup(&files.backup(), NOW).unwrap();
      db.tracked(
        &[
          update(TARGET, CounterKind::LogHead, 2, b"new head"),
          update(TARGET, CounterKind::Ownership, 2, b"new owner"),
          update(TARGET, CounterKind::DeviceList, 6, b""),
          update(TARGET, CounterKind::KitGeneration, 5, b""),
        ],
        |_| Ok(()),
      )
      .unwrap();
    }
    files.restore();
    files.crash(stage, None);
    let mut db = files.open();
    assert!(db.in_safe_mode());
    let epoch: Id = db
      .main
      .query_row("SELECT nonce_epoch FROM store_state", [], |r| r.get(0))
      .unwrap();
    assert!(db.confirm_restore().unwrap());
    assert!(!db.confirm_restore().unwrap());
    assert_eq!(db.nonce_epoch().unwrap(), Some(epoch));
    assert_eq!(count(&db.main, "snapshot"), 0);
    for kind in [CounterKind::LogHead, CounterKind::Ownership] {
      assert!(
        db.scopes_closed(&[Scope {
          subject: TARGET,
          kind
        }])
        .unwrap()
      );
    }
    for (kind, expected) in [
      (CounterKind::DeviceList, 7),
      (CounterKind::KitGeneration, 6),
    ] {
      assert_eq!(
        db.main
          .query_row(
            "SELECT version FROM counters WHERE kind = ?1",
            [kind as i64],
            |r| r.get::<_, i64>(0)
          )
          .unwrap(),
        expected
      );
    }
    drop(db);
    assert!(!files.open().in_safe_mode());
    files.restore();
    let mut db = files.open();
    assert!(db.in_safe_mode());
    assert!(db.confirm_restore().unwrap());
    assert_ne!(db.nonce_epoch().unwrap(), Some(epoch));
  }
}

#[test]
fn missing_or_foreign_local_db_refuses_startup() {
  let files = Files::new();
  let other = Files::new();
  drop(files.open());
  drop(other.open());
  let local = files.directory().join("local.db");
  fs::remove_file(&local).unwrap();
  assert!(Database::open(&files.directory(), &files.key()).is_err());
  assert!(!local.exists());
  fs::copy(other.directory().join("local.db"), local).unwrap();
  assert!(Database::open(&files.directory(), &files.key()).is_err());
}

#[test]
fn tombstone_is_effective_before_main_and_reapplied_only_once() {
  let files = Files::new();
  let mut db = files.open();
  db.main
    .execute_batch(
      "CREATE TRIGGER break_revocation BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
    )
    .unwrap();
  let mark = Tombstone {
    account: TARGET,
    device: DEVICE,
    pair: None,
    at: NOW,
  };
  assert!(db.revoke(mark).is_err());
  assert_eq!(count(&db.main, "tombstones"), 0);
  assert_eq!(db.device(&DEVICE, NOW).unwrap(), Device::Revoked);
  assert!(db.pair_revoked(&TARGET, &DEVICE, &[31; 32]).unwrap());
  assert_eq!(
    db.create_account(&account(None), LIMITS).unwrap(),
    Err((ErrorCode::Forbidden, None))
  );
  db.main
    .execute("DROP TRIGGER break_revocation", [])
    .unwrap();
  db.revoke(mark).unwrap();
  let seq = sequence(&db.main).unwrap();
  db.revoke(mark).unwrap();
  assert_eq!(sequence(&db.main).unwrap(), seq);
  drop(db);
  assert_eq!(count(&files.open().main, "tombstones"), 1);
}

#[test]
fn restore_reapplies_tombstone_and_preserves_replays() {
  let files = Files::new();
  let nonce = [55; 16];
  {
    let mut db = files.open();
    db.backup(&files.backup(), NOW).unwrap();
    assert!(db.consume_auth(DEVICE, nonce, NOW + 60, NOW).unwrap());
  }
  files.crash("tombstone_committed", None);
  files.restore();
  let mut db = files.open();
  assert!(db.in_safe_mode());
  assert_eq!(db.device(&DEVICE, NOW).unwrap(), Device::Revoked);
  assert_eq!(count(&db.main, "tombstones"), 1);
  assert!(db.confirm_restore().unwrap());
  assert!(!db.consume_auth(DEVICE, nonce, NOW + 60, NOW).unwrap());
  drop(db);
  assert_eq!(count(&files.open().main, "tombstones"), 1);
}

#[test]
fn nonce_consumption_is_durable_at_both_commit_boundaries() {
  for stage in [
    "before_nonce_commit",
    "nonce_burning",
    "nonce_local_committed",
    "nonce_main_committed",
  ] {
    let files = Files::new();
    let mut db = files.open();
    let id = db
      .issue_nonce(&TARGET, PURPOSE, &guard(None), NONCE)
      .unwrap();
    db.backup(&files.backup(), NOW).unwrap();
    drop(db);
    let encoded = Hex32::from_bytes(&id);
    files.crash(stage, Some(encoded.as_str()));
    let mut db = files.open();
    let attempt = db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None));
    if stage == "before_nonce_commit" {
      assert_eq!(&*attempt.unwrap(), NONCE);
    } else {
      assert!(attempt.is_err());
    }
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None))
        .is_err()
    );
    drop(db);
    files.restore();
    let mut db = files.open();
    assert!(db.confirm_restore().unwrap());
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None))
        .is_err()
    );
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(db.nonce_epoch().unwrap()))
        .is_err()
    );
  }
}

#[test]
fn invite_crash_rolls_back_or_replays_and_scopes_close_on_ambiguous_restore() {
  for stage in ["before_main_commit", "main_committed"] {
    let files = Files::new();
    let code = {
      let db = files.open();
      let code = db.create_invite(NOW + 100).unwrap();
      db.backup(&files.backup(), NOW).unwrap();
      code
    };
    files.crash(stage, Some(&code));
    let input = account(Some(code));
    let committed = stage == "main_committed";
    {
      // Inspect while preserving the pending intent for the restore path below.
      let local = Connection::open(files.directory().join("local.db")).unwrap();
      let main = Connection::open(files.directory().join("main.db")).unwrap();
      assert_eq!(count(&local, "intent"), 1);
      assert_eq!(count(&main, "accounts"), u64::from(committed));
      assert_eq!(count(&main, "operations"), u64::from(committed));
      if committed {
        assert!(
          operation_result(
            &main,
            &DEVICE,
            &input.request.op_id.to_bytes(),
            &input.operation
          )
          .unwrap()
          .is_ok()
        );
      }
    }
    files.restore();
    let mut db = files.open();
    assert!(db.in_safe_mode());
    assert!(db.confirm_restore().unwrap());
    assert_eq!(
      db.create_account(&input, LIMITS).unwrap(),
      Err((ErrorCode::Unavailable, None))
    );
    let mut other = input;
    other.key = [77; 32];
    other.request.device_key = Hex32::from_bytes(&other.key);
    assert_eq!(
      db.create_account(&other, LIMITS).unwrap(),
      Err((ErrorCode::Unavailable, None))
    );
    assert_eq!(count(&db.local, "intent"), 1);
  }
}

#[test]
fn restored_consumed_invite_and_operation_method_or_path_conflict() {
  let files = Files::new();
  let mut db = files.open();
  let code = db.create_invite(NOW + 100).unwrap();
  db.backup(&files.backup(), NOW).unwrap();
  let mut input = account(Some(code));
  let created = db.create_account(&input, LIMITS).unwrap().unwrap();
  assert_eq!(db.create_account(&input, LIMITS).unwrap().unwrap(), created);
  input.operation.target = "/v1/other-path".into();
  assert_eq!(
    db.create_account(&input, LIMITS).unwrap(),
    Err((ErrorCode::Conflict, None))
  );
  input.operation.target = "/v1/accounts".into();
  input.operation.method = "PUT".into();
  assert_eq!(
    db.create_account(&input, LIMITS).unwrap(),
    Err((ErrorCode::Conflict, None))
  );
  drop(db);
  files.restore();
  let mut db = files.open();
  assert!(db.confirm_restore().unwrap());
  assert_eq!(
    db.create_account(&input, LIMITS).unwrap(),
    Err((ErrorCode::InviteInvalid, None))
  );
}

#[test]
fn envelope_rejects_different_binding_version_and_ciphertext() {
  let files = Files::new();
  let mut keys = FileKeys::load(&files.key()).unwrap();
  let binding = Binding {
    table: "sealed_records",
    id: &TARGET,
    purpose: PURPOSE,
  };
  let mut envelope = keys.seal(binding, SECRET).unwrap();
  assert_eq!(&*keys.open(binding, &envelope).unwrap(), SECRET);
  for wrong in [
    Binding {
      table: "secret_nonces",
      ..binding
    },
    Binding {
      id: &DEVICE,
      ..binding
    },
    Binding {
      purpose: "different",
      ..binding
    },
  ] {
    assert!(keys.open(wrong, &envelope).is_err());
  }
  keys.begin_rotation().unwrap();
  envelope[4] = 2;
  assert!(keys.open(binding, &envelope).is_err());
  envelope[4] = 1;
  envelope[29] ^= 1;
  assert!(keys.open(binding, &envelope).is_err());
  envelope[29] ^= 1;
  envelope[101] ^= 1;
  assert!(keys.open(binding, &envelope).is_err());
  drop(keys);
  fs::set_permissions(files.key(), fs::Permissions::from_mode(0o644)).unwrap();
  assert!(FileKeys::load(&files.key()).is_err());
}

#[tokio::test]
async fn rotation_resumes_with_readable_old_backup_and_retires_after_overlap() {
  for stage in ["key_ring_saved", "key_main_rewrapped"] {
    let files = Files::new();
    let store = Store::open(&files.directory(), &files.key()).unwrap();
    store
      .write_secret(
        TARGET,
        PURPOSE.into(),
        rime_core::Zeroizing::new(SECRET.to_vec()),
      )
      .await
      .unwrap();
    let id = store
      .issue_nonce(
        TARGET,
        PURPOSE.into(),
        guard(None),
        rime_core::Zeroizing::new(NONCE.to_vec()),
      )
      .await
      .unwrap();
    store.backup(files.backup(), NOW).await.unwrap();
    drop(store);
    files.crash(stage, None);
    let store = Store::open(&files.directory(), &files.key()).unwrap();
    assert_eq!(
      &*store.read_secret(TARGET, PURPOSE.into()).await.unwrap(),
      SECRET
    );
    store.rotate_keys(Arc::new(FixedClock)).await.unwrap();
    assert_eq!(
      &*store
        .consume_nonce(TARGET, PURPOSE.into(), id, guard(None))
        .await
        .unwrap(),
      NONCE
    );
    assert_eq!(store.retire_keys(NOW + RETENTION_SECONDS).await.unwrap(), 0);
    let version = store
      .run(|db| {
        let envelope: Vec<u8> =
          db.main
            .query_row("SELECT envelope FROM sealed_records", [], |r| r.get(0))?;
        envelope_version(&envelope)
      })
      .await
      .unwrap();
    assert_eq!(version, 2);
    drop(store);

    files.restore();
    let store = Store::open(&files.directory(), &files.key()).unwrap();
    assert!(store.confirm_restore().await.unwrap());
    assert_eq!(
      &*store.read_secret(TARGET, PURPOSE.into()).await.unwrap(),
      SECRET
    );
    assert_eq!(
      store
        .retire_keys(NOW + RETENTION_SECONDS + 1)
        .await
        .unwrap(),
      1
    );
  }
}

#[tokio::test]
async fn backup_and_sqlite_files_omit_plaintext() {
  let files = Files::new();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  let code = store.create_invite(NOW + 100).await.unwrap();
  let input = account(Some(code.clone()));
  assert!(
    store
      .run(move |db| db.create_account(&input, LIMITS))
      .await
      .unwrap()
      .is_ok()
  );
  store
    .write_secret(
      TARGET,
      PURPOSE.into(),
      rime_core::Zeroizing::new(SECRET.to_vec()),
    )
    .await
    .unwrap();
  store
    .issue_nonce(
      TARGET,
      PURPOSE.into(),
      guard(None),
      rime_core::Zeroizing::new(NONCE.to_vec()),
    )
    .await
    .unwrap();
  store.backup(files.backup(), NOW).await.unwrap();
  let copy = Connection::open(files.backup()).unwrap();
  assert_eq!(count(&copy, "snapshot"), 1);
  assert_eq!(count(&copy, "sealed_records"), 1);
  for table in ["secret_nonces", "auth_replays", "ratchet"] {
    assert_eq!(
      copy
        .query_row(
          "SELECT count(*) FROM sqlite_schema WHERE name = ?1",
          [table],
          |r| r.get::<_, u64>(0),
        )
        .unwrap(),
      0
    );
  }
  for path in [
    files.backup(),
    files.directory().join("main.db"),
    files.directory().join("main.db-wal"),
    files.directory().join("local.db"),
    files.directory().join("local.db-wal"),
  ] {
    let bytes = fs::read(path).unwrap();
    for secret in [SECRET, NONCE, MASTER.as_slice(), code.as_bytes()] {
      assert!(!bytes.windows(secret.len()).any(|window| window == secret));
    }
  }
}

#[tokio::test]
async fn corrupt_restored_envelope_cannot_be_confirmed() {
  let files = Files::new();
  let backup = files.backup();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  store
    .write_secret(
      TARGET,
      PURPOSE.into(),
      rime_core::Zeroizing::new(SECRET.to_vec()),
    )
    .await
    .unwrap();
  store.backup(backup, NOW).await.unwrap();
  drop(store);
  files.restore();
  Connection::open(files.directory().join("main.db"))
    .unwrap()
    .execute("UPDATE sealed_records SET envelope = X'01'", [])
    .unwrap();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  assert!(store.confirm_restore().await.is_err());
  assert!(store.run(|db| Ok(db.in_safe_mode())).await.unwrap());
}
