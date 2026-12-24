use rime_api::{LeaseRef, PushMessage};
use rime_core::Zeroizing;
use std::time::Instant;

use super::*;
use crate::store::jobs::{
  ApprovalPush, ClaimPairs, Completion, JobAccess, JobError, OutboundJobInput, OutboxEntry,
  SignIntent, SignPurpose,
};

const JOB: Id = [70; 32];
const LEASE: Id = [71; 32];
const PAIR: Id = [72; 32];
const SIGNER: Id = [73; 32];
const CLIENT: Id = [74; 32];

fn fixture(db: &Database) {
  db.main
    .execute("INSERT INTO accounts VALUES (?1)", [TARGET])
    .unwrap();
  db.main
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, 'fixture', ?3, 1, 'active')",
      params![DEVICE, TARGET, NOW],
    )
    .unwrap();
  db.main
    .execute(
      "INSERT INTO account_keys (account_id, purpose, public_key) VALUES (?1, 'signer', ?2)",
      params![TARGET, SIGNER],
    )
    .unwrap();
  db.main
    .execute(
      "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
      expires_at, list_version, pair_id, ticket)
     VALUES (?1, ?2, ?3, ?3, 'signer', 'dkg', 'active', ?4, 1, ?1, X'')",
      params![PAIR, TARGET, DEVICE, NOW + 120],
    )
    .unwrap();
}

fn fixture_round(db: &mut Database) -> Id {
  fixture_queued(db);
  lease_round(db)
}

/// Leases the queued job of the fixture. A start ends every lease, so a crashing child takes its own.
fn lease_round(db: &mut Database) -> Id {
  db.main
    .execute(
      "UPDATE jobs SET state = 'leased', fence = 1, lease_id = ?1, device_key = ?2,
       signer_pair = ?3, lease_expires_at = ?4, client_generation = 0, sync_head = 0,
       next_push_at = NULL WHERE id = ?5",
      params![LEASE, DEVICE, PAIR, NOW + 30, JOB],
    )
    .unwrap();
  db.offer_job_nonce(&access(), SignPurpose::Response, vec![5], NONCE, NOW)
    .unwrap()
    .nonce_id
}

pub(super) fn crash_after_binding_intent(db: &mut Database) {
  lease_round(db);
  db.bind_job_request(&access(), [10; 32], [11; 32], NOW)
    .unwrap();
}

/// Leaves a shared job whose binding intent has no write in the main database.
fn interrupted_binding(files: &Files) {
  let mut db = files.open();
  fixture_round(&mut db);
  db.main
    .execute(
      "UPDATE jobs SET outbound_device = NULL, shared = 1, request = X'7b7d' WHERE id = ?1",
      [JOB],
    )
    .unwrap();
  db.backup(&files.backup(), NOW).unwrap();
  drop(db);
  files.crash("job_binding_intent_committed", None);
}

fn open_shared(files: &Files) -> Database {
  Database::open_with_job_protocol(
    &files.directory(),
    &files.key(),
    JobProtocol::Shared,
    300,
    &FixedClock,
  )
  .unwrap()
}

fn unreconciled(db: &Database) -> Vec<(String, usize)> {
  let mut found = Vec::new();
  db.job_intent_diagnostics(|kind, ids| found.push((kind.to_owned(), ids.len())))
    .unwrap();
  found
}

fn job_state(db: &Database, job: Id) -> String {
  db.main
    .query_row("SELECT state FROM jobs WHERE id = ?1", [job], |row| {
      row.get(0)
    })
    .unwrap()
}

/// The same request under another event: a new job that binds the same key and digest.
fn bind_again(db: &mut Database) -> Result<rime_api::JobStepReply, JobError> {
  let follower = [77; 32];
  let lease = [78; 32];
  db.main
    .execute(
      "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, state, shared,
      fence, lease_id, device_key, signer_pair, lease_expires_at, client_generation, sync_head)
     VALUES (?1, ?2, ?3, ?4, X'7b7d', ?5, 'leased', 1, 1, ?6, ?7, ?8, ?9, 0, 0)",
      params![
        follower,
        TARGET,
        SIGNER,
        CLIENT,
        NOW + 120,
        lease,
        DEVICE,
        PAIR,
        NOW + 10
      ],
    )
    .unwrap();
  let mut other = access();
  other.job = follower;
  other.lease.lease_id = Hex32::from_bytes(&lease);
  db.bind_job_request(&other, [10; 32], [11; 32], NOW)
}

#[test]
fn interrupted_binding_latches_legacy_and_closes_its_job_without_an_answer() {
  let files = Files::new();
  interrupted_binding(&files);
  let error = Database::open(&files.directory(), &files.key())
    .err()
    .unwrap();
  assert!(error.to_string().contains("shared state exists"));
  let mut db = open_shared(&files);
  assert_eq!(count(&db.main, "job_request_bindings"), 1);
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 0), ("terminal".into(), 0)]
  );
  assert_eq!(job_state(&db, JOB), "cancelled");
  // The same request again belongs to the closed job, and has no response to replay.
  assert_eq!(
    bind_again(&mut db).unwrap(),
    rime_api::JobStepReply::RequestBound {
      owner_job_id: Hex32::from_bytes(&JOB),
      replay_event_id: None,
    }
  );
  assert_eq!(job_state(&db, [77; 32]), "cancelled");
  assert_eq!(count(&db.main, "job_outbox"), 0);
  // It is settled once.
  let choices = sequence(&db.main).unwrap();
  drop(db);
  assert_eq!(sequence(&open_shared(&files).main).unwrap(), choices);
}

/// Binds the job of the fixture while the main database refuses the row, and ends the job by its
/// deadline before the storage is checked again.
fn ended_before_its_binding_was_settled(files: &Files) -> Database {
  let mut db = files.open();
  fixture_round(&mut db);
  db.main
    .execute_batch(
      "UPDATE jobs SET outbound_device = NULL, shared = 1, request = X'7b7d';
       CREATE TEMP TRIGGER full BEFORE INSERT ON job_request_bindings
         BEGIN SELECT RAISE(ABORT, 'full'); END;",
    )
    .unwrap();
  assert!(
    db.bind_job_request(&access(), [10; 32], [11; 32], NOW)
      .is_err()
  );
  db.main.execute_batch("DROP TRIGGER full").unwrap();
  db.maintain_jobs(NOW + 121).unwrap();
  assert_eq!(job_state(&db, JOB), "expired");
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 1), ("terminal".into(), 0)]
  );
  db
}

#[test]
fn a_job_that_ended_before_its_binding_was_settled_leaves_nothing_open() {
  // The job row is there, or was removed long after its end. The server settles while it runs, or
  // when it starts, as after an update from a version that left such rows.
  for (pruned, restart) in [(false, false), (false, true), (true, true)] {
    let files = Files::new();
    let mut db = ended_before_its_binding_was_settled(&files);
    if pruned {
      db.main
        .execute("DELETE FROM jobs WHERE id = ?1", [JOB])
        .unwrap();
    }
    if restart {
      drop(db);
      db = open_shared(&files);
    } else {
      assert_eq!(db.close_unfinished_jobs(NOW + 122).unwrap().len(), 1);
    }
    assert_eq!(
      unreconciled(&db),
      [("binding".into(), 0), ("terminal".into(), 0)]
    );
    // The job keeps its one end, and its request cannot be answered by another job.
    assert_eq!(count(&db.main, "job_terminal_choices"), 1);
    assert_eq!(count(&db.local, "job_terminal_intents"), 1);
    assert!(pruned || job_state(&db, JOB) == "expired");
    assert_eq!(
      bind_again(&mut db).unwrap(),
      rime_api::JobStepReply::RequestBound {
        owner_job_id: Hex32::from_bytes(&JOB),
        replay_event_id: None,
      }
    );
    assert_eq!(count(&db.main, "job_outbox"), 0);
    assert_eq!(db.close_unfinished_jobs(NOW + 122).unwrap().len(), 0);
  }
}

#[test]
fn a_job_with_a_committed_answer_is_not_touched() {
  // With the job row, and with only the terminal intent that names the answer.
  for pruned in [false, true] {
    let files = Files::new();
    let mut db = ended_before_its_binding_was_settled(&files);
    let answer = "state = 'expired_with_response', response_fence = 1";
    db.local
      .execute_batch(&format!(
        "UPDATE job_terminal_intents SET {answer}, event_id = zeroblob(32)"
      ))
      .unwrap();
    db.main
      .execute_batch(&if pruned {
        "DELETE FROM jobs".to_owned()
      } else {
        format!("UPDATE jobs SET {answer}, response_id = zeroblob(32)")
      })
      .unwrap();
    let before = sequence(&db.main).unwrap();
    assert_eq!(db.close_unfinished_jobs(NOW + 122).unwrap().len(), 0);
    assert_eq!(sequence(&db.main).unwrap(), before);
    assert_eq!(count(&db.main, "job_request_bindings"), 0);
    assert!(pruned || job_state(&db, JOB) == "expired_with_response");
    // The answer itself agrees in both databases; only the contradiction is still reported.
    assert_eq!(
      unreconciled(&db),
      [("binding".into(), 1), ("terminal".into(), 0)]
    );
  }
}

/// Binds the job of the fixture, and prepares the answer it gets when nobody approves in time.
fn waiting_for_approval(db: &mut Database) {
  use nostr::prelude::*;
  let keys = Keys::generate();
  let event = EventBuilder::new(Kind::NostrConnect, "answer")
    .tag(Tag::public_key(PublicKey::from_byte_array(CLIENT)))
    .custom_created_at(Timestamp::from_secs(NOW))
    .finalize(&keys)
    .unwrap();
  let event = serde_json::to_value(event).unwrap();
  let request = serde_json::json!({ "event": event, "relays": ["wss://relay.example/"] });
  fixture_round(db);
  let signer = keys.public_key().to_bytes();
  db.main
    .execute("UPDATE account_keys SET public_key = ?1", [signer])
    .unwrap();
  db.main
    .execute(
      "UPDATE jobs SET outbound_device = NULL, shared = 1, signer_key = ?1, request = ?2",
      params![signer, serde_json::to_vec(&request).unwrap()],
    )
    .unwrap();
  db.bind_job_request(&access(), [10; 32], [11; 32], NOW)
    .unwrap();
  db.main
    .execute(
      "INSERT INTO job_approval_waits (job_id, lease_id, fence, device_key, started_at, body_hash, event)
       VALUES (?1, ?2, 1, ?3, ?4, X'', ?5)",
      params![JOB, LEASE, DEVICE, NOW, serde_json::to_vec(&event).unwrap()],
    )
    .unwrap();
  db.main
    .execute("UPDATE jobs SET approval_deadline = deadline", [])
    .unwrap();
}

fn shared_store(files: &Files) -> Store {
  Store::open_with_job_protocol(&files.directory(), &files.key(), JobProtocol::Shared, 300).unwrap()
}

/// `local.db` takes an intent, but not the confirmation that the main database has the write.
async fn refuse_confirmations(store: &Store, refuse: bool) {
  store
    .run(move |db| {
      Ok(db.local.execute_batch(if refuse {
        "CREATE TEMP TRIGGER full BEFORE UPDATE ON ratchet
           BEGIN SELECT RAISE(ABORT, 'full'); END;"
      } else {
        "DROP TRIGGER full"
      })?)
    })
    .await
    .unwrap();
}

#[test]
fn a_stored_session_change_counts_although_the_local_confirmation_fails() {
  use crate::ports::KnownClients as _;
  use rime_api::{SessionBegin, SessionEnd, SessionUpdate};
  for logout in [false, true] {
    let files = Files::new();
    let mut db = files.open();
    waiting_for_approval(&mut db);
    let (signer, event): (Id, Vec<u8>) = db
      .main
      .query_row(
        "SELECT signer_key, event FROM jobs JOIN job_approval_waits ON job_id = id",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
      )
      .unwrap();
    if logout {
      db.main
        .execute(
          "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, 'known', NULL, ?3, ?4)",
          params![signer, CLIENT, DEVICE, NOW],
        )
        .unwrap();
      db.load_session_snapshot().unwrap();
    }
    let known = |db: &Database| {
      db.known.is_known(
        &nostr::prelude::PublicKey::from_byte_array(signer),
        &nostr::prelude::PublicKey::from_byte_array(CLIENT),
      )
    };
    assert_eq!(known(&db), logout);
    db.local
      .execute_batch(
        "CREATE TEMP TRIGGER full BEFORE UPDATE ON ratchet
           BEGIN SELECT RAISE(ABORT, 'full'); END;",
      )
      .unwrap();
    let completion = Completion {
      body_hash: [1; 32],
      event: serde_json::from_slice(&event).unwrap(),
      relays: Vec::new(),
      session: Some(SessionUpdate {
        relays: None,
        begin: (!logout).then_some(SessionBegin {
          client_generation: 0,
        }),
        end: logout.then_some(SessionEnd::Logout),
      }),
    };
    assert!(matches!(
      db.finish_leased_job(&access(), completion, NOW),
      Err(JobError::Storage(_))
    ));
    assert_eq!(job_state(&db, JOB), "completed");
    assert_eq!(known(&db), !logout);
  }
}

/// Leaves an answer in the main database that `local.db` has not confirmed.
async fn unconfirmed_answer(files: &Files) -> (Store, Arc<At>) {
  let mut db = files.open();
  waiting_for_approval(&mut db);
  drop(db);
  // Test-only raw copy, taken offline, of the main database before the answer.
  fs::copy(files.directory().join("main.db"), files.backup()).unwrap();
  let store = shared_store(files);
  let clock = Arc::new(At(NOW + 121));
  refuse_confirmations(&store, true).await;
  assert!(store.maintain_jobs(clock.clone()).await.is_err());
  store
    .run(|db| {
      assert_eq!(job_state(db, JOB), "expired_with_response");
      assert_eq!(count(&db.main, "job_outbox"), 1);
      Ok(())
    })
    .await
    .unwrap();
  (store, clock)
}

#[tokio::test]
async fn an_answer_leaves_only_after_the_local_confirmation_and_then_once() {
  let nothing: [OutboxEntry; 0] = [];
  for restart in [false, true] {
    let files = Files::new();
    let (mut store, clock) = unconfirmed_answer(&files).await;
    let hidden = async |store: &Store| {
      assert_eq!(
        store.take_job_outbox(16, clock.clone()).await.unwrap(),
        nothing
      );
      assert!(matches!(
        store.job_outcome(JOB, TARGET, DEVICE, clock.clone()).await,
        Err(JobError::Unavailable)
      ));
      assert!(matches!(
        store
          .replayed_job_completion(access(), [1; 32], clock.clone())
          .await,
        Err(JobError::Unavailable)
      ));
    };
    // The check cannot confirm it either, and the server says that it is in trouble.
    store.maintain_storage(clock.clone()).await.unwrap();
    assert!(!store.ready());
    hidden(&store).await;
    // The space comes back. The answer still waits for the confirmation.
    refuse_confirmations(&store, false).await;
    hidden(&store).await;
    if restart {
      drop(store);
      store = shared_store(&files);
    } else {
      // The next check of a failing server.
      store
        .run(|db| {
          db.settle_or_warn(NOW + 121);
          Ok(())
        })
        .await
        .unwrap();
    }
    assert_eq!(
      store
        .take_job_outbox(16, clock.clone())
        .await
        .unwrap()
        .len(),
      1
    );
    assert_eq!(
      store.take_job_outbox(16, clock.clone()).await.unwrap(),
      nothing
    );
    let outcome = store
      .job_outcome(JOB, TARGET, DEVICE, clock.clone())
      .await
      .unwrap();
    assert!(outcome.response_event_id.is_some());
  }
}

#[tokio::test]
async fn an_answer_that_left_is_never_forgotten_with_an_older_main_database() {
  let files = Files::new();
  let (store, clock) = unconfirmed_answer(&files).await;
  refuse_confirmations(&store, false).await;
  // The answer leaves as soon as the server lets it.
  for _ in 0..2 {
    if !store
      .take_job_outbox(16, clock.clone())
      .await
      .unwrap()
      .is_empty()
    {
      break;
    }
    store.maintain_storage(clock.clone()).await.unwrap();
  }
  drop(store);
  files.restore();
  let mut db = open_shared(&files);
  assert!(db.in_safe_mode());
  assert!(db.confirm_restore(NOW).unwrap());
  drop(db);
  let db = open_shared(&files);
  let (state, answered): (String, bool) = db
    .local
    .query_row(
      "SELECT state, event_id IS NOT NULL FROM job_terminal_intents",
      [],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap();
  assert_eq!((state.as_str(), answered), ("expired_with_response", true));
  assert_eq!(count(&db.main, "job_terminal_choices"), 0);
}

#[tokio::test]
async fn a_binding_is_confirmed_locally_before_a_retry_succeeds() {
  let files = Files::new();
  let store = shared_store(&files);
  store
    .run(|db| {
      fixture_round(db);
      db.main.execute(
        "UPDATE jobs SET outbound_device = NULL, shared = 1, request = X'7b7d'",
        [],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  let bind = async || {
    store
      .run(|db| Ok(db.bind_job_request(&access(), [10; 32], [11; 32], NOW)))
      .await
      .unwrap()
  };
  refuse_confirmations(&store, true).await;
  assert!(bind().await.is_err());
  refuse_confirmations(&store, false).await;
  assert!(matches!(bind().await, Err(JobError::Unavailable)));
  store.maintain_storage(Arc::new(FixedClock)).await.unwrap();
  assert!(bind().await.is_ok());
}

#[test]
fn an_interrupted_answer_is_closed_only_if_its_rows_prove_that_it_never_left() {
  // The change to local.db, the change to main.db, and how many jobs are settled.
  for (local, main, settled) in [
    ("", "", 1),
    // An older version wrote the intent. It could answer before local.db had confirmed that.
    ("DELETE FROM intent_restore_marks", "", 0),
    // The intents name another request, or the job belongs to another account.
    (
      "UPDATE job_terminal_intents SET request_key = zeroblob(32)",
      "",
      0,
    ),
    (
      "",
      "INSERT INTO accounts VALUES (zeroblob(32)); UPDATE jobs SET account_id = zeroblob(32)",
      0,
    ),
  ] {
    let files = Files::new();
    let mut db = files.open();
    waiting_for_approval(&mut db);
    db.main
      .execute_batch(
        "CREATE TEMP TRIGGER full BEFORE INSERT ON job_terminal_choices
           BEGIN SELECT RAISE(ABORT, 'full'); END;",
      )
      .unwrap();
    assert!(db.maintain_jobs(NOW + 121).is_err());
    db.main.execute_batch("DROP TRIGGER full").unwrap();
    db.local.execute_batch(local).unwrap();
    db.main.execute_batch(main).unwrap();
    assert_eq!(
      db.close_unfinished_jobs(NOW + 122).unwrap().len(),
      settled,
      "{local}{main}"
    );
    let state: String = db
      .local
      .query_row("SELECT state FROM job_terminal_intents", [], |row| {
        row.get(0)
      })
      .unwrap();
    assert_eq!(
      state,
      if settled == 1 {
        "cancelled"
      } else {
        "expired_with_response"
      }
    );
    assert_eq!(count(&db.main, "job_outbox"), 0);
  }
}

#[test]
fn a_restore_keeps_interrupted_jobs_and_permission_logs_closed() {
  let files = Files::new();
  interrupted_binding(&files);
  // This start closes the job. The restore then takes back what it wrote, and the log write is new.
  files.crash("intent_committed", Some("log"));
  files.restore();
  let mut db = open_shared(&files);
  assert!(db.confirm_restore(NOW).unwrap());
  drop(db);
  let mut db = open_shared(&files);
  let log = Scope {
    subject: TARGET,
    kind: CounterKind::LogHead,
  };
  assert!(!db.in_safe_mode());
  assert!(db.scopes_closed(&[log]).unwrap());
  assert_eq!(count(&db.local, "intent"), 1);
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 1), ("terminal".into(), 1)]
  );
  assert!(matches!(bind_again(&mut db), Err(JobError::Unavailable)));
}

#[test]
fn a_job_closed_by_a_log_repair_and_pruned_leaves_no_warning() {
  let files = Files::new();
  let mut db = files.open();
  fixture_round(&mut db);
  db.main
    .execute(
      "UPDATE jobs SET outbound_device = NULL, shared = 1, request = X'7b7d' WHERE id = ?1",
      [JOB],
    )
    .unwrap();
  db.bind_job_request(&access(), [10; 32], [11; 32], NOW)
    .unwrap();
  crate::store::jobs::close_repair_jobs(&db.main, TARGET, NOW).unwrap();
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 0), ("terminal".into(), 0)]
  );
  db.main
    .execute("DELETE FROM jobs WHERE id = ?1", [JOB])
    .unwrap();
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 1), ("terminal".into(), 0)]
  );
  assert_eq!(db.close_unfinished_jobs(NOW).unwrap().len(), 1);
  assert_eq!(
    unreconciled(&db),
    [("binding".into(), 0), ("terminal".into(), 0)]
  );
}

#[test]
fn job_intent_diagnostics_require_terminal_proof_and_accept_normal_row_retention() {
  let files = Files::new();
  let db = files.open();
  let operation = [33_u8; 32];
  db.local
    .execute(
      "INSERT INTO job_terminal_intents VALUES (?1, ?2, ?3, ?4, NULL, 'expired', NULL, NULL, ?5)",
      params![JOB, TARGET, SIGNER, CLIENT, operation],
    )
    .unwrap();
  let terminal_ids = || {
    let mut found = Vec::new();
    db.job_intent_diagnostics(|kind, ids| {
      if kind == "terminal" {
        found.extend_from_slice(ids);
      }
    })
    .unwrap();
    found
  };
  let expected = [Hex32::from_bytes(&JOB).as_str().to_owned()];
  assert_eq!(terminal_ids(), expected);
  db.main
    .execute(
      "INSERT INTO job_terminal_choices VALUES (?1, ?2)",
      params![JOB, operation],
    )
    .unwrap();
  assert_eq!(terminal_ids(), expected);
  db.main
    .execute("INSERT INTO applied_ops VALUES (?1, 1)", [operation])
    .unwrap();
  assert_eq!(terminal_ids(), [] as [String; 0]);
}

fn access() -> JobAccess {
  JobAccess {
    job: JOB,
    account: TARGET,
    device: DEVICE,
    lease: LeaseRef {
      lease_id: Hex32::from_bytes(&LEASE),
      fence: 1,
    },
  }
}

fn intent(round: Id) -> SignIntent {
  SignIntent {
    purpose: SignPurpose::Response,
    round,
    event: [75; 32],
    body_hash: [76; 32],
  }
}

struct At(u64);

impl Clock for At {
  fn now(&self) -> u64 {
    self.0
  }
}

const OTHER: Id = [13; 32];

async fn lease_for_push_test(store: &Store, owner: Id, expires: u64) {
  store.run(move |db| {
    db.main.execute(
      "UPDATE jobs SET state = 'leased', fence = 1, lease_id = ?1, device_key = ?2,
       signer_pair = ?3, lease_expires_at = ?4, client_generation = 0, sync_head = 0, next_push_at = NULL
       WHERE id = ?5",
      params![LEASE, owner, PAIR, expires, JOB],
    )?;
    Ok(())
  }).await.unwrap();
}

#[tokio::test]
async fn release_expiry_and_effective_revocation_requeue_push_with_device_cooldowns() {
  let files = Files::new();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  store
    .run(|db| {
      fixture(db);
      db.main.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
       VALUES (?1, ?2, 'other browser', ?3, 0, 'active')",
        params![OTHER, TARGET, NOW],
      )?;
      for key in [DEVICE, OTHER] {
        db.main
          .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [key])?;
        db.main.execute(
          "INSERT INTO sealed_records VALUES (?1, 'device-push', X'')",
          [key],
        )?;
      }
      db.main.execute(
        "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, next_push_at)
       VALUES (?1, ?2, ?3, ?4, X'', ?5, ?6)",
        params![JOB, TARGET, SIGNER, CLIENT, NOW + 120, NOW],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  let take = |offset| store.take_job_pushes(16, Arc::new(At(NOW + offset)));
  assert_eq!(take(0).await.unwrap().len(), 2);
  lease_for_push_test(&store, DEVICE, NOW + 30).await;
  store
    .release_job(access(), Arc::new(At(NOW + 1)))
    .await
    .unwrap();
  assert_eq!(take(14).await.unwrap(), []);
  assert_eq!(take(15).await.unwrap().len(), 2);

  lease_for_push_test(&store, DEVICE, NOW + 31).await;
  assert_eq!(take(30).await.unwrap(), []);
  store.maintain_jobs(Arc::new(At(NOW + 31))).await.unwrap();
  assert_eq!(take(31).await.unwrap().len(), 2);

  lease_for_push_test(&store, OTHER, NOW + 100).await;
  store
    .run(|db| {
      db.main.execute(
        "UPDATE devices SET state = 'revocation_pending', revocation_at = ?1 WHERE device_key = ?2",
        params![NOW + 46, OTHER],
      )?;
      db.main.execute(
        "DELETE FROM sealed_records WHERE id = ?1 AND purpose = 'device-push'",
        [OTHER],
      )?;
      db.maintain_enrollment_state(NOW + 46)?;
      Ok(())
    })
    .await
    .unwrap();
  assert_eq!(
    take(46).await.unwrap(),
    [(
      Hex32::from_bytes(&DEVICE),
      PushMessage::Job {
        job_id: Hex32::from_bytes(&JOB),
        account_id: Hex32::from_bytes(&TARGET),
        deadline: NOW + 120,
        lane: Some(Hex32::from_bytes(&[0; 32])),
      }
    )],
  );
}

#[tokio::test]
async fn a_push_names_the_connected_app_and_one_lane_for_all_other_senders() {
  let files = Files::new();
  let store =
    Store::open_with_job_protocol(&files.directory(), &files.key(), JobProtocol::Shared, 300)
      .unwrap();
  let senders = [
    ([61_u8; 32], Some("known")),
    ([62; 32], Some("known")),
    ([63; 32], Some("logged_out")),
    ([64; 32], Some("blocked")),
    ([65; 32], None),
  ];
  store
    .run(move |db| {
      fixture(db);
      db.main
        .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [DEVICE])?;
      db.main.execute(
        "INSERT INTO sealed_records VALUES (?1, 'device-push', X'')",
        [DEVICE],
      )?;
      for (client, state) in senders {
        db.main.execute(
          "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, next_push_at, shared)
           VALUES (?1, ?2, ?3, ?1, X'', ?4, ?5, 1)",
          params![client, TARGET, SIGNER, NOW + 120, NOW],
        )?;
        // The same app is connected to another signer, which says nothing here.
        db.main.execute(
          "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, 'known', NULL, ?3, ?4)",
          params![[66_u8; 32], client, DEVICE, NOW],
        )?;
        if let Some(state) = state {
          db.main.execute(
            "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, ?3, NULL, ?4, ?5)",
            params![SIGNER, client, state, DEVICE, NOW],
          )?;
        }
      }
      Ok(())
    })
    .await
    .unwrap();
  let expected = |client: Id| {
    let lane = if client[0] < 63 { client } else { [0; 32] };
    Some(Hex32::from_bytes(&lane))
  };
  let pushes = store.take_job_pushes(16, Arc::new(At(NOW))).await.unwrap();
  assert_eq!(pushes.len(), senders.len());
  for (_, message) in pushes {
    let PushMessage::Job { job_id, lane, .. } = message else {
      panic!("unexpected push")
    };
    assert_eq!(lane, expected(job_id.to_bytes()));
  }
  // The same holds for the notice about a request that waits for the user.
  store
    .run(|db| {
      db.main.execute(
        "INSERT INTO job_approval_pushes SELECT id, ?1, 1, ?2 FROM jobs",
        params![DEVICE, NOW],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  let approvals = store.due_approval_pushes(NOW).await.unwrap();
  assert_eq!(approvals.len(), senders.len());
  for push in approvals {
    assert_eq!(Some(Hex32::from_bytes(&push.lane)), expected(push.job));
  }
}

#[tokio::test]
async fn a_sender_that_is_not_connected_gets_its_pushes_one_request_at_a_time() {
  const NEW: Id = [62; 32];
  const KNOWN: Id = [63; 32];
  let files = Files::new();
  let store =
    Store::open_with_job_protocol(&files.directory(), &files.key(), JobProtocol::Shared, 300)
      .unwrap();
  store
    .run(|db| {
      fixture(db);
      db.main
        .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [DEVICE])?;
      db.main.execute(
        "INSERT INTO sealed_records VALUES (?1, 'device-push', X'')",
        [DEVICE],
      )?;
      db.main.execute(
        "INSERT INTO job_client_sessions VALUES (?1, ?2, 1, 'known', NULL, ?3, ?4)",
        params![SIGNER, KNOWN, DEVICE, NOW],
      )?;
      // In the order in which they came. The IDs run the other way.
      for (job, client, deadline) in [
        (9_u8, CLIENT, 120),
        (8, CLIENT, 120),
        (7, CLIENT, 120),
        (6, NEW, 120),
        (5, KNOWN, 120),
        (4, KNOWN, 120),
        (3, NEW, 200),
      ] {
        db.main.execute(
          "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline, next_push_at, shared)
           VALUES (?1, ?2, ?3, ?4, X'', ?5, ?6, 1)",
          params![[job; 32], TARGET, SIGNER, client, NOW + deadline, NOW],
        )?;
      }
      Ok(())
    })
    .await
    .unwrap();
  let take = async |offset: u64| {
    let pushes = store.take_job_pushes(16, Arc::new(At(NOW + offset))).await;
    let job = |(_, message): (Hex32, PushMessage)| match message {
      PushMessage::Job { job_id, .. } => job_id.to_bytes()[0],
      _ => panic!("unexpected push"),
    };
    pushes.unwrap().into_iter().map(job).collect::<Vec<u8>>()
  };
  let set = async |job: u8, state: &'static str| {
    let set = "UPDATE jobs SET state = ?2, closed_at = iif(?2 = 'cancelled', ?3, NULL),
       approval_deadline = iif(?2 = 'awaiting_approval', deadline, NULL) WHERE id = ?1";
    store
      .run(move |db| Ok(db.main.execute(set, params![[job; 32], state, NOW])?))
      .await
      .unwrap()
  };
  // The connected app gets both at once, every other sender only its oldest.
  assert_eq!(take(0).await, [4, 5, 6, 9]);
  assert_eq!(take(1).await, [0; 0]);
  // One that waits for the user still holds back the later ones of its own sender, and only those.
  set(9, "awaiting_approval").await;
  set(6, "cancelled").await;
  assert_eq!(take(2).await, [3]);
  // When it ends, the next goes out, and the one after that still waits.
  set(9, "cancelled").await;
  assert_eq!(take(3).await, [8]);
  // An unanswered one is pushed again after 15 seconds and holds the next no longer than it lives.
  assert_eq!(take(18).await, [4, 5, 3, 8]);
  store
    .run(|db| {
      Ok(db.main.execute(
        "UPDATE jobs SET deadline = ?1 WHERE id = ?2",
        params![NOW + 20, [8_u8; 32]],
      )?)
    })
    .await
    .unwrap();
  assert_eq!(take(20).await, [7]);
}

fn claim_with_nonce(db: &mut Database) -> Result<JobAccess, JobError> {
  db.commit_claim_once(|db| {
    let pairs = ClaimPairs {
      signer: PAIR,
      user: None,
      seconds: 30,
    };
    let claim = db.claim_job(JOB, TARGET, DEVICE, pairs, NOW, None)?;
    let access = JobAccess {
      lease: LeaseRef {
        lease_id: claim.lease.lease_id,
        fence: claim.lease.fence,
      },
      ..access()
    };
    db.offer_job_nonce(&access, SignPurpose::Response, vec![5], NONCE, NOW)?;
    Ok(access)
  })
}

fn fixture_queued(db: &Database) {
  fixture(db);
  db.main
    .execute(
      "INSERT INTO jobs (id, account_id, signer_key, client_key, outbound_device, deadline)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      params![JOB, TARGET, SIGNER, CLIENT, DEVICE, NOW + 120],
    )
    .unwrap();
}

fn leased(main: &Connection) -> (String, u64) {
  main
    .query_row("SELECT state, fence FROM jobs", [], |row| {
      Ok((row.get(0)?, row.get(1)?))
    })
    .unwrap()
}

pub(super) fn crash_in_claim(db: &mut Database) {
  let _ = claim_with_nonce(db);
}

// Both commits of a claim are FULL, so a power cut leaves what a kill leaves:
// everything before the first commit is gone, everything after it is kept.
#[test]
fn power_cut_between_the_two_commits_of_a_claim_leaves_no_lease_and_no_nonce() {
  let files = Files::new();
  fixture_queued(&files.open());
  files.crash("job_claim_local_committed", None);
  {
    let local = Connection::open(files.directory().join("local.db")).unwrap();
    let main = Connection::open(files.directory().join("main.db")).unwrap();
    assert_eq!(count(&local, "secret_nonces"), 1);
    assert_eq!(count(&main, "nonce_refs"), 0);
    assert_eq!(leased(&main), ("queued".into(), 0));
  }
  let mut db = files.open();
  assert_eq!(count(&db.local, "secret_nonces"), 0);
  assert_eq!(claim_with_nonce(&mut db).unwrap().lease.fence, 1);
  assert_eq!(count(&db.local, "secret_nonces"), 1);
  assert_eq!(count(&db.main, "nonce_refs"), 1);
}

#[test]
fn failed_claim_write_takes_no_lease_and_keeps_commits_durable() {
  let files = Files::new();
  let mut db = files.open();
  fixture_queued(&db);
  db.main
    .execute_batch(
      "CREATE TRIGGER fail_round BEFORE INSERT ON job_signing_rounds
       BEGIN SELECT RAISE(ABORT, 'synthetic main failure'); END;",
    )
    .unwrap();
  assert!(matches!(
    claim_with_nonce(&mut db),
    Err(JobError::Storage(_))
  ));
  assert_eq!(leased(&db.main), ("queued".into(), 0));
  assert_eq!(count(&db.local, "secret_nonces"), 0);
  assert!(db.main.is_autocommit() && db.local.is_autocommit());

  db.main.execute_batch("DROP TRIGGER fail_round;").unwrap();
  let access = claim_with_nonce(&mut db).unwrap();
  // A lease whose nonce is gone is ended, although the claim is refused.
  db.local.execute("DELETE FROM secret_nonces", []).unwrap();
  let refused = db.commit_claim_once(|db| {
    db.offer_job_nonce(&access, SignPurpose::Response, vec![5], NONCE, NOW)
  });
  assert!(matches!(refused, Err(JobError::LeaseLost)));
  let main = Connection::open(files.directory().join("main.db")).unwrap();
  assert_eq!(leased(&main), ("queued".into(), 1));
}

/// A store with a request that waits for the user since `NOW`. `OTHER` asked, and both devices take pushes.
async fn approval_store(files: &Files) -> Store {
  let store =
    Store::open_with_job_protocol(&files.directory(), &files.key(), JobProtocol::Shared, 300)
      .unwrap();
  store
    .run(|db| {
      fixture(db);
      db.main.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
         VALUES (?1, ?2, 'other browser', ?3, 0, 'active')",
        params![OTHER, TARGET, NOW],
      )?;
      for key in [DEVICE, OTHER] {
        db.main
          .execute("INSERT INTO push_subscriptions VALUES (?1, 1)", [key])?;
      }
      db.main.execute(
        "INSERT INTO jobs (id, account_id, signer_key, client_key, request, deadline,
           approval_deadline, state, shared)
         VALUES (?1, ?2, ?3, ?4, X'', ?5, ?5, 'awaiting_approval', 1)",
        params![JOB, TARGET, SIGNER, CLIENT, NOW + 300],
      )?;
      db.main.execute(
        "INSERT INTO job_approval_waits (job_id, lease_id, fence, device_key, started_at, body_hash, event)
         VALUES (?1, ?2, 0, ?3, ?4, X'', X'')",
        params![JOB, LEASE, OTHER, NOW],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  store
}

#[tokio::test]
async fn unfinished_approval_is_announced_again_to_its_device_only_and_at_most_five_times() {
  let files = Files::new();
  let store = approval_store(&files).await;
  let due = async |offset| {
    let pushes = store.due_approval_pushes(NOW + offset).await.unwrap();
    assert!(pushes.iter().all(|push| push.device == DEVICE));
    pushes
  };
  // The choice was saved on DEVICE, whose lease then runs out unfinished.
  let cut_off = async |offset| {
    lease_for_push_test(&store, DEVICE, NOW + offset + 1).await;
    assert_eq!(due(offset).await.len(), 0, "a working device is left alone");
    let clock = Arc::new(At(NOW + offset + 1));
    store.maintain_jobs(clock).await.unwrap();
  };
  cut_off(20).await;
  let first = due(21).await.pop().unwrap();
  store
    .finish_approval_push(first, None, NOW + 30)
    .await
    .unwrap();
  assert_eq!(due(299).await.len(), 0);

  cut_off(31).await;
  assert_eq!(due(44).await.len(), 0);
  assert_eq!(due(45).await.len(), 1);
  for offset in [50, 70, 90] {
    cut_off(offset).await;
    // The notice that was due can be on its way. A later one takes its place.
    assert_eq!(due(offset + 15).await.len(), 0);
    assert_eq!(due(offset + 16).await.len(), 1);
  }
  let last = due(106).await.pop().unwrap();
  store
    .finish_approval_push(last, None, NOW + 106)
    .await
    .unwrap();
  cut_off(120).await;
  assert_eq!(due(299).await.len(), 0);

  // A revoked device is not woken, one cut off by a server crash is.
  for (revoked, expected) in [(true, 0), (false, 1)] {
    store
      .run(|db| {
        db.main
          .execute("UPDATE job_approval_waits SET repeats = 0", [])?;
        Ok(())
      })
      .await
      .unwrap();
    lease_for_push_test(&store, DEVICE, NOW + 200).await;
    store
      .run(move |db| {
        let mark = Tombstone {
          account: TARGET,
          device: DEVICE,
          pair: None,
          at: NOW + 130,
        };
        if revoked {
          crate::store::jobs::revoke_leases(&db.main, mark)?;
        } else {
          crate::store::jobs::invalidate_leases(&db.main)?;
        }
        Ok(())
      })
      .await
      .unwrap();
    assert_eq!(due(130).await.len(), expected);
  }
}

const USER: Id = [90; 32];
const USER_PAIR: Id = [91; 32];
/// Of the signer and of the user.
const OTHER_PAIRS: (Id, Id) = ([92; 32], [93; 32]);

/// Lets both devices of [`approval_store`] claim, and uses up the budget at `NOW`: a retry finds room at 60.
async fn notice_on_its_way(files: &Files, devices: &[Id]) -> (Store, Vec<ApprovalPush>) {
  let store = approval_store(files).await;
  store
    .run(|db| {
      for (id, device, purpose) in [
        (USER_PAIR, DEVICE, "user"),
        (OTHER_PAIRS.0, OTHER, "signer"),
        (OTHER_PAIRS.1, OTHER, "user"),
      ] {
        db.main.execute(
          "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
             expires_at, list_version, pair_id, ticket)
           VALUES (?1, ?2, ?3, ?3, ?4, 'dkg', 'active', ?5, 1, ?1, X'')",
          params![id, TARGET, device, purpose, NOW + 300],
        )?;
      }
      db.main.execute(
        "INSERT INTO account_keys (account_id, purpose, public_key) VALUES (?1, 'user', ?2)",
        params![TARGET, USER],
      )?;
      let hex = |byte: u8| Hex32::from_bytes(&[byte; 32]);
      let request = serde_json::json!({ "relays": [], "event": {
        "id": hex(1), "pubkey": hex(2), "created_at": NOW, "kind": 24133, "tags": [], "content": "",
        "sig": "00".repeat(64),
      }});
      db.main.execute(
        "UPDATE jobs SET request = ?1",
        [serde_json::to_vec(&request)?],
      )?;
      Ok(())
    })
    .await
    .unwrap();
  spend_budget(&store, 0).await;
  for device in devices {
    let refused = press(&store, *device, 20).await;
    assert!(matches!(refused, Err(JobError::RateLimited(_))));
  }
  let sending = store.due_approval_pushes(NOW + 60).await.unwrap();
  assert_eq!(sending.len(), devices.len());
  (store, sending)
}

async fn spend_budget(store: &Store, offset: u64) {
  store
    .run(move |db| {
      db.main.execute(
        "WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
         INSERT INTO job_ecdh_uses (account_id, device_key, pair_id, job_id, fence, peer, used_at)
         SELECT ?1, ?2, ?3, X'', 0, X'', ?4 FROM n",
        params![TARGET, DEVICE, PAIR, NOW + offset],
      )?;
      Ok(())
    })
    .await
    .unwrap();
}

/// The claim of a device that carries out a saved press.
async fn press(store: &Store, device: Id, offset: u64) -> Result<JobAccess, JobError> {
  store
    .run(move |db| {
      let (signer, user) = if device == DEVICE {
        (PAIR, USER_PAIR)
      } else {
        OTHER_PAIRS
      };
      let pairs = ClaimPairs {
        signer,
        user: Some(user),
        seconds: 10,
      };
      let request = rime_api::JobClaimRequest {
        approval_fence: Some(0),
        ..Default::default()
      };
      let now = NOW + offset;
      let claim =
        db.commit_claim_once(|db| db.claim_job(JOB, TARGET, device, pairs, now, Some(&request)));
      Ok(claim.map(|claim| JobAccess {
        device,
        lease: LeaseRef {
          lease_id: claim.lease.lease_id,
          fence: claim.lease.fence,
        },
        ..access()
      }))
    })
    .await
    .unwrap()
}

/// Queues the next notice at `offset`, through a claim that is given back or one that is refused.
async fn queue_again(store: &Store, device: Id, refused: bool, offset: u64) {
  if refused {
    spend_budget(store, offset - 59).await;
    let refused = press(store, device, offset).await;
    assert!(matches!(refused, Err(JobError::RateLimited(_))));
  } else {
    let access = press(store, device, offset).await.unwrap();
    let clock = Arc::new(At(NOW + offset));
    store.release_job(access, clock).await.unwrap();
  }
}

/// The notices that wait, with their devices and times, and how many are counted.
async fn notices(store: &Store) -> (Vec<(Id, u64)>, u32) {
  store
    .run(|db| {
      let rows = db
        .main
        .prepare("SELECT device_key, next_attempt_at FROM job_approval_pushes ORDER BY device_key")?
        .query_map([], |row| Ok((row.get(0)?, row.get::<_, u64>(1)? - NOW)))?
        .collect::<Result<_, _>>()?;
      let repeats = db
        .main
        .query_row("SELECT repeats FROM job_approval_waits", [], |r| r.get(0))?;
      Ok((rows, repeats))
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_notice_queued_while_another_is_on_its_way_is_kept_and_comes_15_seconds_later() {
  for (refused, offset) in [(false, 60), (false, 61), (true, 60), (true, 61)] {
    for retry_at in [None, Some(NOW + 67)] {
      let files = Files::new();
      let (store, mut sending) = notice_on_its_way(&files, &[DEVICE]).await;
      queue_again(&store, DEVICE, refused, offset).await;
      let next = (vec![(DEVICE, offset + 15)], 2);
      assert_eq!(notices(&store).await, next, "{refused} {offset}");
      // The device tries once more before the first notice is through.
      queue_again(&store, DEVICE, false, 62).await;
      assert_eq!(notices(&store).await, next, "{refused} {offset}");
      store
        .finish_approval_push(sending.pop().unwrap(), retry_at, NOW + 62)
        .await
        .unwrap();
      assert_eq!(notices(&store).await, next, "{refused} {offset}");
    }
  }
}

#[tokio::test]
async fn a_notice_on_its_way_to_one_device_leaves_the_other_alone() {
  let files = Files::new();
  let (store, sending) = notice_on_its_way(&files, &[DEVICE, OTHER]).await;
  queue_again(&store, DEVICE, false, 60).await;
  for push in sending {
    let retry_at = (push.device == OTHER).then_some(NOW + 65);
    store
      .finish_approval_push(push, retry_at, NOW + 60)
      .await
      .unwrap();
  }
  let expected = [(DEVICE, 75), (OTHER, 65)].into();
  assert_eq!(notices(&store).await, (expected, 3));
}

#[tokio::test]
async fn a_restart_keeps_the_time_of_a_notice_that_waits() {
  let files = Files::new();
  let (store, _) = notice_on_its_way(&files, &[DEVICE]).await;
  queue_again(&store, DEVICE, false, 60).await;
  press(&store, DEVICE, 62).await.unwrap();
  store
    .run(|db| Ok(crate::store::jobs::invalidate_leases(&db.main)?))
    .await
    .unwrap();
  assert_eq!(notices(&store).await, (vec![(DEVICE, 75)], 2));
}

#[tokio::test]
async fn a_notice_that_would_miss_the_deadline_takes_no_other_ones_place() {
  for refused in [false, true] {
    let files = Files::new();
    let (store, mut sending) = notice_on_its_way(&files, &[DEVICE]).await;
    store
      .run(|db| {
        db.main
          .execute("UPDATE jobs SET deadline = ?1", [NOW + 75])?;
        Ok(())
      })
      .await
      .unwrap();
    queue_again(&store, DEVICE, refused, 60).await;
    assert_eq!(notices(&store).await, (vec![(DEVICE, 60)], 1));
    // The push service was not reached. The notice still comes in time.
    store
      .finish_approval_push(sending.pop().unwrap(), Some(NOW + 65), NOW + 60)
      .await
      .unwrap();
    assert_eq!(notices(&store).await, (vec![(DEVICE, 65)], 1));
  }
}

pub(super) fn crash_after_job_t1(db: &mut Database) {
  let round = lease_round(db);
  db.checkpoint = |stage| {
    if stage == "nonce_main_committed" {
      stop_at_checkpoint("job_t1");
    }
  };
  let _ = db.begin_job_signature(access(), intent(round), FixedClock.now());
}

#[tokio::test]
async fn generic_nonce_helpers_cannot_access_job_rounds() {
  let files = Files::new();
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  let (nonce, purpose, guard) = store
    .run(|db| {
      let nonce = fixture_round(db);
      let purpose: String = db.main.query_row(
        "SELECT purpose FROM nonce_refs WHERE nonce_id = ?1",
        [nonce],
        |row| row.get(0),
      )?;
      let guard = NonceGuard {
        epoch: db.nonce_epoch()?,
        scopes: vec![Scope {
          subject: TARGET,
          kind: CounterKind::Account,
        }],
        source: Some((TARGET, DEVICE, PAIR)),
      };
      Ok((nonce, purpose, guard))
    })
    .await
    .unwrap();
  assert!(
    store
      .issue_nonce(
        LEASE,
        purpose.clone(),
        guard.clone(),
        Zeroizing::new(NONCE.to_vec())
      )
      .await
      .is_err()
  );
  assert!(
    store
      .consume_nonce(LEASE, purpose.clone(), nonce, guard.clone())
      .await
      .is_err()
  );
  store.run(move |db| {
    // The fixed enrollment purpose cannot be substituted for the job binding.
    assert!(db.consume_storage_check_nonce(&LEASE, &JOB, &nonce, &guard).is_err());
    assert!(db.nonce_available(&LEASE, &purpose, &nonce)?);
    let untouched: bool = db.main.query_row(
      "SELECT message_id IS NULL AND request_hash IS NULL FROM job_signing_rounds WHERE nonce_id = ?1",
      [nonce], |row| row.get(0),
    )?;
    assert!(untouched);
    Ok(())
  }).await.unwrap();
}

#[tokio::test]
async fn child_killed_after_job_t1_cannot_receive_same_nonce_or_finish_round() {
  let files = Files::new();
  fixture_queued(&files.open());
  files.crash("job_t1", None);
  let old_round = {
    // Open directly before normal startup invalidates the crashed lease.
    let local = Connection::open(files.directory().join("local.db")).unwrap();
    let main = Connection::open(files.directory().join("main.db")).unwrap();
    assert_eq!(count(&local, "secret_nonces"), 0);
    assert_eq!(count(&main, "job_responses"), 0);
    let (old_round, consumed): (Id, bool) = main
      .query_row("SELECT nonce_id, consumed FROM nonce_refs", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
      })
      .unwrap();
    assert!(consumed);
    let message: Id = main
      .query_row(
        "SELECT message_id FROM job_signing_rounds WHERE nonce_id = ?1",
        [old_round],
        |r| r.get(0),
      )
      .unwrap();
    assert_eq!(message, intent(old_round).event);
    old_round
  };
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  let clock = Arc::new(FixedClock);
  assert!(matches!(
    store
      .begin_job_signature(access(), intent(old_round), clock.clone())
      .await,
    Err(JobError::LeaseLost)
  ));
  let pairs = ClaimPairs {
    signer: PAIR,
    user: None,
    seconds: 30,
  };
  let next = store
    .claim_job(JOB, TARGET, DEVICE, pairs, clock)
    .await
    .unwrap();
  assert_eq!(next.lease.fence, 2);
  assert_ne!(next.lease.lease_id.to_bytes(), LEASE);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "M9 local disk measurement, run explicitly with --ignored --nocapture"]
async fn measure_job_writer_with_auth_replays() {
  let files = Files::new();
  fixture(&files.open());
  let store = Store::open(&files.directory(), &files.key()).unwrap();
  let clock: Arc<dyn Clock> = Arc::new(FixedClock);
  for writers in [0_u8, 8] {
    let id = store
      .reserve_outbound_job(
        OutboundJobInput {
          account: TARGET,
          device: DEVICE,
          op_id: [writers; 32],
          body_hash: [writers; 32],
          signer: SIGNER,
          client: CLIENT,
          deadline: NOW + 120,
        },
        clock.clone(),
      )
      .await
      .unwrap();
    let claim = store
      .claim_job(
        id,
        TARGET,
        DEVICE,
        ClaimPairs {
          signer: PAIR,
          user: None,
          seconds: 30,
        },
        clock.clone(),
      )
      .await
      .unwrap();
    let access = JobAccess {
      job: id,
      account: TARGET,
      device: DEVICE,
      lease: LeaseRef {
        lease_id: claim.lease.lease_id,
        fence: claim.lease.fence,
      },
    };
    let barrier = Arc::new(tokio::sync::Barrier::new(usize::from(writers) + 1));
    let mut inserts = tokio::task::JoinSet::new();
    for key in 0..writers {
      let store = store.clone();
      let barrier = barrier.clone();
      inserts.spawn(async move {
        barrier.wait().await;
        let start = Instant::now();
        for index in 0_u128..1000 {
          assert!(
            store
              .run(move |db| db.consume_auth([key; 32], index.to_be_bytes(), NOW + 60, NOW))
              .await
              .unwrap()
          );
        }
        start.elapsed()
      });
    }
    barrier.wait().await;
    let mut latencies = Vec::new();
    for _ in 0..400 {
      let started = Instant::now();
      store
        .renew_job(access.clone(), 30, clock.clone())
        .await
        .unwrap();
      latencies.push(started.elapsed().as_micros());
    }
    let mut max_auth = Duration::ZERO;
    while let Some(result) = inserts.join_next().await {
      max_auth = max_auth.max(result.unwrap());
    }
    latencies.sort_unstable();
    #[allow(clippy::print_stdout, reason = "explicit benchmark output")]
    {
      println!(
        "auth writers {writers}, 400 renewals (microseconds) p50={}, p95={}, p99={}, max={}, auth elapsed={max_auth:?}",
        latencies[199], latencies[379], latencies[395], latencies[399]
      );
    }
  }
}
