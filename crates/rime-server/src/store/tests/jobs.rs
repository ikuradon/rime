use rime_api::LeaseRef;
use rime_core::Zeroizing;
use std::time::Instant;

use super::*;
use crate::store::jobs::{
  ClaimPairs, JobAccess, JobError, OutboundJobInput, SignIntent, SignPurpose,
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
  fixture(db);
  db.main
    .execute(
      "INSERT INTO jobs (id, account_id, signer_key, client_key, outbound_device, deadline, state,
      fence, lease_id, device_key, signer_pair, lease_expires_at, client_generation, sync_head)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'leased', 1, ?7, ?5, ?8, ?9, 0, 0)",
      params![
        JOB,
        TARGET,
        SIGNER,
        CLIENT,
        DEVICE,
        NOW + 120,
        LEASE,
        PAIR,
        NOW + 30
      ],
    )
    .unwrap();
  db.offer_job_nonce(&access(), SignPurpose::Response, vec![5], NONCE, NOW)
    .unwrap()
    .nonce_id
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

pub(super) fn crash_after_job_t1(db: &mut Database, round: Id) {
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
  let (nonce, purpose, guard) = {
    let mut db = files.open();
    let nonce = fixture_round(&mut db);
    let purpose: String = db
      .main
      .query_row(
        "SELECT purpose FROM nonce_refs WHERE nonce_id = ?1",
        [nonce],
        |row| row.get(0),
      )
      .unwrap();
    let guard = NonceGuard {
      epoch: db.nonce_epoch().unwrap(),
      scopes: vec![Scope {
        subject: TARGET,
        kind: CounterKind::Account,
      }],
      source: Some((TARGET, DEVICE, PAIR)),
    };
    (nonce, purpose, guard)
  };
  let store = Store::open(&files.directory(), &files.key()).unwrap();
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
  let old_round = {
    let mut db = files.open();
    fixture_round(&mut db)
  };
  files.crash("job_t1", Some(Hex32::from_bytes(&old_round).as_str()));
  {
    // Open directly before normal startup invalidates the crashed lease.
    let local = Connection::open(files.directory().join("local.db")).unwrap();
    let main = Connection::open(files.directory().join("main.db")).unwrap();
    assert_eq!(count(&local, "secret_nonces"), 0);
    assert_eq!(count(&main, "job_responses"), 0);
    let consumed: bool = main
      .query_row(
        "SELECT consumed FROM nonce_refs WHERE nonce_id = ?1",
        [old_round],
        |r| r.get(0),
      )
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
  }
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
