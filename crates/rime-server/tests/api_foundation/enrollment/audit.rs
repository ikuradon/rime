use rime_api::{
  SecurityChange, SecurityChanges, SecurityCursor, SecurityEventKind, SecurityGapReason,
};
use rusqlite::params;
use serde_json::Value;
use sha2::{Digest as _, Sha256};

use super::*;

const PATH: &str = "/v1/security-changes/after/";
const RETENTION: u64 = 30 * 24 * 60 * 60;

pub(super) async fn read(
  app: &Router,
  key: &DeviceKey,
  cursor: &str,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  signed_at(app, key, "GET", &format!("{PATH}{cursor}"), vec![], now).await
}

pub(super) async fn page(app: &Router, key: &DeviceKey, cursor: &str, now: u64) -> SecurityChanges {
  ok(&read(app, key, cursor, now).await)
}

fn local(files: &Files) -> Connection {
  Connection::open(files.data().join("local.db")).unwrap()
}

#[tokio::test]
async fn audit_feed_returns_only_confirmed_public_facts_and_their_digests() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  let account = create(&app, &device).await;
  let nsec = Zeroizing::new(
    nostr::prelude::Keys::generate()
      .secret_key()
      .to_bech32()
      .unwrap(),
  );
  let (ticket, share, raw_share) = prepare_import(&app, &device, &nsec).await;
  activate(&app, &device, &ticket, &share).await;

  // Confirmed enrollment alone does not let a device with only A read.
  failure(
    &read(&app, &device, "0", NOW).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let (b_ticket, b) = dkg(&app, &device, KeyPurpose::Signer).await;
  activate(&app, &device, &b_ticket, &b).await;
  let push = subscription();
  assert_eq!(
    signed(&app, &device, "PUT", SELF_PUSH, json(&push)).await.0,
    StatusCode::NO_CONTENT,
  );
  let _job = jobs::LeaseProbe::start(&files, &store, &app, &device, true).await;

  let path = format!("{PATH}0");
  let auth = sign(&device, "GET", &path, &[], NOW).to_header();
  let response = app
    .clone()
    .oneshot(request("GET", &path, Some(&auth), vec![], 1))
    .await
    .unwrap();
  assert_eq!(response.status(), StatusCode::OK);
  assert_eq!(response.headers()["cache-control"], "private, no-store");
  let body = response.into_body().collect().await.unwrap().to_bytes();
  let feed: Value = serde_json::from_slice(&body).unwrap();
  let parsed: SecurityChanges = serde_json::from_value(feed.clone()).unwrap();
  let key = key_id(&device);
  let roster: DeviceList = ok(&signed(&app, &device, "GET", DEVICES, vec![]).await);
  // Compare the actual response, including the set of fields, against the public projection.
  let source = |kind: &str, identity: &Hex32| {
    let canonical = serde_json::to_vec(&[
      "rime/security-event/v1",
      account.as_str(),
      kind,
      identity.as_str(),
    ])
    .unwrap();
    Hex32::from_bytes(&Sha256::digest(canonical).into())
  };
  assert_eq!(
    feed,
    serde_json::json!({
      "end_cursor": parsed.end_cursor,
      "end_seq": 2,
      "oldest_available_seq": 1,
      "entries": [
        { "kind": "fact", "seq": 1, "source_id": source("key_imported", &ticket.enrollment_id),
          "event_kind": "key_imported", "occurred_at": NOW, "actor": key, "target": roster.user_key },
        { "kind": "fact", "seq": 2, "source_id": source("device_added", &key),
          "event_kind": "device_added", "occurred_at": NOW, "actor": key, "target": key }
      ],
    })
  );
  for marker in [
    nsec.as_bytes(),
    &*raw_share,
    b"test browser",
    b"revocation probe",
    push.subscription.endpoint.as_bytes(),
    push.subscription.keys.auth.as_str().as_bytes(),
    ticket.enrollment_id.as_str().as_bytes(),
    account.as_str().as_bytes(),
  ] {
    assert!(!body.windows(marker.len()).any(|window| window == marker));
  }
}

#[tokio::test]
async fn audit_cursor_rejects_tampering_future_and_other_accounts_but_can_replay() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  let other = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let unknown = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &device).await;
  activate_account(&app, &other).await;
  let first = page(&app, &device, "0", NOW).await;

  kits::add(&app, &device, &second, &pairs, DeviceKind::Browser, None).await;
  let cursor = first.end_cursor.as_str();
  let next = page(&app, &device, cursor, NOW).await;
  assert!(matches!(&next.entries[..], [SecurityChange::Fact {
    seq: 2, target, event_kind: SecurityEventKind::DeviceAdded, ..
  }] if *target == key_id(&second)));
  assert_eq!(page(&app, &second, cursor, NOW).await, next);
  let tip = page(&app, &device, next.end_cursor.as_str(), NOW).await;
  assert_eq!(tip.entries, []);
  assert_eq!(tip.end_cursor, next.end_cursor);
  assert_eq!(page(&app, &device, cursor, NOW).await, next);

  let mut bytes = first.end_cursor.to_bytes();
  bytes[8] ^= 1;
  let bad_tag = SecurityCursor::from_bytes(&bytes);
  let mut bytes = first.end_cursor.to_bytes();
  bytes[7] = 2; // An issued position, with the MAC from an older position.
  let bad_position = SecurityCursor::from_bytes(&bytes);
  bytes[7] = 99;
  let future = SecurityCursor::from_bytes(&bytes);
  for cursor in [
    bad_tag.as_str(),
    bad_position.as_str(),
    future.as_str(),
    "1",
    "00",
    "bad/path",
  ] {
    failure(
      &read(&app, &device, cursor, NOW).await,
      StatusCode::BAD_REQUEST,
      ErrorCode::BadRequest,
    );
  }
  failure(
    &read(&app, &other, cursor, NOW).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
  let own = page(&app, &other, "0", NOW).await;
  assert!(
    matches!(&own.entries[..], [SecurityChange::Fact { target, .. }] if *target == key_id(&other))
  );
  assert_ne!(own.end_cursor, first.end_cursor);
  failure(
    &read(&app, &unknown, "0", NOW).await,
    StatusCode::UNAUTHORIZED,
    ErrorCode::Unauthorized,
  );

  let revoked: RevokeDeviceResponse =
    ok(&signed(&app, &device, "POST", &revoke_path(&second), b"{}".to_vec()).await);
  assert_eq!(revoked.state, DeviceState::Revoked);
  failure(
    &read(&app, &second, next.end_cursor.as_str(), NOW).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );

  // Same-account cursors remain valid when KMS rotates and retires its old envelope key.
  store.rotate_keys(files.clock.clone()).await.unwrap();
  assert_eq!(store.retire_keys(NOW + RETENTION + 1).await.unwrap(), 1);
  drop((app, store));
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let reread = page(&app, &device, next.end_cursor.as_str(), NOW).await;
  assert!(matches!(
    &reread.entries[..],
    [SecurityChange::Fact {
      seq: 3,
      event_kind: SecurityEventKind::DeviceRevoked,
      ..
    }]
  ));
}

// Install outbox states at the page/restore boundaries without manufacturing public tokens.
fn seed(files: &Files, account: &Hex32, rows: impl IntoIterator<Item = (u64, &'static str, u64)>) {
  let mut local = local(files);
  let tx = local.transaction().unwrap();
  for (seq, state, time) in rows {
    let identity = Sha256::digest(seq.to_be_bytes());
    let target = [3_u8; 32];
    let operation = [4_u8; 32];
    let fact = matches!(state, "fact" | "pending");
    tx.execute(
      "INSERT INTO audit_outbox VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)",
      params![
        account.to_bytes(),
        seq,
        (state == "pending").then_some(operation),
        &identity[..],
        fact.then_some("device_added"),
        time,
        fact.then_some(target),
        state,
      ],
    )
    .unwrap();
    tx.execute(
      "INSERT INTO audit_cursors VALUES (?1, ?2) ON CONFLICT(account_id)
       DO UPDATE SET issued_through = excluded.issued_through",
      params![account.to_bytes(), seq],
    )
    .unwrap();
  }
  tx.commit().unwrap();
}

#[tokio::test]
async fn audit_feed_limits_pages_and_stops_before_pending_while_skipping_aborts() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &device).await;
  let roster: DeviceList = ok(&signed(&app, &device, "GET", DEVICES, vec![]).await);
  seed(
    &files,
    &roster.account_id,
    (2..=106).map(|seq| {
      let state = match seq {
        101 | 103 => "aborted",
        104 => "pending",
        _ => "fact",
      };
      (seq, state, NOW)
    }),
  );
  let first = page(&app, &device, "0", NOW).await;
  assert_eq!(first.entries.len(), 100);
  assert_eq!(first.end_seq, 101);
  assert!(matches!(
    first.entries.last(),
    Some(SecurityChange::Fact { seq: 100, .. })
  ));
  let second = page(&app, &device, first.end_cursor.as_str(), NOW).await;
  assert!(matches!(
    &second.entries[..],
    [SecurityChange::Fact { seq: 102, .. }]
  ));
  assert_eq!(second.end_seq, 103);
  let waiting = page(&app, &device, second.end_cursor.as_str(), NOW).await;
  assert_eq!(waiting.entries, []);
  assert_eq!(waiting.end_cursor, second.end_cursor);

  local(&files)
    .execute("UPDATE audit_outbox SET state = 'fact' WHERE seq = 104", [])
    .unwrap();
  let resumed = page(&app, &device, waiting.end_cursor.as_str(), NOW).await;
  assert_eq!(resumed.entries.len(), 3);
  assert!(matches!(
    resumed.entries.first(),
    Some(SecurityChange::Fact { seq: 104, .. })
  ));
  // A genuine token ahead of the visible prefix must also be rejected.
  local(&files)
    .execute(
      "UPDATE audit_outbox SET state = 'pending' WHERE seq = 104",
      [],
    )
    .unwrap();
  failure(
    &read(&app, &device, resumed.end_cursor.as_str(), NOW).await,
    StatusCode::BAD_REQUEST,
    ErrorCode::BadRequest,
  );
}

#[tokio::test]
async fn audit_feed_preserves_positions_through_main_restore_and_reports_retention() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let pairs = activate_account(&app, &device).await;
  let roster: DeviceList = ok(&signed(&app, &device, "GET", DEVICES, vec![]).await);
  let saved = page(&app, &device, "0", NOW).await;
  let backup = files.root.join("before-unresolved.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  seed(
    &files,
    &roster.account_id,
    [(2, "pending", NOW), (3, "pending", NOW)],
  );
  drop((app, store));

  fs::copy(backup, files.data().join("main.db")).unwrap();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  failure(
    &read(&app, &device, saved.end_cursor.as_str(), NOW).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(store.confirm_restore().await.unwrap());
  let after = page(&app, &device, saved.end_cursor.as_str(), NOW).await;
  assert_eq!(
    after.entries,
    [SecurityChange::Gap {
      from_seq: 2,
      through_seq: 3,
      reason: SecurityGapReason::UnresolvedRestore,
    }]
  );
  kits::add(&app, &device, &second, &pairs, DeviceKind::Browser, None).await;
  assert!(
    matches!(&page(&app, &device, after.end_cursor.as_str(), NOW).await.entries[..],
      [SecurityChange::Fact { seq: 4, target, .. }] if *target == key_id(&second)
    )
  );
  let now = NOW + RETENTION;
  seed(&files, &roster.account_id, [(5, "fact", now)]);
  files.clock.set(now);
  let old = page(&app, &device, "0", now).await;
  assert_eq!(old.oldest_available_seq, Some(5));
  assert!(matches!(
    &old.entries[..],
    [
      SecurityChange::Gap {
        from_seq: 1,
        through_seq: 1,
        reason: SecurityGapReason::Retention
      },
      SecurityChange::Gap {
        from_seq: 2,
        through_seq: 3,
        reason: SecurityGapReason::UnresolvedRestore
      },
      SecurityChange::Gap {
        from_seq: 4,
        through_seq: 4,
        reason: SecurityGapReason::Retention
      },
      SecurityChange::Fact { seq: 5, .. },
    ]
  ));
}

#[tokio::test]
async fn audit_feed_bounds_compacted_ranges_and_advances_across_empty_pages() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let device = DeviceKey::generate(&mut OsRng);
  activate_account(&app, &device).await;
  let roster: DeviceList = ok(&signed(&app, &device, "GET", DEVICES, vec![]).await);
  seed(
    &files,
    &roster.account_id,
    (2..=1025).map(|seq| (seq, "retention", NOW)),
  );
  let now = NOW + RETENTION;
  files.clock.set(now);
  let first = page(&app, &device, "0", now).await;
  assert_eq!(first.oldest_available_seq, None);
  assert_eq!(
    first.entries,
    [SecurityChange::Gap {
      from_seq: 1,
      through_seq: 1024,
      reason: SecurityGapReason::Retention,
    }]
  );
  let second = page(&app, &device, first.end_cursor.as_str(), now).await;
  assert_eq!(
    second.entries,
    [SecurityChange::Gap {
      from_seq: 1025,
      through_seq: 1025,
      reason: SecurityGapReason::Retention,
    }]
  );
  seed(&files, &roster.account_id, [(1026, "aborted", NOW)]);
  let empty = page(&app, &device, second.end_cursor.as_str(), now).await;
  assert_eq!(empty.entries, []);
  assert_eq!(empty.end_seq, 1026);
  assert_ne!(empty.end_cursor, second.end_cursor);
  assert_eq!(
    page(&app, &device, empty.end_cursor.as_str(), now).await,
    empty
  );
}
