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
use crate::kms::{Binding, KeyProvider, RETENTION_SECONDS, envelope_version, with_key_checkpoint};

mod audit;
mod jobs;

#[test]
fn browser_with_unpublished_repair_binding_has_no_active_device_authority() {
  let files = Files::new();
  let db = files.open();
  let kit = [13_u8; 32];
  let repair = [14_u8; 32];
  db.main
    .execute("INSERT INTO accounts (id) VALUES (?1)", [TARGET])
    .unwrap();
  db.main
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
       VALUES (?1, ?3, 'browser', ?4, 0, 'active'), (?2, ?3, 'kit', ?4, 0, 'active')",
      params![DEVICE, kit, TARGET, NOW],
    )
    .unwrap();
  db.main
    .execute(
      "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
         expires_at, list_version, ticket, log_repair_id)
       VALUES (?1, ?3, ?4, ?5, 'user', 'reshare', 'active', ?6, 0, X'00', ?7),
              (?2, ?3, ?4, ?5, 'signer', 'reshare', 'active', ?6, 0, X'00', ?7)",
      params![[15_u8; 32], [16_u8; 32], TARGET, kit, DEVICE, NOW, repair],
    )
    .unwrap();
  assert_ne!(db.device(&DEVICE, NOW).unwrap(), Device::Active);
  db.main
    .execute(
      "INSERT INTO log_repair_publications VALUES (?1, ?2, 1, X'00')",
      params![TARGET, [17_u8; 32]],
    )
    .unwrap();
  assert_eq!(
    db.device(&DEVICE, NOW).unwrap(),
    Device::RepairBrowser { pairs_ready: true }
  );
  assert_eq!(db.device(&kit, NOW).unwrap(), Device::Active);

  let prior_browser = [18_u8; 32];
  let prior_round = [17_u8; 32];
  db.main
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, 'previous browser', ?3, 0, 'active')",
      params![prior_browser, TARGET, NOW],
    )
    .unwrap();
  db.main
    .execute(
      "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
       expires_at, list_version, ticket, log_repair_id)
     VALUES (?1, ?2, ?3, ?4, 'user', 'reshare', 'active', ?5, 0, X'00', ?6)",
      params![[19_u8; 32], TARGET, kit, prior_browser, NOW, prior_round],
    )
    .unwrap();
  db.main
    .execute(
      "INSERT INTO log_repair_publications VALUES (?1, ?2, 2, X'00')",
      params![TARGET, repair],
    )
    .unwrap();
  db.local
    .execute(
      "INSERT INTO log_repair_publish_intents (account_id, operation, payload, repair_id, author)
     VALUES (?1, ?1, X'01', ?2, ?3)",
      params![TARGET, repair, DEVICE],
    )
    .unwrap();
  assert_eq!(
    db.device(&DEVICE, NOW).unwrap(),
    Device::RepairBrowser { pairs_ready: true }
  );
  assert_eq!(db.device(&prior_browser, NOW).unwrap(), Device::Active);
  db.local
    .execute(
      "UPDATE log_repair_publish_intents SET repair_id = NULL, author = NULL",
      [],
    )
    .unwrap();
  assert_eq!(
    db.device(&DEVICE, NOW).unwrap(),
    Device::RepairBrowser { pairs_ready: true }
  );
  assert_eq!(db.device(&prior_browser, NOW).unwrap(), Device::Active);
}

#[tokio::test]
async fn unresolved_publication_stops_sync_push_payload_and_post_handoff() {
  let files = Files::new();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  store
    .run(|db| {
      db.main
        .execute("INSERT INTO accounts (id) VALUES (?1)", [TARGET])?;
      db.main.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
       VALUES (?1, ?2, 'browser', ?3, 1, 'active')",
        params![DEVICE, TARGET, NOW],
      )?;
      db.main.execute(
        "INSERT INTO push_deliveries VALUES ('sync', ?1, 1, ?2, ?3, ?4)",
        params![TARGET, DEVICE, NOW + 30, NOW],
      )?;
      db.local.execute(
        "INSERT INTO log_repair_publish_intents (account_id, operation, payload)
       VALUES (?1, ?1, X'00')",
        [TARGET],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  let delivery = store.due_push(NOW, false).await.unwrap().pop().unwrap();
  let error = store.push_payload(delivery).await.unwrap_err();
  assert_eq!(error.to_string(), "push log is unavailable");
  let error = store
    .start_device_push(
      DEVICE,
      1,
      true,
      Some(PushGuard::Sync(TARGET)),
      Arc::new(FixedClock),
      |_| -> Option<()> { panic!("sync push POST was handed off") },
    )
    .await
    .unwrap_err();
  assert_eq!(error.to_string(), "push log is unavailable");
}

const TARGET: Id = [11; 32];
const DEVICE: Id = [12; 32];
const SECRET: &[u8] = b"synthetic unwrapped server share kept out of SQLite";
const NONCE: &[u8] = b"synthetic secret nonce never written in plaintext";
const MASTER: &[u8; 32] = b"rime synthetic master key marker";
const PURPOSE: &str = "test-purpose";
const NOW: u64 = 1_790_000_000;

pub(super) struct Files(PathBuf);

impl Database {
  fn open(directory: &Path, master_key: &Path) -> Result<Self> {
    Self::open_with_job_protocol(directory, master_key, JobProtocol::Legacy, 300, &FixedClock)
  }
}

impl Files {
  pub(super) fn new() -> Self {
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
  pub(super) fn backup(&self) -> PathBuf {
    self.0.join("backup.db")
  }
  pub(super) fn open(&self) -> Database {
    Database::open(&self.directory(), &self.key()).unwrap()
  }

  pub(super) fn restore(&self) {
    let directory = self.directory();
    for suffix in ["main.db-wal", "main.db-shm"] {
      let path = directory.join(suffix);
      if path.exists() {
        fs::remove_file(path).unwrap();
      }
    }
    fs::copy(self.backup(), directory.join("main.db")).unwrap();
  }

  pub(super) fn save_transfer_request(&self, path: &str, auth: &str) {
    fs::write(
      self.0.join("complete-request.json"),
      serde_json::to_vec(&(path, auth)).unwrap(),
    )
    .unwrap();
  }

  pub(super) fn crash(&self, stage: &str, arg: Option<&str>) {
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
  let stage = std::env::var("RIME_TEST_STAGE").unwrap();
  let argument = std::env::var("RIME_TEST_ARGUMENT").ok();
  if argument.as_deref() == Some("transfer") {
    tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .unwrap()
      .block_on(crash_transfer_via_http(root));
    panic!("transfer returned before reaching checkpoint {stage}");
  }
  let log = argument.as_deref() == Some("log");
  let protocol = if log || stage == "job_binding_intent_committed" {
    JobProtocol::Shared
  } else {
    JobProtocol::Legacy
  };
  let mut db = Database::open_with_job_protocol(
    &root.join("data"),
    &root.join("master.key"),
    protocol,
    300,
    &FixedClock,
  )
  .unwrap();
  db.checkpoint = stop_at_checkpoint;
  if stage.starts_with("key_") {
    with_key_checkpoint(
      |stage| {
        stop_at_checkpoint(stage);
        Ok(())
      },
      || db.rotate_keys(&FixedClock),
    )
    .unwrap();
  } else if stage.starts_with("restore_") {
    assert!(db.confirm_restore(NOW).unwrap());
  } else if stage == "job_binding_intent_committed" {
    jobs::crash_after_binding_intent(&mut db);
  } else if stage == "job_claim_local_committed" {
    jobs::crash_in_claim(&mut db);
  } else if stage == "job_t1" {
    let id = Hex32::try_from(argument.unwrap()).unwrap().to_bytes();
    jobs::crash_after_job_t1(&mut db, id);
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
  } else if log {
    db.tracked(&[update(TARGET, CounterKind::LogHead, 1, b"head")], |_| {
      Ok(())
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

async fn crash_transfer_via_http(root: &Path) {
  use axum::{body::Body, http::Request};
  use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
  use p256::elliptic_curve::sec1::ToEncodedPoint as _;
  use tower::ServiceExt as _;

  let store = Store::open(&root.join("data"), &root.join("master.key")).unwrap();
  store
    .run(|db| {
      db.checkpoint = stop_at_checkpoint;
      Ok(())
    })
    .await
    .unwrap();
  let key = p256::SecretKey::from_slice(&[1; 32]).unwrap();
  let vapid = URL_SAFE_NO_PAD.encode(key.public_key().to_encoded_point(false).as_bytes());
  let app = crate::api::Api::new(
    store,
    Arc::new(FixedClock),
    "https://rime.example".into(),
    Registration::Open,
    vapid,
    "wss://rime.example/relay".into(),
  )
  .unwrap()
  .attach(crate::router());
  let (path, auth): (String, String) =
    serde_json::from_slice(&fs::read(root.join("complete-request.json")).unwrap()).unwrap();
  let request = Request::post(path)
    .header("authorization", auth)
    .body(Body::empty())
    .unwrap();
  let response = app.oneshot(request).await.unwrap();
  panic!(
    "transfer did not block at checkpoint, response status {}",
    response.status()
  );
}

fn stop_at_checkpoint(stage: &str) {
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
}

#[test]
fn dropping_directory_lock_releases_it_even_if_another_descriptor_is_alive() {
  let files = Files::new();
  let path = files.0.join("rime.lock");
  let lock = File::create_new(&path).unwrap();
  lock.try_lock().unwrap();
  // A duplicated descriptor shares the open file description, as it would
  // if another test's child had forked and had yet to exec.
  let inherited = lock.try_clone().unwrap();
  let guard = DirectoryLock(lock);
  let next = OpenOptions::new().write(true).open(path).unwrap();
  assert!(next.try_lock().is_err());
  drop(guard);
  next.try_lock().unwrap();
  drop(inherited);
}

#[test]
fn sqlite_migrations_restart_and_retry_transactionally() {
  let files = Files::new();
  let main_migrations = u64::try_from(MAIN_MIGRATIONS.len()).unwrap();
  let local_migrations = u64::try_from(LOCAL_MIGRATIONS.len()).unwrap();
  {
    let db = files.open();
    for (connection, migrations) in [(&db.main, main_migrations), (&db.local, local_migrations)] {
      let journal: String = connection
        .pragma_query_value(None, "journal_mode", |r| r.get(0))
        .unwrap();
      let sync: u32 = connection
        .pragma_query_value(None, "synchronous", |r| r.get(0))
        .unwrap();
      assert_eq!((journal.as_str(), sync), ("wal", 2));
      assert_eq!(count(connection, "schema_migrations"), migrations);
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
  assert_eq!(count(&db.main, "schema_migrations"), main_migrations);
  migrate(&mut db.main, &[(3, "CREATE TABLE partial (foo INTEGER);")]).unwrap();
  migrate(
    &mut db.main,
    &[
      (2, "CREATE TABLE lower_number (foo INTEGER);"),
      (3, "WRONG;"),
    ],
  )
  .unwrap();
  assert_eq!(count(&db.main, "schema_migrations"), main_migrations + 2);
  let id = db.id;
  drop(db);
  assert_eq!(files.open().id, id);
}

#[test]
fn job_and_push_migrations_coexist_on_fresh_and_existing_databases() {
  for previous in [None, Some(401), Some(500)] {
    let files = Files::new();
    let path = files.0.join("migration.db");
    if let Some(previous) = previous {
      let mut db = Connection::open(&path).unwrap();
      db.pragma_update(None, "foreign_keys", true).unwrap();
      let applied = MAIN_MIGRATIONS
        .iter()
        .copied()
        .filter(|(number, _)| *number < 401 || *number == previous)
        .collect::<Vec<_>>();
      migrate(&mut db, &applied).unwrap();
      db.execute("INSERT INTO accounts (id) VALUES (?1)", [TARGET])
        .unwrap();
      db.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
         VALUES (?1, ?2, 'active device', ?3, 0, 'active')",
        params![DEVICE, TARGET, NOW],
      )
      .unwrap();
      if previous == 401 {
        db.execute(
          "INSERT INTO jobs (id, account_id, signer_key, client_key, outbound_device, deadline,
           state, fence, lease_id, device_key, signer_pair, lease_expires_at, client_generation, sync_head)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'leased', 1, ?7, ?5, ?8, ?6, 0, 0)",
          params![[21u8; 32], TARGET, [22u8; 32], [23u8; 32], DEVICE, NOW + 30, [24u8; 32], [25u8; 32]],
        ).unwrap();
        db.execute(
          "INSERT INTO job_ecdh_replies VALUES (?1, 'response', X'CAFE')",
          [[24u8; 32]],
        )
        .unwrap();
      } else {
        db.execute(
          "INSERT INTO push_deliveries VALUES ('devices', ?1, 1, ?2, ?3, ?3)",
          params![TARGET, DEVICE, NOW],
        )
        .unwrap();
      }
    }

    let mut db = Connection::open(&path).unwrap();
    db.pragma_update(None, "foreign_keys", true).unwrap();
    migrate(&mut db, MAIN_MIGRATIONS).unwrap();
    migrate(&mut db, MAIN_MIGRATIONS).unwrap();
    let tables = db
      .prepare(
        "SELECT name FROM sqlite_schema
       WHERE name IN ('job_ecdh_replies', 'push_deliveries') ORDER BY name",
      )
      .unwrap()
      .query_map([], |row| row.get::<_, String>(0))
      .unwrap()
      .collect::<rusqlite::Result<Vec<_>>>()
      .unwrap();
    assert_eq!(tables, ["job_ecdh_replies", "push_deliveries"]);
    assert_eq!(
      count(&db, "job_ecdh_replies"),
      u64::from(previous == Some(401))
    );
    assert_eq!(
      count(&db, "push_deliveries"),
      u64::from(previous == Some(500))
    );
    assert_eq!(count(&db, "push_sources"), 0);
    assert_eq!(
      count(&db, "schema_migrations"),
      u64::try_from(MAIN_MIGRATIONS.len()).unwrap()
    );
  }
}

#[test]
fn job_migration_0600_preserves_signing_round_and_push_attempt() {
  let mut db = Connection::open_in_memory().unwrap();
  db.pragma_update(None, "foreign_keys", true).unwrap();
  let previous = MAIN_MIGRATIONS.partition_point(|(number, _)| *number < 600);
  migrate(&mut db, &MAIN_MIGRATIONS[..previous]).unwrap();
  let job = [21_u8; 32];
  let lease = [24_u8; 32];
  let nonce = [26_u8; 32];
  let message = [27_u8; 32];
  let body_hash = [28_u8; 32];
  db.execute("INSERT INTO accounts (id) VALUES (?1)", [TARGET])
    .unwrap();
  db.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, 'active device', ?3, 0, 'active')",
    params![DEVICE, TARGET, NOW],
  )
  .unwrap();
  db.execute(
    "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, state, fence,
     lease_id, device_key, signer_pair, user_pair, lease_expires_at, client_generation, sync_head)
     VALUES (?1, ?2, ?3, ?4, X'7B7D', ?5, 'leased', 1, ?6, ?7, ?8, ?9, ?10, 0, 0)",
    params![
      job,
      TARGET,
      [22_u8; 32],
      [23_u8; 32],
      NOW + 120,
      lease,
      DEVICE,
      [25_u8; 32],
      [29_u8; 32],
      NOW + 30
    ],
  )
  .unwrap();
  db.execute(
    "INSERT INTO nonce_refs VALUES (?1, 'fixture signing round', ?2, 1)",
    params![lease, nonce],
  )
  .unwrap();
  db.execute(
    "INSERT INTO job_signing_rounds VALUES (?1, 'response', ?2, X'CAFE', ?3, ?4)",
    params![lease, nonce, message, body_hash],
  )
  .unwrap();
  db.execute(
    "INSERT INTO job_push_attempts VALUES (?1, ?2, ?3)",
    params![job, DEVICE, NOW],
  )
  .unwrap();

  let assert_rows = |db: &Connection| {
    assert_eq!(db.query_row(
      "SELECT nonce_id, commitment, message_id, request_hash, consumed FROM job_signing_rounds
       JOIN nonce_refs USING (nonce_id) WHERE lease_id = ?1 AND job_signing_rounds.purpose = 'response'",
      [lease], |row| Ok((row.get::<_, Id>(0)?, row.get::<_, Vec<u8>>(1)?,
        row.get::<_, Id>(2)?, row.get::<_, Id>(3)?, row.get::<_, bool>(4)?)),
    ).unwrap(), (nonce, vec![0xca, 0xfe], message, body_hash, true));
    assert_eq!(
      db.query_row(
        "SELECT sent_at FROM job_push_attempts WHERE job_id = ?1 AND device_key = ?2",
        params![job, DEVICE],
        |row| row.get::<_, u64>(0),
      )
      .unwrap(),
      NOW
    );
    assert!(
      db.prepare("PRAGMA foreign_key_check")
        .unwrap()
        .query([])
        .unwrap()
        .next()
        .unwrap()
        .is_none()
    );
  };
  assert_rows(&db);
  let before_authorization_ids = MAIN_MIGRATIONS.partition_point(|(number, _)| *number < 602);
  migrate(&mut db, &MAIN_MIGRATIONS[..before_authorization_ids]).unwrap();
  assert_rows(&db);
  db.execute(
    "INSERT INTO job_authorizations VALUES (?1, ?2, 0, zeroblob(32), 1, ?3)",
    params![job, lease, NOW + 8],
  )
  .unwrap();
  migrate(&mut db, MAIN_MIGRATIONS).unwrap();
  assert_eq!(count(&db, "job_authorizations"), 0);
  assert_rows(&db);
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
fn an_interrupted_permission_log_write_is_settled_unless_a_restore_could_have_undone_it() {
  let log = Scope {
    subject: TARGET,
    kind: CounterKind::LogHead,
  };
  let open = |files: &Files| {
    Database::open_with_job_protocol(
      &files.directory(),
      &files.key(),
      JobProtocol::Shared,
      300,
      &FixedClock,
    )
    .unwrap()
  };
  for (stage, committed) in [
    ("intent_committed", false),
    ("before_main_commit", false),
    ("main_committed", true),
  ] {
    let files = Files::new();
    open(&files).backup(&files.backup(), NOW).unwrap();
    files.crash(stage, Some("log"));
    let db = open(&files);
    assert!(!db.scopes_closed(&[log]).unwrap());
    assert_eq!(count(&db.local, "intent"), 0);
    assert_eq!(count(&db.local, "shared_log_intents"), 0);
    assert_eq!(sequence(&db.main).unwrap(), i64::from(committed));
  }

  let files = Files::new();
  open(&files).backup(&files.backup(), NOW).unwrap();
  files.restore();
  assert!(open(&files).confirm_restore(NOW).unwrap());
  files.crash("intent_committed", Some("log"));
  // This intent carries the mark of the restore before it, so it is settled.
  let db = open(&files);
  assert_eq!(count(&db.local, "intent"), 0);
  assert_eq!(count(&db.local, "intent_restore_marks"), 0);
  drop(db);
  files.crash("intent_committed", Some("log"));
  // Without the mark it may be older than the restore.
  Connection::open(files.directory().join("local.db"))
    .unwrap()
    .execute("DELETE FROM intent_restore_marks", [])
    .unwrap();
  let db = open(&files);
  assert_eq!(count(&db.local, "intent"), 1);
  assert!(db.scopes_closed(&[log]).unwrap());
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
    assert!(db.confirm_restore(NOW).unwrap());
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
  assert!(db.confirm_restore(NOW).unwrap());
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
  assert!(db.confirm_restore(NOW).unwrap());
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
    assert!(db.confirm_restore(NOW).unwrap());
    assert!(!db.confirm_restore(NOW).unwrap());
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
    assert!(db.confirm_restore(NOW).unwrap());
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
  assert!(db.confirm_restore(NOW).unwrap());
  assert!(!db.consume_auth(DEVICE, nonce, NOW + 60, NOW).unwrap());
  drop(db);
  assert_eq!(count(&files.open().main, "tombstones"), 1);
}

#[test]
fn nonce_consumption_is_durable_at_both_commit_boundaries() {
  for stage in [
    "before_nonce_commit",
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
    let local = Connection::open(files.directory().join("local.db")).unwrap();
    let main = Connection::open(files.directory().join("main.db")).unwrap();
    let consumed = main
      .query_row("SELECT consumed FROM nonce_refs", [], |row| {
        row.get::<_, bool>(0)
      })
      .unwrap();
    assert_eq!(consumed, stage == "nonce_main_committed");
    if stage == "before_nonce_commit" {
      assert_eq!(
        local
          .query_row("SELECT burning FROM secret_nonces", [], |row| row
            .get::<_, i64>(0))
          .unwrap(),
        0
      );
    } else {
      assert_eq!(count(&local, "secret_nonces"), 0);
    }
    drop((local, main));
    let mut db = files.open();
    let epoch = db.nonce_epoch().unwrap();
    assert!(epoch.is_some());
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(epoch))
        .is_err()
    );
    drop(db);
    files.restore();
    let mut db = files.open();
    assert!(db.confirm_restore(NOW).unwrap());
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None))
        .is_err()
    );
    let epoch = db.nonce_epoch().unwrap();
    assert!(
      db.consume_nonce(&TARGET, PURPOSE, &id, &guard(epoch))
        .is_err()
    );
  }
}

#[test]
fn dual_nonce_write_failure_closes_attempt_before_retry_and_after_restart() {
  for restart in [false, true] {
    let files = Files::new();
    let mut db = files.open();
    let initial = guard(db.nonce_epoch().unwrap());
    let id = db.issue_nonce(&TARGET, PURPOSE, &initial, NONCE).unwrap();
    db.local
      .execute_batch(
        "CREATE TRIGGER fail_burn BEFORE DELETE ON secret_nonces
       BEGIN SELECT RAISE(ABORT, 'synthetic local failure'); END;",
      )
      .unwrap();
    db.main
      .execute_batch(
        "CREATE TRIGGER fail_consumed BEFORE UPDATE OF consumed ON nonce_refs
       BEGIN SELECT RAISE(ABORT, 'synthetic main failure'); END;
       CREATE TRIGGER fail_reset BEFORE DELETE ON nonce_refs
       BEGIN SELECT RAISE(ABORT, 'synthetic reset failure'); END;",
      )
      .unwrap();

    assert!(db.consume_nonce(&TARGET, PURPOSE, &id, &initial).is_err());
    assert!(db.consume_nonce(&TARGET, PURPOSE, &id, &initial).is_err());
    for (connection, sql) in [
      (&db.local, "SELECT burning FROM secret_nonces"),
      (&db.main, "SELECT consumed FROM nonce_refs"),
    ] {
      assert_eq!(
        connection
          .query_row(sql, [], |r| r.get::<_, i64>(0))
          .unwrap(),
        0
      );
    }

    // Remove the failures without any successful T1 or epoch reset in the interim.
    db.local.execute_batch("DROP TRIGGER fail_burn;").unwrap();
    db.main
      .execute_batch("DROP TRIGGER fail_consumed; DROP TRIGGER fail_reset;")
      .unwrap();
    if restart {
      drop(db);
      db = files.open();
    }
    assert!(db.consume_nonce(&TARGET, PURPOSE, &id, &initial).is_err());
    let current = guard(db.nonce_epoch().unwrap());
    assert_ne!(current.epoch, initial.epoch);
    assert!(db.consume_nonce(&TARGET, PURPOSE, &id, &current).is_err());
    let fresh = db.issue_nonce(&TARGET, PURPOSE, &current, NONCE).unwrap();
    assert_ne!(fresh, id);
    assert_eq!(
      &*db
        .consume_nonce(&TARGET, PURPOSE, &fresh, &current)
        .unwrap(),
      NONCE
    );
  }
}

#[test]
fn nonce_whose_deletion_fails_is_never_released() {
  let files = Files::new();
  let mut db = files.open();
  let id = db
    .issue_nonce(&TARGET, PURPOSE, &guard(None), NONCE)
    .unwrap();
  db.local
    .execute_batch(
      "CREATE TRIGGER fail_burn BEFORE DELETE ON secret_nonces
       BEGIN SELECT RAISE(ABORT, 'synthetic local failure'); END;",
    )
    .unwrap();
  let consume = |db: &mut Database| db.consume_nonce(&TARGET, PURPOSE, &id, &guard(None));
  assert!(consume(&mut db).is_err());
  db.local.execute_batch("DROP TRIGGER fail_burn;").unwrap();
  // The envelope is still there, but main.db recorded the attempt.
  assert_eq!(count(&db.local, "secret_nonces"), 1);
  assert!(consume(&mut db).is_err());
  drop(db);
  let mut db = files.open();
  assert_eq!(count(&db.local, "secret_nonces"), 0);
  assert!(consume(&mut db).is_err());
}

#[test]
fn nonce_writer_migration_closes_attempts_without_a_shutdown_record() {
  let files = Files::new();
  let id = files
    .open()
    .issue_nonce(&TARGET, PURPOSE, &guard(None), NONCE)
    .unwrap();
  // Reconstruct the previous local schema with a still-unconsumed attempt.
  let local = Connection::open(files.directory().join("local.db")).unwrap();
  local
    .execute_batch(
      "ALTER TABLE ratchet DROP COLUMN nonce_writer_open;
     DELETE FROM schema_migrations WHERE number = 2;",
    )
    .unwrap();
  drop(local);
  let mut db = files.open();
  let current = guard(db.nonce_epoch().unwrap());
  assert!(current.epoch.is_some());
  assert!(db.consume_nonce(&TARGET, PURPOSE, &id, &current).is_err());
  assert_eq!(
    count(&db.local, "schema_migrations"),
    LOCAL_MIGRATIONS.len() as u64
  );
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
    assert!(db.confirm_restore(NOW).unwrap());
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
  assert!(db.confirm_restore(NOW).unwrap());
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
    assert!(
      store
        .consume_nonce(TARGET, PURPOSE.into(), id, guard(None))
        .await
        .is_err()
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

#[test]
fn key_rotation_rewraps_a_nonce_preserved_across_clean_shutdown() {
  let files = Files::new();
  let id = files
    .open()
    .issue_nonce(&TARGET, PURPOSE, &guard(None), NONCE)
    .unwrap();
  let mut db = files.open();
  db.rotate_keys(&FixedClock).unwrap();
  let envelope: Vec<u8> = db
    .local
    .query_row("SELECT envelope FROM secret_nonces", [], |r| r.get(0))
    .unwrap();
  assert_eq!(envelope_version(&envelope).unwrap(), 2);
  assert_eq!(
    &*db
      .consume_nonce(&TARGET, PURPOSE, &id, &guard(None))
      .unwrap(),
    NONCE
  );
}

fn fail_key_parent_sync(stage: &str) -> std::io::Result<()> {
  if stage == "key_parent_sync" {
    return Err(std::io::Error::other("synthetic directory sync failure"));
  }
  Ok(())
}

#[tokio::test]
async fn key_rename_crash_requires_parent_sync_before_rotation_resumes() {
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
  drop(store);
  files.crash("key_ring_renamed", None);
  assert!(fs::metadata(files.key()).unwrap().len() > 32);
  let error = with_key_checkpoint(fail_key_parent_sync, || {
    Database::open(&files.directory(), &files.key())
  })
  .err()
  .unwrap();
  assert!(format!("{error:#}").contains("synthetic directory sync failure"));
  let mut db = files.open();
  let current_envelope_version = |db: &Database| {
    let envelope: Vec<u8> = db
      .main
      .query_row("SELECT envelope FROM sealed_records", [], |r| r.get(0))
      .unwrap();
    envelope_version(&envelope).unwrap()
  };
  assert_eq!(current_envelope_version(&db), 1);
  assert_eq!(db.keys.current(), 2);
  assert!(db.keys.rotation_pending());
  db.rotate_keys(&FixedClock).unwrap();
  assert_eq!(current_envelope_version(&db), 2);
}

#[test]
fn key_parent_sync_failure_blocks_key_adoption_and_restart() {
  let files = Files::new();
  let mut db = files.open();
  assert!(with_key_checkpoint(fail_key_parent_sync, || db.rotate_keys(&FixedClock)).is_err());
  assert_eq!(db.keys.current(), 1);
  assert!(fs::metadata(files.key()).unwrap().len() > 32);
  drop(db);
  assert!(
    with_key_checkpoint(fail_key_parent_sync, || Database::open(
      &files.directory(),
      &files.key()
    ))
    .is_err()
  );
  let mut db = files.open();
  assert_eq!(db.keys.current(), 2);
  assert!(db.keys.rotation_pending());
  db.rotate_keys(&FixedClock).unwrap();
  assert!(!db.keys.rotation_pending());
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
