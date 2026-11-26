use std::cell::Cell;

use nostr::nips::nip19::ToBech32 as _;
use rime_core::device::{
  ShareStore, StorageChallenge, StoreError, dkg_part1 as device_part1, import_nsec,
  store_and_respond,
};

use super::*;
use crate::store::{Tombstone, tests::Files};

const AT: u64 = 1_790_000_000;
const ACCOUNT: Id = [21; 32];
const DEVICE: Id = [22; 32];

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
