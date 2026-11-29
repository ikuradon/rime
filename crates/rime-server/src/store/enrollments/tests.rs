use std::cell::{Cell, RefCell};

use nostr::nips::nip19::ToBech32 as _;
use rime_core::device::{
  ShareStore, StorageChallenge, StoreError, dkg_part1 as device_part1, import_nsec,
  store_and_respond,
};

use super::*;
use crate::store::{Tombstone, secrets, tests::Files};
use rime_api::{TakeoverRequest, TransferState};
use rime_core::device::DeviceKey;
use rime_core::sync::PublishRegistry as _;
use rusqlite::trace::{TraceEvent, TraceEventCodes};

const AT: u64 = 1_790_000_000;
const ACCOUNT: Id = [21; 32];
const DEVICE: Id = [22; 32];
const NEW_ACCOUNT: Id = [23; 32];

struct FixedClock;

impl super::super::Clock for FixedClock {
  fn now(&self) -> u64 {
    AT
  }
}

fn fixture() -> (Files, Database) {
  let files = Files::new();
  let db = files.open();
  db.main
    .execute("INSERT INTO accounts VALUES (?1)", [ACCOUNT])
    .unwrap();
  db.main
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, 'creator', ?3, 1, 'enrolling')",
      params![DEVICE, ACCOUNT, AT],
    )
    .unwrap();
  (files, db)
}

#[test]
fn donor_status_seeks_by_donor_account_and_id_without_loading_enrollment_rows() {
  let (_files, db) = fixture();
  let mut statement = db
    .main
    .prepare(&format!("EXPLAIN QUERY PLAN {DONOR_STATUS}"))
    .unwrap();
  let plan = statement
    .query_map(params![DEVICE, ACCOUNT, [0_u8; 32]], |row| {
      row.get::<_, String>(3)
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap();
  assert_eq!(
    plan,
    [
      "SEARCH enrollments USING COVERING INDEX active_reshares_by_donor (initiator=? AND account_id=? AND id=?)"
    ]
  );
}

#[test]
fn donor_status_runs_the_same_queries_for_ineligible_and_absent_enrollments() {
  thread_local! {
    static QUERIES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
  }
  fn record(event: TraceEvent<'_>) {
    if let TraceEvent::Stmt(stmt, _) = event {
      // Keep the SQL templates without their parameter values.
      QUERIES.with_borrow_mut(|queries| queries.push(stmt.sql().into_owned()));
    }
  }

  let (_files, db) = fixture();
  let kit: Id = [32; 32];
  let browser: Id = [33; 32];
  let other_donor: Id = [34; 32];
  let kit_id: Id = [35; 32];
  let revoked_id: Id = [36; 32];
  let foreign_id: Id = [37; 32];
  let active_id: Id = [38; 32];
  let revoked_pair: Id = [39; 32];
  let active_pair: Id = [40; 32];
  db.main
    .execute(
      "UPDATE devices SET state = 'active' WHERE device_key = ?1",
      [DEVICE],
    )
    .unwrap();
  db.main.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state, kit_generation)
     VALUES (?1, ?4, 'kit', ?5, 0, 'active', 1),
            (?2, ?4, 'browser', ?5, 0, 'active', NULL),
            (?3, ?4, 'other donor', ?5, 0, 'active', NULL)",
    params![kit, browser, other_donor, ACCOUNT, AT],
  ).unwrap();
  for (id, donor, recipient, purpose, pair) in [
    (kit_id, DEVICE, kit, "user", [42; 32]),
    (revoked_id, DEVICE, browser, "user", revoked_pair),
    (foreign_id, other_donor, DEVICE, "signer", [43; 32]),
    (active_id, DEVICE, browser, "signer", active_pair),
  ] {
    db.main
      .execute(
        "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
         expires_at, source_pair, list_version, pair_id, ticket)
       VALUES (?1, ?2, ?3, ?4, ?5, 'reshare', 'active', ?6, ?7, 1, ?8, X'')",
        params![
          id,
          ACCOUNT,
          donor,
          recipient,
          purpose,
          AT + LIFETIME,
          [41_u8; 32],
          pair
        ],
      )
      .unwrap();
  }
  // A committed local revocation can precede the corresponding main update.
  db.local
    .execute(
      "INSERT INTO tombstones (op_uuid, account_id, device_key, pair_id, revoked_at)
     VALUES (?1, ?2, ?3, ?4, ?5)",
      params![[44_u8; 32], ACCOUNT, browser, revoked_pair, AT],
    )
    .unwrap();

  for connection in [&db.main, &db.local] {
    connection.trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(record));
  }
  failure(
    db.enrollment_status(&DEVICE, &[45; 32], AT),
    ErrorCode::NotFound,
  );
  let absent = QUERIES.take();
  assert!(absent.iter().any(|sql| sql == DONOR_STATUS));
  for (case, id) in [
    ("kit", kit_id),
    ("revoked pair", revoked_id),
    ("foreign donor", foreign_id),
  ] {
    failure(db.enrollment_status(&DEVICE, &id, AT), ErrorCode::NotFound);
    assert_eq!(QUERIES.take(), absent, "query path for {case}");
  }
  assert_eq!(
    db.enrollment_status(&DEVICE, &active_id, AT).unwrap(),
    EnrollmentReply::Active {
      pair_id: hex(active_pair)
    }
  );
  assert_eq!(QUERIES.take(), absent, "query path for eligible browser");
}

fn start(db: &mut Database, spec: EnrollmentSpec, op_id: u8) -> Enrollment {
  let ticket = db
    .start_enrollment(
      DEVICE,
      Device::Creator,
      StartEnrollmentRequest {
        op_id: hex([op_id; 32]),
        spec,
      },
      &Operation {
        method: "POST".into(),
        target: "/v1/enrollments".into(),
        body_hash: [op_id; 32],
      },
      AT,
    )
    .unwrap();
  db.find_enrollment(&ticket.enrollment_id.to_bytes())
    .unwrap()
}

fn failure<T>(result: Result<T>, code: ErrorCode) {
  let Err(error) = result else {
    panic!("expected rejection")
  };
  assert_eq!(error.downcast_ref::<Rejection>().unwrap().0, code);
}

thread_local! {
  static GENERATIONS: Cell<u32> = const { Cell::new(0) };
}

fn first_package(row: &Enrollment) -> rime_core::server::Round1Package {
  device_part1(
    &DkgContext {
      account: row.account,
      enrollment_id: row.id,
      purpose: core_purpose(row.purpose),
    },
    Role::Device,
    &mut OsRng,
  )
  .unwrap()
  .1
}

#[test]
fn dkg_first_round_reserves_before_randomness_and_never_resamples_after_invalid_proof() {
  let (_files, mut db) = fixture();
  GENERATIONS.set(0);
  db.checkpoint = |name| {
    if name == "dkg_round_one_generate" {
      GENERATIONS.set(GENERATIONS.get() + 1);
    }
  };
  let spec = EnrollmentSpec::Dkg {
    purpose: KeyPurpose::User,
  };
  let row = start(&mut db, spec.clone(), 1);
  let package = first_package(&row);
  let good = output(&package).unwrap();
  db.main
    .execute_batch(
      "CREATE TRIGGER fail_reservation BEFORE UPDATE OF step_hash ON enrollments
     BEGIN SELECT RAISE(ROLLBACK, 'test reservation failure'); END;",
    )
    .unwrap();
  assert!(
    db.dkg_round1(&row, &good, [1; 32])
      .unwrap_err()
      .is::<rusqlite::Error>()
  );
  assert_eq!(GENERATIONS.get(), 0);
  assert_eq!(db.find_enrollment(&row.id).unwrap().step_hash, None);
  db.main
    .execute_batch("DROP TRIGGER fail_reservation")
    .unwrap();

  // This mutates the last scalar of the encoded proof while preserving a
  // structurally valid package. Core proof verification still rejects it.
  let mut bad = package.to_bytes().unwrap();
  *bad.last_mut().unwrap() ^= 1;
  assert!(rime_core::server::Round1Package::from_bytes(&bad).is_ok());
  let invalid = B64::try_from(URL_SAFE_NO_PAD.encode(bad.as_slice())).unwrap();
  failure(
    db.dkg_round1(&row, &invalid, [2; 32]),
    ErrorCode::CheckFailed,
  );
  assert_eq!(GENERATIONS.get(), 1);
  let closed = db.find_enrollment(&row.id).unwrap();
  assert!(closed.phase == Phase::Closed);
  assert_eq!(closed.step_hash, Some([2; 32]));
  failure(
    db.dkg_round1(&closed, &good, [1; 32]),
    ErrorCode::EnrollmentClosed,
  );
  assert_eq!(GENERATIONS.get(), 1);

  let next = start(&mut db, spec, 2);
  assert_ne!(next.id, row.id);
  let good = output(&first_package(&next)).unwrap();
  let expected = db.dkg_round1(&next, &good, [3; 32]).unwrap();
  let saved = db.find_enrollment(&next.id).unwrap();
  assert_eq!(db.dkg_round1(&saved, &good, [3; 32]).unwrap(), expected);
  assert_eq!(GENERATIONS.get(), 2);
}

#[derive(Default)]
struct Slot(Option<rime_core::Zeroizing<Vec<u8>>>);

impl ShareStore for Slot {
  fn write(&mut self, _: PairId, bytes: &[u8]) -> Result<(), StoreError> {
    self.0 = Some(rime_core::Zeroizing::new(bytes.to_vec()));
    Ok(())
  }

  fn read(&self, _: PairId) -> Result<Option<rime_core::Zeroizing<Vec<u8>>>, StoreError> {
    Ok(self.0.clone())
  }
}

impl Store {
  pub(crate) async fn seed_job_dkg(
    &self,
    account: Id,
    device: Id,
    now: u64,
  ) -> Result<(PairShare, PairShare)> {
    self
      .run(move |db| {
        db.main
          .execute("INSERT INTO accounts VALUES (?1)", [account])?;
        db.main.execute(
          "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
         VALUES (?1, ?2, 'fixture', ?3, 1, 'active')",
          params![device, account, now],
        )?;
        Ok((
          seed_dkg(db, account, device, KeyPurpose::User, now)?,
          seed_dkg(db, account, device, KeyPurpose::Signer, now)?,
        ))
      })
      .await
  }
}

fn seed_dkg(
  db: &Database,
  account: Id,
  device: Id,
  purpose: KeyPurpose,
  now: u64,
) -> Result<PairShare> {
  use rime_core::{device as device_core, server as server_core};

  let id = random()?;
  let context = DkgContext {
    account,
    enrollment_id: id,
    purpose: core_purpose(purpose),
  };
  let mut rng = OsRng;
  let (server, server_one) = server_core::dkg_part1(&context, Role::Server, &mut rng)?;
  let (device_state, device_one) = device_core::dkg_part1(&context, Role::Device, &mut rng)?;
  let (server, server_two) = server_core::dkg_part2(server, &device_one)?;
  let (device_state, device_two) = device_core::dkg_part2(device_state, &server_one)?;
  let mut pending = server_core::dkg_part3(server, &device_two)?;
  let device_dkg = device_core::dkg_part3(device_state, &server_two)?;
  let pair = device_dkg.share.pair_id().to_bytes();
  db.main.execute(
    "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase,
       expires_at, list_version, pair_id, ticket)
     VALUES (?1, ?2, ?3, ?3, ?4, 'dkg', 'pending', ?5, 1, ?6, X'')",
    params![
      id,
      account,
      device,
      purpose_name(purpose),
      now + LIFETIME,
      pair
    ],
  )?;
  let row = db.find_enrollment(&id)?;
  let registry = Registry {
    local: &db.local,
    row: &row,
    now,
  };
  let server_core::Challenge::Check(challenge) = pending.storage_challenge(&registry, &mut rng)?
  else {
    anyhow::bail!("fixture expected a pending DKG")
  };
  let proof = store_and_respond(
    &device_dkg.share,
    &mut Slot::default(),
    &device_dkg.binding,
    &challenge,
    &mut rng,
  )?;
  let server_core::Activation::Prepared(prepared) = pending.activate(&proof, &registry)? else {
    anyhow::bail!("fixture expected a prepared DKG")
  };
  secrets::put(
    &db.main,
    &db.keys,
    &id,
    ACTIVE_RECORD,
    &pending.active_record_bytes(&prepared)?,
  )?;
  secrets::put(&db.main, &db.keys, &id, SHARE, &prepared.storage_bytes()?)?;
  db.main.execute(
    "UPDATE enrollments SET phase = 'active' WHERE id = ?1",
    [id],
  )?;
  db.main.execute(
    "INSERT INTO account_keys (account_id, purpose, public_key) VALUES (?1, ?2, ?3)",
    params![
      account,
      purpose_name(purpose),
      device_dkg.share.public_key().to_bytes()
    ],
  )?;
  Ok(device_dkg.share)
}

#[test]
fn revocation_between_t1_and_t2_rejects_the_consumed_proof() {
  let (_files, mut db) = fixture();
  let enrollment = start(&mut db, EnrollmentSpec::Import {}, 1);
  let nsec = nostr::prelude::SecretKey::from_slice(&[7; 32])
    .unwrap()
    .to_bech32()
    .unwrap();
  let imported = import_nsec(
    rime_core::Zeroizing::new(nsec),
    ACCOUNT,
    enrollment.id,
    "https://rime.example",
    AT + LIFETIME,
    &mut OsRng,
  )
  .unwrap();
  db.import_shares(&enrollment, &output(&imported.for_server).unwrap(), [2; 32])
    .unwrap();
  let row = db.find_enrollment(&enrollment.id).unwrap();
  let operation = Operation {
    method: "POST".into(),
    target: "/v1/enrollments/test/messages".into(),
    body_hash: [3; 32],
  };
  let EnrollmentReply::StorageChallenge {
    challenge_id,
    challenge,
  } = db.storage_challenge(&row, [4; 32], &operation, AT).unwrap()
  else {
    panic!("expected challenge")
  };
  let challenge: StorageChallenge = input(&challenge).unwrap();
  let answer = store_and_respond(
    &imported.device,
    &mut Slot::default(),
    &imported.context.binding(),
    &challenge,
    &mut OsRng,
  )
  .unwrap();
  let activation::CheckWork::Verify(proof) = db
    .begin_storage_check(
      DEVICE,
      row.id,
      challenge_id.to_bytes(),
      &output(&answer).unwrap(),
      [5; 32],
      AT,
    )
    .unwrap()
  else {
    panic!("T1 did not return a consumed proof")
  };
  let consumed: bool = db
    .main
    .query_row(
      "SELECT consumed FROM nonce_refs WHERE target = ?1",
      [row.id],
      |r| r.get(0),
    )
    .unwrap();
  assert!(consumed);
  let pair = imported.device.pair_id().to_bytes();
  db.main
    .execute_batch(
      "CREATE TRIGGER delay_main_revocation BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'test tombstone application failure'); END;",
    )
    .unwrap();
  assert!(
    db.revoke(Tombstone {
      account: ACCOUNT,
      device: DEVICE,
      pair: Some(pair),
      at: AT,
    })
    .is_err()
  );
  assert!(db.find_enrollment(&row.id).unwrap().phase == Phase::Pending);
  assert!(db.pair_revoked(&ACCOUNT, &DEVICE, &pair).unwrap());
  failure(
    db.verify_storage_check(*proof, &FixedClock),
    ErrorCode::EnrollmentClosed,
  );
  db.main
    .execute_batch("DROP TRIGGER delay_main_revocation")
    .unwrap();
  db.retry_tombstones().unwrap();
  assert!(db.find_enrollment(&row.id).unwrap().phase == Phase::Closed);
  let stored: u64 = db
    .main
    .query_row(
      "SELECT count(*) FROM sealed_records WHERE purpose = ?1",
      [SHARE],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(stored, 0);
}

struct TransferFixture {
  files: Files,
  old: Enrollment,
  new: Enrollment,
  group: Id,
  old_pair: Id,
}

impl TransferFixture {
  fn new() -> Self {
    let files = Files::new();
    let mut db = files.open();
    let nsec = rime_core::Zeroizing::new(
      nostr::prelude::Keys::generate()
        .secret_key()
        .to_bech32()
        .unwrap(),
    );
    let (old, group, _) = create_transfer_import(&mut db, ACCOUNT, 10, &nsec);
    let (new, _, key) = create_transfer_import(&mut db, NEW_ACCOUNT, 20, &nsec);
    let path = format!("/v1/enrollments/{}/transfer/complete", hex(new.id).as_str());
    let auth = key
      .sign_request(
        &rime_api::auth::RequestToSign {
          origin: "https://rime.example",
          method: "POST",
          target: &path,
          body: &[],
          ts: AT,
          key: &hex(new.recipient),
          nonce: &rime_api::Hex::from_bytes(&random().unwrap()),
        },
        &mut OsRng,
      )
      .unwrap();
    files.save_transfer_request(&path, &auth.to_header());
    db.backup(&files.backup(), AT).unwrap();
    drop(db);
    let old_pair = old.pair.unwrap();
    Self {
      files,
      old,
      new,
      group,
      old_pair,
    }
  }
}

fn create_transfer_import(
  db: &mut Database,
  account: Id,
  tag: u8,
  nsec: &str,
) -> (Enrollment, Id, DeviceKey) {
  const ORIGIN: &str = "https://rime.example";
  let key = DeviceKey::generate(&mut OsRng);
  let device = key.public_key().to_bytes();
  db.main
    .execute("INSERT INTO accounts VALUES (?1)", [account])
    .unwrap();
  db.main
    .execute(
      "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
         VALUES (?1, ?2, 'creator', ?3, 1, 'enrolling')",
      params![device, account, AT],
    )
    .unwrap();
  let operation = Operation {
    method: "POST".into(),
    target: "/v1/enrollments".into(),
    body_hash: [tag; 32],
  };
  let ticket = db
    .start_enrollment(
      device,
      Device::Creator,
      StartEnrollmentRequest {
        op_id: hex([tag; 32]),
        spec: EnrollmentSpec::Import {},
      },
      &operation,
      AT,
    )
    .unwrap();
  let id = ticket.enrollment_id.to_bytes();
  let row = db.find_enrollment(&id).unwrap();
  let imported = import_nsec(
    rime_core::Zeroizing::new(nsec.to_owned()),
    account,
    id,
    ORIGIN,
    AT + LIFETIME,
    &mut OsRng,
  )
  .unwrap();
  db.import_shares(&row, &output(&imported.for_server).unwrap(), [tag + 1; 32])
    .unwrap();
  let row = db.find_enrollment(&id).unwrap();
  let reply = db
    .storage_challenge(&row, [tag + 2; 32], &operation, AT)
    .unwrap();
  let EnrollmentReply::StorageChallenge {
    challenge_id,
    challenge,
  } = reply
  else {
    panic!("expected challenge")
  };
  let answer = store_and_respond(
    &imported.device,
    &mut Slot::default(),
    &imported.context.binding(),
    &input::<StorageChallenge>(&challenge).unwrap(),
    &mut OsRng,
  )
  .unwrap();
  let activation::CheckWork::Verify(proof) = db
    .begin_storage_check(
      device,
      id,
      challenge_id.to_bytes(),
      &output(&answer).unwrap(),
      [tag + 3; 32],
      AT,
    )
    .unwrap()
  else {
    panic!("expected a newly consumed proof")
  };
  let result = db.verify_storage_check(*proof, &FixedClock);
  if account == ACCOUNT {
    assert!(matches!(result.unwrap(), EnrollmentReply::Active { .. }));
  } else {
    failure(result, ErrorCode::KeyInUse);
    let request = TakeoverRequest {
      op_id: hex([tag + 4; 32]),
      proof: output(&imported.takeover).unwrap(),
      expires_at: AT + LIFETIME,
    };
    let ticket = db
      .takeover(device, id, &request, &operation, ORIGIN, AT)
      .unwrap();
    assert_eq!(ticket.transfer.state, TransferState::Pending);
    assert_eq!(ticket.transfer.effective_at, AT);
  }
  (row, imported.device.public_key().to_bytes(), key)
}

#[test]
fn transfer_crash_keeps_main_atomic_and_replays_committed_tombstones() {
  for (stage, committed) in [("before_main_commit", false), ("main_committed", true)] {
    let scenario = TransferFixture::new();
    scenario.files.crash(stage, Some("transfer"));
    let mut db = scenario.files.open();
    let owner = if committed { NEW_ACCOUNT } else { ACCOUNT };
    assert_eq!(
      transfers::owner_of(&db.main, &scenario.group).unwrap(),
      Some(owner)
    );
    let old = db.find_enrollment(&scenario.old.id).unwrap();
    let new = db.find_enrollment(&scenario.new.id).unwrap();
    assert_eq!(old.phase == Phase::Closed, committed);
    assert_eq!(new.phase == Phase::Active, committed);
    assert_eq!(
      db.pair_revoked(&old.account, &old.recipient, &scenario.old_pair)
        .unwrap(),
      committed
    );
    let state = db
      .main
      .query_row("SELECT state FROM transfers", [], |row| {
        row.get::<_, String>(0)
      })
      .unwrap();
    assert_eq!(state, if committed { "completed" } else { "pending" });
    let facts = db
      .local
      .prepare(
        "SELECT kind, state, occurred_at, actor FROM audit_outbox
       WHERE kind IN ('transfer_in', 'transfer_out') ORDER BY kind",
      )
      .unwrap()
      .query_map([], |row| {
        Ok((
          row.get::<_, String>(0)?,
          row.get::<_, String>(1)?,
          row.get::<_, u64>(2)?,
          row.get::<_, Option<Id>>(3)?,
        ))
      })
      .unwrap()
      .collect::<rusqlite::Result<Vec<_>>>()
      .unwrap();
    assert_eq!(facts.len(), 2);
    assert!(
      facts
        .iter()
        .all(|(_, state, time, _)| state == if committed { "fact" } else { "gap" } && *time == AT)
    );
    assert_eq!(facts[1].3, None);
    assert_eq!(
      db.scopes_closed(&[Scope {
        subject: ACCOUNT,
        kind: CounterKind::Account
      }])
      .unwrap(),
      !committed
    );
    assert_eq!(
      db.scopes_closed(&[Scope {
        subject: NEW_ACCOUNT,
        kind: CounterKind::Account
      }])
      .unwrap(),
      !committed
    );
    if committed {
      assert_eq!(
        db.load_active_share(&new).unwrap().public_key().to_bytes(),
        scenario.group
      );
      db.maintain_enrollment_state(AT).unwrap();
    }
  }
}

#[test]
fn restoring_older_main_without_transfer_receipt_keeps_both_sides_closed() {
  for stage in ["before_main_commit", "main_committed"] {
    let scenario = TransferFixture::new();
    scenario.files.crash(stage, Some("transfer"));
    scenario.files.restore();
    let mut db = scenario.files.open();
    assert!(db.in_safe_mode());
    assert!(db.confirm_restore(AT).unwrap());
    for subject in [ACCOUNT, NEW_ACCOUNT] {
      assert!(
        db.scopes_closed(&[Scope {
          subject,
          kind: CounterKind::Account
        }])
        .unwrap()
      );
    }
    assert_eq!(
      db.local
        .query_row("SELECT count(*) FROM intent", [], |r| r.get::<_, u32>(0))
        .unwrap(),
      1
    );
    assert!(db.maintain_enrollment_state(AT).is_err());
    assert_eq!(
      transfers::owner_of(&db.main, &scenario.group).unwrap(),
      Some(ACCOUNT)
    );
  }
}

#[test]
fn publish_registry_keeps_completed_recovery_after_kit_revocation() {
  let (_files, mut db) = fixture();
  let kit = DeviceKey::generate(&mut OsRng).public_key();
  let browser = DeviceKey::generate(&mut OsRng).public_key();
  let enrollment = [42; 32];
  let old_pair = [43; 32];
  let new_pair = [44; 32];
  db.main.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state, kit_generation, revocation_at)
     VALUES (?1, ?3, 'kit', ?4, 0, 'revocation_pending', 1, ?4),
            (?2, ?3, 'browser', ?4, 0, 'active', NULL, NULL)",
    params![kit.to_bytes(), browser.to_bytes(), ACCOUNT, AT],
  ).unwrap();
  db.main.execute(
    "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase, expires_at,
      source_pair, list_version, pair_id, ticket, recovery_source)
     VALUES (?1, ?2, ?3, ?4, 'user', 'reshare', 'active', ?5, ?6, 1, ?7, X'', 1)",
    params![enrollment, ACCOUNT, kit.to_bytes(), browser.to_bytes(), AT, old_pair, new_pair],
  ).unwrap();
  let initial = bump(&db.main, ACCOUNT, CounterKind::Membership, Vec::new()).unwrap();
  db.tracked(&[initial], |_| Ok(())).unwrap();
  {
    let registry = publish::SqlPublishRegistry::new(&db.main, &db.local, AT - 1);
    let roles = registry.roles(&ACCOUNT, 1).unwrap();
    assert_eq!(roles.browsers, [browser]);
    assert_eq!(roles.kits, [kit]);
  }
  assert!(
    publish::SqlPublishRegistry::new(&db.main, &db.local, AT)
      .roles(&ACCOUNT, 1)
      .is_err()
  );
  db.maintain_enrollment_state(AT).unwrap();
  let registry = publish::SqlPublishRegistry::new(&db.main, &db.local, AT);
  assert!(registry.roles(&ACCOUNT, 1).is_err());
  assert_eq!(registry.roles(&ACCOUNT, 2).unwrap().kits.len(), 0);
  let facts = registry.recovery(&enrollment).unwrap().unwrap();
  assert_eq!(facts.source_device, kit);
  assert_eq!(facts.source_pair, PairId::from_bytes(old_pair));
  assert_eq!(facts.result_pair, PairId::from_bytes(new_pair));
  assert!(
    facts.source_could_recover_at_activation && facts.result_active && facts.new_device_is_browser
  );
}
