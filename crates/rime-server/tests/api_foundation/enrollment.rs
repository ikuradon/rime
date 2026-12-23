#[path = "jobs.rs"]
mod jobs;
#[path = "sync.rs"]
mod sync;

use std::collections::HashMap;

use nostr::nips::nip19::ToBech32 as _;
use rime_api::{
  B64, DeviceKind, DeviceList, DeviceState, EnrollmentMessage as Message, EnrollmentReply as Reply,
  EnrollmentSpec, EnrollmentStart, EnrollmentTicket, KeyPurpose, NewDeviceBundle, PairState,
  PendingEnrollments, PushKeys, PutPushSubscription, RevocationNotice, RevokeDeviceResponse,
  WebPushSubscription,
};
use rime_core::{
  KeyPurpose as CorePurpose, PairId, PairShare, PublicKey, Role, Zeroizing,
  device::{
    DeviceDkg, DkgContext, EnrollmentBinding, EnrollmentContext, ForNewDevice, PairingSecret,
    ServerCommitment, ShareStore, StorageChallenge, StoreError, Wire, dkg_part1, dkg_part2,
    dkg_part3, import_nsec, known_shares_digest, open_box, reshare_device_start,
    reshare_new_device_finish, seal, store_and_respond,
  },
};
use serde::{Serialize, de::DeserializeOwned};

use super::*;

#[path = "enrollment/audit.rs"]
mod audit;
#[path = "enrollment/kits.rs"]
mod kits;
#[path = "enrollment/pairings.rs"]
mod pairings;
#[path = "enrollment/push.rs"]
mod push;
#[path = "enrollment/status_migration.rs"]
mod status_migration;
#[path = "enrollment/transfers.rs"]
mod transfers;

fn revoke_path(key: &DeviceKey) -> String {
  format!("{DEVICES}/{}/revoke", key_id(key).as_str())
}

fn subscription() -> PutPushSubscription {
  PutPushSubscription {
    subscription: WebPushSubscription {
      endpoint: "https://127.0.0.1:9443/v1/device".into(),
      keys: PushKeys {
        p256dh: B64::try_from(vapid()).unwrap(),
        auth: B64::try_from(URL_SAFE_NO_PAD.encode([9; 16])).unwrap(),
      },
    },
  }
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "keeps the revocation fault and replay in one scenario"
)]
async fn revocation_tombstone_blocks_real_source_and_replays_atomically_with_push_snapshot() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let child = DeviceKey::generate(&mut OsRng);
  let pending = DeviceKey::generate(&mut OsRng);
  let (a, b) = activate_account(&app, &creator).await;
  let reshared_a = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&child, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &creator,
    &child,
    &a,
  );
  let reshared_b = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&child, &b, KeyPurpose::Signer, &known(&b)),
    )
    .await,
    &creator,
    &child,
    &b,
  );
  let child_a = contribute(&app, &creator, &child, &reshared_a).await;
  let child_b = contribute(&app, &creator, &child, &reshared_b).await;
  activate(&app, &child, &reshared_a.ticket, &child_a).await;
  activate(&app, &child, &reshared_b.ticket, &child_b).await;
  for _ in 0..2 {
    assert_eq!(
      signed(&app, &creator, "PUT", SELF_PUSH, json(&subscription()))
        .await
        .0,
      StatusCode::NO_CONTENT
    );
  }
  assert_eq!(
    signed(&app, &creator, "DELETE", SELF_PUSH, vec![]).await.0,
    StatusCode::NO_CONTENT
  );
  assert_eq!(
    signed(&app, &creator, "PUT", SELF_PUSH, json(&subscription()))
      .await
      .0,
    StatusCode::NO_CONTENT
  );

  let known_b = [known(&b)[0], known(&child_b)[0]];
  let in_progress = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&pending, &b, KeyPurpose::Signer, &known_b),
    )
    .await,
    &creator,
    &pending,
    &b,
  );
  let new_b = contribute(&app, &creator, &pending, &in_progress).await;
  let proof = answer(&app, &pending, &in_progress.ticket, &new_b).await;

  let db = sql(&files);
  db.execute_batch(
    "CREATE TRIGGER fail_revoke BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'test tombstone replay'); END;",
  )
  .unwrap();
  let revoke = revoke_path(&creator);
  failure(
    &signed(&app, &child, "POST", &revoke, b"{}".to_vec()).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(row_count(&db, "SELECT count(*) FROM tombstones"), 0);
  assert!(
    store
      .pair_revoked(
        in_progress.ticket.account_id.to_bytes(),
        creator.public_key().to_bytes(),
        b.share.pair_id().to_bytes()
      )
      .await
      .unwrap()
  );
  failure(
    &signed(&app, &creator, "GET", DEVICES, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  failure(
    &message(&app, &pending, &in_progress.ticket, &proof).await,
    StatusCode::GONE,
    ErrorCode::EnrollmentClosed,
  );
  assert_eq!(
    row_count(&db, "SELECT count(*) FROM nonce_refs WHERE consumed = 0"),
    1
  );

  db.execute_batch("DROP TRIGGER fail_revoke").unwrap();
  let applied: RevokeDeviceResponse =
    ok(&signed(&app, &child, "POST", &revoke, b"{}".to_vec()).await);
  let notice: RevocationNotice = ok(&signed(&app, &creator, "GET", REVOCATION, vec![]).await);
  assert_eq!(applied.revoked_pairs, notice.revoked_pairs);
  assert_eq!(applied.revoked_pairs.len(), 2);
  assert_eq!(phase(&files, &in_progress.ticket), "closed");
  assert_eq!(row_count(&db, "SELECT count(*) FROM nonce_refs"), 2); // Child's consumed A and B.
  assert_eq!(
    row_count(
      &db,
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    2
  );
  assert_eq!(row_count(&db, "SELECT version FROM revocation_push"), 3);
  assert_eq!(
    row_count(
      &db,
      "SELECT count(*) FROM sealed_records WHERE purpose = 'device-push'"
    ),
    0
  );
  let list: DeviceList = ok(&signed(&app, &child, "GET", DEVICES, vec![]).await);
  let revoked = list
    .devices
    .iter()
    .find(|row| row.device_key == key_id(&creator))
    .unwrap();
  assert_eq!(revoked.state, DeviceState::Revoked);
  assert!(
    revoked
      .pairs
      .iter()
      .all(|pair| pair.state == PairState::Revoked)
  );
  assert_eq!(
    applied,
    ok(&signed(&app, &child, "POST", &revoke, b"{}".to_vec()).await)
  );
  assert_eq!(row_count(&db, "SELECT count(*) FROM revocation_push"), 1);
}

#[tokio::test]
async fn revocation_and_t2_cannot_leave_a_share_active_for_the_revoked_device() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  let reshare = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&added, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &creator,
    &added,
    &a,
  );
  let new_a = contribute(&app, &creator, &added, &reshare).await;
  let proof = answer(&app, &added, &reshare.ticket, &new_a).await;
  let path = revoke_path(&added);
  let (activated, revoked) = tokio::join!(
    message(&app, &added, &reshare.ticket, &proof),
    signed(&app, &creator, "POST", &path, b"{}".to_vec()),
  );
  match activated.0 {
    StatusCode::OK => assert!(matches!(ok::<Reply>(&activated), Reply::Active { .. })),
    StatusCode::FORBIDDEN => failure(&activated, StatusCode::FORBIDDEN, ErrorCode::Forbidden),
    _ => failure(&activated, StatusCode::GONE, ErrorCode::EnrollmentClosed),
  }
  let revoked: RevokeDeviceResponse = ok(&revoked);
  assert_eq!(
    revoked.revoked_pairs,
    vec![Hex32::from_bytes(&new_a.share.pair_id().to_bytes())]
  );
  assert_eq!(phase(&files, &reshare.ticket), "closed");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    2
  );
}

#[tokio::test]
async fn operation_ids_conflict_across_bodies_and_paths() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let spec = EnrollmentSpec::Dkg {
    purpose: KeyPurpose::User,
  };
  let op_id = op();
  let mut start_request = rime_api::StartEnrollmentRequest {
    op_id: op_id.clone(),
    spec,
  };
  let started = signed(&app, &key, "POST", START, json(&start_request)).await;
  let first: EnrollmentTicket = ok(&started);
  assert_eq!(
    started,
    signed(&app, &key, "POST", START, json(&start_request)).await
  );
  start_request.spec = EnrollmentSpec::Import {};
  failure(
    &signed(&app, &key, "POST", START, json(&start_request)).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert!(matches!(
    ok::<Reply>(&message(&app, &key, &first, &Message::Cancel {}).await),
    Reply::Cancelled {}
  ));

  let (a, _) = dkg(&app, &key, KeyPurpose::User).await;
  let (b, _) = dkg(&app, &key, KeyPurpose::Signer).await;
  failure(
    &message(&app, &key, &a, &Message::StorageChallenge { op_id }).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let issue = Message::StorageChallenge { op_id: op() };
  let answer = message(&app, &key, &a, &issue).await;
  assert!(matches!(
    ok::<Reply>(&answer),
    Reply::StorageChallenge { .. }
  ));
  assert_eq!(answer, message(&app, &key, &a, &issue).await);
  failure(
    &message(&app, &key, &b, &issue).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
}

#[tokio::test]
async fn invalid_storage_checks_replay_and_close_at_the_failure_limit() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let (ticket, pair) = dkg(&app, &key, KeyPurpose::User).await;
  for i in 0..5 {
    let Message::StorageCheck {
      challenge_id,
      check,
    } = answer(&app, &key, &ticket, &pair).await
    else {
      panic!("expected proof")
    };
    let mut bytes = URL_SAFE_NO_PAD.decode(check.as_str()).unwrap();
    // Change only the scalar of the test signature share, preserving the challenge.
    *bytes.last_mut().unwrap() ^= 1;
    let invalid = Message::StorageCheck {
      challenge_id,
      check: B64::try_from(URL_SAFE_NO_PAD.encode(bytes)).unwrap(),
    };
    let failure_response = message(&app, &key, &ticket, &invalid).await;
    if i == 4 {
      failure(
        &failure_response,
        StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::RateLimited,
      );
    } else {
      failure(
        &failure_response,
        StatusCode::UNPROCESSABLE_ENTITY,
        ErrorCode::CheckFailed,
      );
    }
    assert_eq!(
      failure_response,
      message(&app, &key, &ticket, &invalid).await
    );
  }
  assert_eq!(phase(&files, &ticket), "closed");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-pending'"
    ),
    0
  );
}

const DEVICES: &str = "/v1/devices";
const START: &str = "/v1/enrollments";
const SELF_ENROLLMENTS: &str = "/v1/devices/self/enrollments";
const SELF_PUSH: &str = "/v1/devices/self/push";
const REVOCATION: &str = "/v1/devices/self/revocation";

#[tokio::test]
async fn reshare_bundle_is_volatile_and_pending_id_stays_closed_after_restart() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  let ticket = start(
    &app,
    &creator,
    reshare_spec(&added, &a, KeyPurpose::User, &known(&a)),
  )
  .await;
  let enrollment = reshare(ticket, &creator, &added, &a);
  let pair = contribute(&app, &creator, &added, &enrollment).await;
  let proof = answer(&app, &added, &enrollment.ticket, &pair).await;
  let bundle_path = format!(
    "{START}/{}/new-device",
    enrollment.ticket.enrollment_id.as_str()
  );
  let before_restart = signed(&app, &added, "GET", &bundle_path, vec![]).await;
  let bundle: NewDeviceBundle = ok(&before_restart);
  assert_eq!(
    before_restart,
    signed(&app, &added, "GET", &bundle_path, vec![]).await
  );
  // Check the main database as well as the WAL, where the current rows live.
  let bytes = URL_SAFE_NO_PAD.decode(bundle.from_server.as_str()).unwrap();
  for path in [
    files.data().join("main.db"),
    files.data().join("main.db-wal"),
  ] {
    let file = fs::read(path).unwrap();
    assert!(!file.windows(bytes.len()).any(|window| window == bytes));
  }
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose NOT IN ('enrollment-pending', 'enrollment-share', 'enrollment-active')"
    ),
    0
  );
  drop(app);

  for _ in 0..2 {
    let app = files.app(files.store(), ORIGIN, Registration::Open);
    assert_eq!(phase(&files, &enrollment.ticket), "closed");
    for response in [
      message(&app, &creator, &enrollment.ticket, &enrollment.contribution).await,
      message(&app, &added, &enrollment.ticket, &proof).await,
      signed(&app, &added, "GET", &bundle_path, vec![]).await,
    ] {
      failure(&response, StatusCode::GONE, ErrorCode::EnrollmentClosed);
    }
  }
}

#[tokio::test]
async fn enrollment_capacity_counts_live_rows_and_releases_them_at_fifteen_minutes() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  let mut tickets = Vec::new();
  for _ in 0..16 {
    let added = DeviceKey::generate(&mut OsRng);
    tickets.push(
      start(
        &app,
        &creator,
        reshare_spec(&added, &a, KeyPurpose::User, &known(&a)),
      )
      .await,
    );
  }
  let added = DeviceKey::generate(&mut OsRng);
  let body = start_body(reshare_spec(&added, &a, KeyPurpose::User, &known(&a)));
  failure(
    &signed(&app, &creator, "POST", START, body.clone()).await,
    StatusCode::TOO_MANY_REQUESTS,
    ErrorCode::RateLimited,
  );
  files.clock.set(NOW + 900);
  let next: EnrollmentTicket = ok(&signed_at(&app, &creator, "POST", START, body, NOW + 900).await);
  assert_eq!(next.expires_at, NOW + 1800);
  for ticket in tickets {
    assert_eq!(phase(&files, &ticket), "closed");
  }
}

fn wire(value: &impl Wire) -> B64 {
  B64::try_from(URL_SAFE_NO_PAD.encode(value.to_bytes().unwrap())).unwrap()
}

fn decoded<T: Wire>(value: &B64) -> T {
  T::from_bytes(&URL_SAFE_NO_PAD.decode(value.as_str()).unwrap()).unwrap()
}

fn key_id(key: &DeviceKey) -> Hex32 {
  Hex32::from_bytes(&key.public_key().to_bytes())
}

fn op() -> Hex32 {
  Hex32::from_bytes(&random())
}

fn ok<T: DeserializeOwned>(response: &(StatusCode, Vec<u8>)) -> T {
  assert_eq!(
    response.0,
    StatusCode::OK,
    "{:?}",
    String::from_utf8_lossy(&response.1)
  );
  serde_json::from_slice(&response.1).unwrap()
}

async fn signed(
  app: &Router,
  key: &DeviceKey,
  method: &str,
  path: &str,
  body: Vec<u8>,
) -> (StatusCode, Vec<u8>) {
  signed_at(app, key, method, path, body, NOW).await
}

async fn signed_at(
  app: &Router,
  key: &DeviceKey,
  method: &str,
  path: &str,
  body: Vec<u8>,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  let header = sign(key, method, path, &body, now).to_header();
  send(app, request(method, path, Some(&header), body, 1)).await
}

async fn create(app: &Router, key: &DeviceKey) -> Hex32 {
  created(&post(app, key, &account_body(key, None), NOW, 1).await).account_id
}

fn start_body(spec: EnrollmentSpec) -> Vec<u8> {
  serde_json::to_vec(&rime_api::StartEnrollmentRequest { op_id: op(), spec }).unwrap()
}

async fn start(app: &Router, key: &DeviceKey, spec: EnrollmentSpec) -> EnrollmentTicket {
  ok(&signed(app, key, "POST", START, start_body(spec)).await)
}

async fn message(
  app: &Router,
  key: &DeviceKey,
  ticket: &EnrollmentTicket,
  msg: &Message,
) -> (StatusCode, Vec<u8>) {
  signed(
    app,
    key,
    "POST",
    &message_path(ticket),
    serde_json::to_vec(msg).unwrap(),
  )
  .await
}

fn message_path(ticket: &EnrollmentTicket) -> String {
  format!("{START}/{}/messages", ticket.enrollment_id.as_str())
}

fn json(value: &impl Serialize) -> Vec<u8> {
  serde_json::to_vec(value).unwrap()
}

async fn dkg(app: &Router, key: &DeviceKey, purpose: KeyPurpose) -> (EnrollmentTicket, DeviceDkg) {
  let ticket = start(app, key, EnrollmentSpec::Dkg { purpose }).await;
  let ctx = dkg_context(&ticket);
  let (part1, package) = dkg_part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let first = Message::DkgRound1 {
    device_package: wire(&package),
  };
  let first_response = message(app, key, &ticket, &first).await;
  assert_eq!(first_response, message(app, key, &ticket, &first).await);
  let Reply::DkgRound1 { server_package } = ok(&first_response) else {
    panic!("expected round 1")
  };
  let (part2, package) = dkg_part2(part1, &decoded(&server_package)).unwrap();
  let second = Message::DkgRound2 {
    device_package: wire(&package),
  };
  let second_response = message(app, key, &ticket, &second).await;
  assert_eq!(second_response, message(app, key, &ticket, &second).await);
  let changed = Message::DkgRound2 {
    device_package: B64::try_from("AQ".to_owned()).unwrap(),
  };
  failure(
    &message(app, key, &ticket, &changed).await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let Reply::DkgRound2 { server_package } = ok(&second_response) else {
    panic!("expected round 2")
  };
  let pair = dkg_part3(part2, &decoded(&server_package)).unwrap();
  (ticket, pair)
}

fn dkg_context(ticket: &EnrollmentTicket) -> DkgContext {
  DkgContext {
    account: ticket.account_id.to_bytes(),
    enrollment_id: ticket.enrollment_id.to_bytes(),
    purpose: match ticket.purpose {
      KeyPurpose::User => CorePurpose::User,
      KeyPurpose::Signer => CorePurpose::Signer,
    },
  }
}

#[derive(Default)]
struct DeviceSlots(HashMap<PairId, Zeroizing<Vec<u8>>>);

impl ShareStore for DeviceSlots {
  fn write(&mut self, pair: PairId, bytes: &[u8]) -> Result<(), StoreError> {
    self.0.insert(pair, Zeroizing::new(bytes.to_vec()));
    Ok(())
  }
  fn read(&self, pair: PairId) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
    Ok(self.0.get(&pair).cloned())
  }
}

async fn challenge(
  app: &Router,
  key: &DeviceKey,
  ticket: &EnrollmentTicket,
  op_id: Hex32,
) -> (Hex32, StorageChallenge) {
  challenge_at(app, key, ticket, op_id, NOW).await
}

async fn challenge_at(
  app: &Router,
  key: &DeviceKey,
  ticket: &EnrollmentTicket,
  op_id: Hex32,
  now: u64,
) -> (Hex32, StorageChallenge) {
  let Reply::StorageChallenge {
    challenge_id,
    challenge,
  } = ok(
    &signed_at(
      app,
      key,
      "POST",
      &message_path(ticket),
      json(&Message::StorageChallenge { op_id }),
      now,
    )
    .await,
  )
  else {
    panic!("expected challenge")
  };
  (challenge_id, decoded(&challenge))
}

fn check(
  id: Hex32,
  challenge: &StorageChallenge,
  share: &PairShare,
  binding: &EnrollmentBinding,
) -> Message {
  let proof = store_and_respond(
    share,
    &mut DeviceSlots::default(),
    binding,
    challenge,
    &mut OsRng,
  )
  .unwrap();
  Message::StorageCheck {
    challenge_id: id,
    check: wire(&proof),
  }
}

async fn answer(
  app: &Router,
  key: &DeviceKey,
  ticket: &EnrollmentTicket,
  pair: &DeviceDkg,
) -> Message {
  answer_at(app, key, ticket, pair, NOW).await
}

async fn answer_at(
  app: &Router,
  key: &DeviceKey,
  ticket: &EnrollmentTicket,
  pair: &DeviceDkg,
  now: u64,
) -> Message {
  let (id, challenge) = challenge_at(app, key, ticket, op(), now).await;
  check(id, &challenge, &pair.share, &pair.binding)
}

async fn activate(app: &Router, key: &DeviceKey, ticket: &EnrollmentTicket, pair: &DeviceDkg) {
  let proof = answer(app, key, ticket, pair).await;
  assert_eq!(
    ok::<Reply>(&message(app, key, ticket, &proof).await),
    Reply::Active {
      pair_id: Hex32::from_bytes(&pair.share.pair_id().to_bytes())
    },
  );
}

async fn activate_account(app: &Router, key: &DeviceKey) -> (DeviceDkg, DeviceDkg) {
  create(app, key).await;
  let (a_ticket, a) = dkg(app, key, KeyPurpose::User).await;
  let (b_ticket, b) = dkg(app, key, KeyPurpose::Signer).await;
  activate(app, key, &a_ticket, &a).await;
  activate(app, key, &b_ticket, &b).await;
  (a, b)
}

fn reshare_spec(
  new_device: &DeviceKey,
  source: &DeviceDkg,
  purpose: KeyPurpose,
  known: &[[u8; 33]],
) -> EnrollmentSpec {
  EnrollmentSpec::Reshare {
    purpose,
    source_pair: Hex32::from_bytes(&source.share.pair_id().to_bytes()),
    new_device_key: key_id(new_device),
    new_device_name: "new browser".into(),
    new_device_kind: DeviceKind::Browser,
    known_shares_digest: Hex32::from_bytes(&known_shares_digest(known).unwrap()),
  }
}

struct Reshare {
  ticket: EnrollmentTicket,
  context: EnrollmentContext,
  contribution: Message,
  secret: PairingSecret,
}

fn reshare(
  ticket: EnrollmentTicket,
  initiator: &DeviceKey,
  recipient: &DeviceKey,
  source: &DeviceDkg,
) -> Reshare {
  let EnrollmentStart::Reshare {
    group_key,
    server_commitment,
    known_device_shares,
  } = &ticket.start
  else {
    panic!("expected reshare ticket")
  };
  let known: Vec<_> = known_device_shares
    .iter()
    .map(rime_api::Hex33::to_bytes)
    .collect();
  let context = EnrollmentContext {
    account: ticket.account_id.to_bytes(),
    purpose: source.share.purpose(),
    group_key: PublicKey::from_bytes(group_key.to_bytes()).unwrap(),
    source_pair: source.share.pair_id(),
    enrollment_id: ticket.enrollment_id.to_bytes(),
    new_device_key: recipient.public_key(),
    known_shares: known_shares_digest(&known).unwrap(),
  };
  let commitment: ServerCommitment = decoded(server_commitment);
  let (for_new, for_server) =
    reshare_device_start(&source.share, &context, commitment, &known, &mut OsRng).unwrap();
  let secret = PairingSecret::generate(&mut OsRng);
  let sealed = seal(
    initiator,
    recipient.public_key(),
    &secret,
    &context.enrollment_id,
    &for_new.to_bytes().unwrap(),
    &mut OsRng,
  )
  .unwrap();
  Reshare {
    ticket,
    context,
    secret,
    contribution: Message::ReshareContribution {
      for_server: wire(&for_server),
      sealed_for_new_device: rime_api::SealedBox {
        v: 1,
        sender_key: Hex32::from_bytes(&sealed.sender().to_bytes()),
        ciphertext: B64::try_from(URL_SAFE_NO_PAD.encode(sealed.ciphertext())).unwrap(),
      },
    },
  }
}

async fn contribute(
  app: &Router,
  initiator: &DeviceKey,
  recipient: &DeviceKey,
  reshare: &Reshare,
) -> DeviceDkg {
  contribute_at(app, initiator, recipient, reshare, NOW).await
}

async fn contribute_at(
  app: &Router,
  initiator: &DeviceKey,
  recipient: &DeviceKey,
  reshare: &Reshare,
  now: u64,
) -> DeviceDkg {
  let path = message_path(&reshare.ticket);
  let accepted = signed_at(
    app,
    initiator,
    "POST",
    &path,
    json(&reshare.contribution),
    now,
  )
  .await;
  let Reply::Accepted { pair_id } = ok(&accepted) else {
    panic!("expected accepted")
  };
  assert_eq!(
    accepted,
    signed_at(
      app,
      initiator,
      "POST",
      &path,
      json(&reshare.contribution),
      now
    )
    .await
  );
  let bundle: NewDeviceBundle = ok(
    &signed_at(
      app,
      recipient,
      "GET",
      &format!(
        "{START}/{}/new-device",
        reshare.ticket.enrollment_id.as_str(),
      ),
      Vec::new(),
      now,
    )
    .await,
  );
  let sealed = bundle.sealed_from_source;
  let box_ = rime_core::device::SealedBox::from_parts(
    sealed.v,
    sealed.sender_key.to_bytes(),
    URL_SAFE_NO_PAD.decode(sealed.ciphertext.as_str()).unwrap(),
  )
  .unwrap();
  let plaintext = open_box(
    recipient,
    &box_,
    &reshare.secret,
    &reshare.context.enrollment_id,
  )
  .unwrap();
  let for_new = ForNewDevice::from_bytes(&plaintext).unwrap();
  let share =
    reshare_new_device_finish(&reshare.context, for_new, decoded(&bundle.from_server)).unwrap();
  assert_eq!(share.pair_id().to_bytes(), pair_id.to_bytes());
  DeviceDkg {
    share,
    binding: reshare.context.binding(),
  }
}

fn known(source: &DeviceDkg) -> [[u8; 33]; 1] {
  [source.share.verifying_share(Role::Device).unwrap()]
}

fn sql(files: &Files) -> Connection {
  Connection::open(files.data().join("main.db")).unwrap()
}

fn phase(files: &Files, ticket: &EnrollmentTicket) -> String {
  sql(files)
    .query_row(
      "SELECT phase FROM enrollments WHERE id = ?1",
      [ticket.enrollment_id.to_bytes()],
      |r| r.get(0),
    )
    .unwrap()
}

fn row_count(db: &Connection, select: &str) -> i64 {
  db.query_row(select, [], |r| r.get(0)).unwrap()
}

#[tokio::test]
async fn browser_reshare_status_is_scoped_to_the_original_active_donor() {
  use rime_server::config::JobProtocol;

  for (protocol, version) in [(JobProtocol::Legacy, 1), (JobProtocol::Shared, 2)] {
    let files = Files::new();
    let store = Store::open_with_job_protocol(&files.data(), &files.key(), protocol, 300).unwrap();
    let app = files.app(store, ORIGIN, Registration::Open);
    let info: ServerInfo = ok(&send(&app, request("GET", "/v1/server", None, vec![], 1)).await);
    assert_eq!(info.api_version, version);
    check_reshare_status(&files, &app).await;
  }
}

async fn check_reshare_status(files: &Files, app: &Router) {
  let donor = DeviceKey::generate(&mut OsRng);
  let receiver = DeviceKey::generate(&mut OsRng);
  let outsider = DeviceKey::generate(&mut OsRng);
  let (a, b) = activate_account(app, &donor).await;
  activate_account(app, &outsider).await;
  let share_a = reshare(
    start(
      app,
      &donor,
      reshare_spec(&receiver, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &donor,
    &receiver,
    &a,
  );
  let share_b = reshare(
    start(
      app,
      &donor,
      reshare_spec(&receiver, &b, KeyPurpose::Signer, &known(&b)),
    )
    .await,
    &donor,
    &receiver,
    &b,
  );
  let abandoned = DeviceKey::generate(&mut OsRng);
  let closed = start(
    app,
    &donor,
    reshare_spec(&abandoned, &a, KeyPurpose::User, &known(&a)),
  )
  .await;
  assert_eq!(
    ok::<Reply>(&message(app, &donor, &closed, &Message::Cancel {}).await),
    Reply::Cancelled {}
  );
  assert_eq!(phase(files, &closed), "closed");

  let missing = op();
  let target = &share_a.ticket.enrollment_id;
  let denied = donor_status(app, &donor, &missing).await;
  failure(
    &(denied.0, denied.2.clone()),
    StatusCode::NOT_FOUND,
    ErrorCode::NotFound,
  );
  assert_eq!(denied.1["cache-control"], "private, no-store");
  assert_eq!(denied.1["content-type"], "application/json");
  assert_eq!(
    donor_status(app, &donor, &closed.enrollment_id).await,
    denied
  );
  assert_eq!(donor_status(app, &donor, target).await, denied);
  let new_a = contribute(app, &donor, &receiver, &share_a).await;
  let new_b = contribute(app, &donor, &receiver, &share_b).await;
  assert_eq!(donor_status(app, &donor, target).await, denied);

  activate(app, &receiver, &share_a.ticket, &new_a).await;
  activate(app, &receiver, &share_b.ticket, &new_b).await;
  let active = Reply::Active {
    pair_id: Hex32::from_bytes(&new_a.share.pair_id().to_bytes()),
  };
  assert_eq!(
    signed(app, &donor, "GET", &status_path(target), vec![]).await,
    (StatusCode::OK, json(&active))
  );
  for other in [&receiver, &outsider] {
    assert_eq!(donor_status(app, other, target).await, denied);
    assert_eq!(donor_status(app, other, &missing).await, denied);
  }

  let kit = DeviceKey::generate(&mut OsRng);
  let (kit_a, _) = kits::add(app, &donor, &kit, &(a, b), DeviceKind::RecoveryKit, Some(1)).await;
  let kit_id = active_enrollment(files, &kit_a);
  assert_eq!(donor_status(app, &donor, &kit_id).await, denied);

  let _: RevokeDeviceResponse =
    ok(&signed(app, &receiver, "POST", &revoke_path(&donor), b"{}".to_vec()).await);
  assert_eq!(phase(files, &share_a.ticket), "active");
  assert_eq!(donor_status(app, &donor, target).await, denied);
  assert_eq!(donor_status(app, &donor, &missing).await, denied);
}

fn status_path(id: &Hex32) -> String {
  format!("{START}/{}/status", id.as_str())
}

async fn donor_status(
  app: &Router,
  donor: &DeviceKey,
  id: &Hex32,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
  let path = status_path(id);
  let header = sign(donor, "GET", &path, &[], NOW).to_header();
  send_with_headers(app, request("GET", &path, Some(&header), vec![], 1)).await
}

fn active_enrollment(files: &Files, pair: &DeviceDkg) -> Hex32 {
  let id: [u8; 32] = sql(files)
    .query_row(
      "SELECT id FROM enrollments WHERE pair_id = ?1 AND phase = 'active'",
      [pair.share.pair_id().to_bytes()],
      |row| row.get(0),
    )
    .unwrap();
  Hex32::from_bytes(&id)
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "checks one fixture across backup, rewrap, restore and retirement"
)]
async fn real_share_pending_and_nonce_use_kms_through_rotation_restore_and_retirement() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let active = DeviceKey::generate(&mut OsRng);
  let pending = DeviceKey::generate(&mut OsRng);
  create(&app, &active).await;
  create(&app, &pending).await;
  let nsec = |byte| {
    Zeroizing::new(
      nostr::prelude::SecretKey::from_slice(&[byte; 32])
        .unwrap()
        .to_bech32()
        .unwrap(),
    )
  };
  let (active_ticket, active_pair, active_secret) = prepare_import(&app, &active, &nsec(4)).await;
  activate(&app, &active, &active_ticket, &active_pair).await;
  let (b_ticket, b) = dkg(&app, &active, KeyPurpose::Signer).await;
  activate(&app, &active, &b_ticket, &b).await;
  let (pending_ticket, pending_pair, pending_secret) =
    prepare_import(&app, &pending, &nsec(7)).await;
  let op_id = op();
  let (id, current) = challenge(&app, &pending, &pending_ticket, op_id.clone()).await;
  let proof = check(id, &current, &pending_pair.share, &pending_pair.binding);

  let main = sql(&files);
  let local = Connection::open(files.data().join("local.db")).unwrap();
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    2
  );
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-pending'"
    ),
    1
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM secret_nonces WHERE purpose = 'enrollment-check'"
    ),
    1
  );

  let backup = files.root.join("enrollment-backup.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  let markers: [&[u8]; 4] = [
    &*active_secret,
    &*pending_secret,
    b"rimeprp1",
    b"PreparedActivation",
  ];
  for path in [
    files.data().join("main.db"),
    files.data().join("main.db-wal"),
    files.data().join("local.db"),
    files.data().join("local.db-wal"),
    backup.clone(),
  ] {
    let bytes = fs::read(path).unwrap();
    assert!(
      markers
        .iter()
        .all(|marker| !bytes.windows(marker.len()).any(|window| window == *marker))
    );
  }
  let backed_up = Connection::open(&backup).unwrap();
  assert_eq!(
    row_count(
      &backed_up,
      "SELECT count(*) FROM sqlite_schema WHERE name = 'secret_nonces'"
    ),
    0
  );
  drop(backed_up);

  store.rotate_keys(files.clock.clone()).await.unwrap();
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM sealed_records WHERE substr(envelope, 2, 4) <> X'00000002'"
    ),
    0
  );
  assert_eq!(
    row_count(
      &local,
      "SELECT count(*) FROM secret_nonces WHERE substr(envelope, 2, 4) = X'00000002'"
    ),
    1
  );
  assert_eq!(
    store
      .retire_keys(NOW + 30 * 24 * 60 * 60 - 1)
      .await
      .unwrap(),
    0
  );
  assert_eq!(
    challenge(&app, &pending, &pending_ticket, op_id)
      .await
      .0
      .to_bytes(),
    current.challenge_id()
  );

  drop((main, local, app, store));
  fs::copy(&backup, files.data().join("main.db")).unwrap();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  failure(
    &signed(&app, &active, "GET", DEVICES, vec![]).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(store.confirm_restore().await.unwrap());
  let devices: DeviceList = ok(&signed(&app, &active, "GET", DEVICES, vec![]).await);
  assert_eq!(
    devices.user_key.to_bytes(),
    active_pair.share.public_key().to_bytes()
  );
  failure(
    &message(&app, &pending, &pending_ticket, &proof).await,
    StatusCode::UNPROCESSABLE_ENTITY,
    ErrorCode::CheckFailed,
  );
  assert_eq!(store.retire_keys(NOW + 30 * 24 * 60 * 60).await.unwrap(), 0);
  assert_eq!(
    store
      .retire_keys(NOW + 30 * 24 * 60 * 60 + 1)
      .await
      .unwrap(),
    1
  );
  activate(&app, &pending, &pending_ticket, &pending_pair).await;
}

#[tokio::test]
async fn activation_storage_error_logs_only_classification_for_a_real_share() {
  let capture = Capture::default();
  let writer = capture.clone();
  let subscriber = tracing_subscriber::fmt()
    .with_ansi(false)
    .without_time()
    .with_writer(move || writer.clone())
    .finish();
  let _guard = tracing::subscriber::set_default(subscriber);
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let nsec = Zeroizing::new(
    nostr::prelude::SecretKey::from_slice(&[12; 32])
      .unwrap()
      .to_bech32()
      .unwrap(),
  );
  let (ticket, pair, secret) = prepare_import(&app, &key, &nsec).await;
  let rendered_secret = Zeroizing::new(URL_SAFE_NO_PAD.encode(secret.as_slice()));
  let proof = answer(&app, &key, &ticket, &pair).await;
  sql(&files)
    .execute_batch(&format!(
      "CREATE TRIGGER check_diagnostic BEFORE UPDATE OF phase ON enrollments WHEN new.phase = 'active'
     BEGIN SELECT RAISE(ABORT, '{} rimeprp1 PreparedActivation'); END;",
      rendered_secret.as_str(),
    ))
    .unwrap();
  let response = message(&app, &key, &ticket, &proof).await;
  failure(
    &response,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  let log = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
  assert!(log.contains("API storage operation failed"));
  assert!(log.contains("sqlite"));
  let body = std::str::from_utf8(&response.1).unwrap();
  for marker in [rendered_secret.as_str(), "rimeprp1", "PreparedActivation"] {
    assert!(!log.contains(marker));
    assert!(!body.contains(marker));
  }
}

#[tokio::test]
async fn known_share_limit_rejects_reshare_before_allocating_state() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  let point = known(&a);
  let main = sql(&files);
  main.execute(
    "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase, expires_at, list_version, pair_id, revoked_share, ticket)
     SELECT randomblob(32), account_id, initiator, recipient, purpose, 'reshare', 'closed', expires_at, 0, randomblob(32), ?1, X''
     FROM enrollments, (WITH RECURSIVE entries(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM entries WHERE n < ?2) SELECT n FROM entries)
     WHERE purpose = 'user'",
    rusqlite::params![point[0].as_slice(), rime_core::server::MAX_KNOWN_SHARES - 1],
  ).unwrap();
  failure(
    &signed(
      &app,
      &creator,
      "POST",
      START,
      start_body(reshare_spec(&added, &a, KeyPurpose::User, &point)),
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM enrollments WHERE phase = 'protocol'"
    ),
    0
  );
}

#[tokio::test]
#[allow(
  clippy::too_many_lines,
  reason = "exercises both device lifecycles through the same account"
)]
async fn creator_activates_a_and_b_and_closed_server_enrolls_new_browser() {
  let files = Files::new();
  let store = files.store();
  let open = files.app(store.clone(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  create(&open, &creator).await;
  failure(
    &signed(&open, &creator, "GET", DEVICES, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );

  let (ticket, a) = dkg(&open, &creator, KeyPurpose::User).await;
  assert_eq!(phase(&files, &ticket), "pending");
  failure(
    &signed(
      &open,
      &creator,
      "POST",
      START,
      start_body(EnrollmentSpec::Import {}),
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    0
  );
  activate(&open, &creator, &ticket, &a).await;
  failure(
    &signed(
      &open,
      &creator,
      "POST",
      START,
      start_body(EnrollmentSpec::Dkg {
        purpose: KeyPurpose::User,
      }),
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  failure(
    &signed(&open, &creator, "GET", DEVICES, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  let (ticket, b) = dkg(&open, &creator, KeyPurpose::Signer).await;
  activate(&open, &creator, &ticket, &b).await;
  let list: DeviceList = ok(&signed(&open, &creator, "GET", DEVICES, vec![]).await);
  assert_eq!(list.user_key.to_bytes(), a.share.public_key().to_bytes());
  assert_eq!(list.signer_key.to_bytes(), b.share.public_key().to_bytes());
  assert_eq!(list.devices[0].state, DeviceState::Active);

  let app = files.app(store, ORIGIN, Registration::Closed);
  let added = DeviceKey::generate(&mut OsRng);
  let first = start(
    &app,
    &creator,
    reshare_spec(&added, &a, KeyPurpose::User, &known(&a)),
  )
  .await;
  let second = start(
    &app,
    &creator,
    reshare_spec(&added, &b, KeyPurpose::Signer, &known(&b)),
  )
  .await;
  let pending: PendingEnrollments =
    ok(&signed(&app, &added, "GET", SELF_ENROLLMENTS, vec![]).await);
  assert_eq!(pending.enrollments.len(), 2);
  assert!(pending.enrollments.iter().all(|e| !e.bundle_ready));
  for spec in [
    EnrollmentSpec::Dkg {
      purpose: KeyPurpose::User,
    },
    EnrollmentSpec::Import {},
  ] {
    failure(
      &signed(&app, &added, "POST", START, start_body(spec)).await,
      StatusCode::FORBIDDEN,
      ErrorCode::Forbidden,
    );
  }
  let reshare_a = reshare(first, &creator, &added, &a);
  let reshare_b = reshare(second, &creator, &added, &b);
  let new_a = contribute(&app, &creator, &added, &reshare_a).await;
  let new_b = contribute(&app, &creator, &added, &reshare_b).await;
  activate(&app, &added, &reshare_a.ticket, &new_a).await;
  failure(
    &signed(&app, &added, "GET", DEVICES, vec![]).await,
    StatusCode::FORBIDDEN,
    ErrorCode::Forbidden,
  );
  activate(&app, &added, &reshare_b.ticket, &new_b).await;
  let devices: DeviceList = ok(&signed(&app, &added, "GET", DEVICES, vec![]).await);
  assert_eq!(devices.devices.len(), 2);
  assert!(
    devices
      .devices
      .iter()
      .all(|d| d.state == DeviceState::Active && d.pairs.len() == 2)
  );
}

#[tokio::test]
async fn dkg_and_reshare_restart_close_protocol_ids_without_regenerating() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let awaiting = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  create(&app, &awaiting).await;
  let dkg = start(
    &app,
    &awaiting,
    EnrollmentSpec::Dkg {
      purpose: KeyPurpose::User,
    },
  )
  .await;
  let (part1, package) = dkg_part1(&dkg_context(&dkg), Role::Device, &mut OsRng).unwrap();
  let first = Message::DkgRound1 {
    device_package: wire(&package),
  };
  let Reply::DkgRound1 { server_package } = ok(&message(&app, &awaiting, &dkg, &first).await)
  else {
    panic!("expected DKG round 1")
  };
  let (_, package) = dkg_part2(part1, &decoded(&server_package)).unwrap();
  let second = Message::DkgRound2 {
    device_package: wire(&package),
  };

  let body = start_body(reshare_spec(&added, &a, KeyPurpose::User, &known(&a)));
  let received = signed(&app, &creator, "POST", START, body.clone()).await;
  assert_eq!(
    received,
    signed(&app, &creator, "POST", START, body.clone()).await
  );
  let old = reshare(ok(&received), &creator, &added, &a);
  assert_eq!(phase(&files, &old.ticket), "protocol");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-bundle'"
    ),
    0
  );
  drop(app);

  let app = files.app(files.store(), ORIGIN, Registration::Open);
  assert_eq!(phase(&files, &old.ticket), "closed");
  assert_eq!(phase(&files, &dkg), "closed");
  for reply in [
    signed(&app, &creator, "POST", START, body).await,
    message(&app, &creator, &old.ticket, &old.contribution).await,
    message(&app, &awaiting, &dkg, &first).await,
    message(&app, &awaiting, &dkg, &second).await,
  ] {
    failure(&reply, StatusCode::GONE, ErrorCode::EnrollmentClosed);
  }
  assert_eq!(phase(&files, &old.ticket), "closed");
  assert_eq!(phase(&files, &dkg), "closed");
  let new = start(
    &app,
    &creator,
    reshare_spec(&added, &a, KeyPurpose::User, &known(&a)),
  )
  .await;
  assert_ne!(new.enrollment_id, old.ticket.enrollment_id);
  assert_ne!(new.start, old.ticket.start);
}

#[tokio::test]
async fn lost_dkg_round_two_reply_releases_the_purpose_on_retry_after_restart() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let spec = EnrollmentSpec::Dkg {
    purpose: KeyPurpose::User,
  };
  let ticket = start(&app, &key, spec.clone()).await;
  let (part1, package) = dkg_part1(&dkg_context(&ticket), Role::Device, &mut OsRng).unwrap();
  let first = Message::DkgRound1 {
    device_package: wire(&package),
  };
  let Reply::DkgRound1 { server_package } = ok(&message(&app, &key, &ticket, &first).await) else {
    panic!("expected DKG round 1");
  };
  let (_, package) = dkg_part2(part1, &decoded(&server_package)).unwrap();
  let second = Message::DkgRound2 {
    device_package: wire(&package),
  };
  assert_eq!(
    message(&app, &key, &ticket, &second).await.0,
    StatusCode::OK
  );
  drop(app);

  let app = files.app(files.store(), ORIGIN, Registration::Open);
  assert_eq!(phase(&files, &ticket), "pending");
  failure(
    &message(&app, &key, &ticket, &second).await,
    StatusCode::GONE,
    ErrorCode::EnrollmentClosed,
  );
  assert_eq!(phase(&files, &ticket), "closed");
  let next = start(&app, &key, spec).await;
  assert_ne!(next.enrollment_id, ticket.enrollment_id);
}

struct PartialReshare {
  signer: EnrollmentTicket,
  user: EnrollmentTicket,
  added_user: DeviceDkg,
  source_signer: DeviceDkg,
}

async fn partial_reshare_with_earlier_signer_deadline(
  files: &Files,
  app: &Router,
  creator: &DeviceKey,
  added: &DeviceKey,
) -> PartialReshare {
  let (a, b) = activate_account(app, creator).await;
  let signer = start(
    app,
    creator,
    reshare_spec(added, &b, KeyPurpose::Signer, &known(&b)),
  )
  .await;
  files.clock.set(NOW + 5);
  let ticket = start(
    app,
    creator,
    reshare_spec(added, &a, KeyPurpose::User, &known(&a)),
  )
  .await;
  assert_eq!(ticket.expires_at, signer.expires_at + 5);
  let enrollment = reshare(ticket, creator, added, &a);
  let added_user = contribute(app, creator, added, &enrollment).await;
  activate(app, added, &enrollment.ticket, &added_user).await;
  PartialReshare {
    signer,
    user: enrollment.ticket,
    added_user,
    source_signer: b,
  }
}

#[tokio::test]
async fn b_deadline_revokes_partial_a_after_restart_closes_the_old_b_id() {
  for restart_before_deadline in [false, true] {
    let files = Files::new();
    let app = files.app(files.store(), ORIGIN, Registration::Open);
    let creator = DeviceKey::generate(&mut OsRng);
    let added = DeviceKey::generate(&mut OsRng);
    let partial =
      partial_reshare_with_earlier_signer_deadline(&files, &app, &creator, &added).await;
    let deadline = partial.signer.expires_at;
    drop(app);

    if restart_before_deadline {
      files.clock.set(deadline - 1);
      let app = files.app(files.store(), ORIGIN, Registration::Open);
      assert_eq!(phase(&files, &partial.signer), "closed");
      let target = format!(
        "{START}/{}/new-device",
        partial.signer.enrollment_id.as_str()
      );
      failure(
        &signed_at(&app, &added, "GET", &target, vec![], deadline - 1).await,
        StatusCode::GONE,
        ErrorCode::EnrollmentClosed,
      );
      assert_eq!(phase(&files, &partial.user), "active");
    }

    files.clock.set(deadline);
    let store = files.store();
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    assert_eq!(phase(&files, &partial.signer), "closed");
    assert_eq!(phase(&files, &partial.user), "active");
    let list: DeviceList = ok(&signed_at(&app, &creator, "GET", DEVICES, vec![], deadline).await);
    let added_device = list
      .devices
      .iter()
      .find(|device| device.device_key == key_id(&added))
      .unwrap();
    assert_eq!(added_device.state, DeviceState::Enrolling);
    assert_eq!(added_device.pairs[0].state, PairState::Revoked);
    assert_eq!(phase(&files, &partial.user), "closed");
    assert!(
      store
        .pair_revoked(
          partial.user.account_id.to_bytes(),
          key_id(&added).to_bytes(),
          partial.added_user.share.pair_id().to_bytes(),
        )
        .await
        .unwrap()
    );
  }
}

#[tokio::test]
async fn new_b_before_the_old_deadline_replaces_the_interrupted_attempt() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let partial = partial_reshare_with_earlier_signer_deadline(&files, &app, &creator, &added).await;
  drop(app);

  let app = files.app(files.store(), ORIGIN, Registration::Open);
  assert_eq!(phase(&files, &partial.signer), "closed");
  let next = start(
    &app,
    &creator,
    reshare_spec(
      &added,
      &partial.source_signer,
      KeyPurpose::Signer,
      &known(&partial.source_signer),
    ),
  )
  .await;
  assert_ne!(next.enrollment_id, partial.signer.enrollment_id);
  let deadline = partial.signer.expires_at;
  assert!(next.expires_at > deadline);
  files.clock.set(deadline);
  assert_eq!(
    signed_at(&app, &creator, "GET", DEVICES, vec![], deadline)
      .await
      .0,
    StatusCode::OK
  );
  assert_eq!(phase(&files, &partial.user), "active");
  assert_eq!(phase(&files, &next), "protocol");
}

#[tokio::test]
async fn earlier_b_deadline_revokes_partial_a_and_retries_an_interrupted_sweep() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let PartialReshare {
    signer: pending_b,
    user,
    added_user,
    ..
  } = partial_reshare_with_earlier_signer_deadline(&files, &app, &creator, &added).await;

  let deadline = pending_b.expires_at;
  files.clock.set(deadline - 1);
  assert_eq!(
    signed_at(&app, &creator, "GET", DEVICES, vec![], deadline - 1)
      .await
      .0,
    StatusCode::OK
  );
  assert_eq!(phase(&files, &user), "active");
  assert_eq!(phase(&files, &pending_b), "protocol");

  let main = sql(&files);
  main
    .execute_batch(
      "CREATE TRIGGER fail_expiry_revocation BEFORE INSERT ON tombstones
     BEGIN SELECT RAISE(ABORT, 'test expiry replay'); END;",
    )
    .unwrap();
  files.clock.set(deadline);
  failure(
    &signed_at(&app, &creator, "GET", DEVICES, vec![], deadline).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(phase(&files, &user), "active");
  assert_eq!(phase(&files, &pending_b), "protocol");
  assert!(
    store
      .pair_revoked(
        pending_b.account_id.to_bytes(),
        key_id(&added).to_bytes(),
        added_user.share.pair_id().to_bytes()
      )
      .await
      .unwrap()
  );

  main
    .execute_batch("DROP TRIGGER fail_expiry_revocation")
    .unwrap();
  let list: DeviceList = ok(&signed_at(&app, &creator, "GET", DEVICES, vec![], deadline).await);
  let added_device = list
    .devices
    .iter()
    .find(|device| device.device_key == key_id(&added))
    .unwrap();
  assert_eq!(added_device.state, DeviceState::Enrolling);
  assert_eq!(added_device.pairs[0].state, PairState::Revoked);
  assert_eq!(phase(&files, &user), "closed");
  assert_eq!(phase(&files, &pending_b), "closed");
  assert_eq!(row_count(&main, "SELECT count(*) FROM tombstones"), 1);
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM sealed_records WHERE purpose = 'enrollment-share'"
    ),
    2
  );
}

#[tokio::test]
async fn revoking_the_last_user_pair_releases_ownership_before_another_import() {
  use rime_server::store::CounterKind;

  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let other = DeviceKey::generate(&mut OsRng);
  let first_account = create(&app, &owner).await;
  let second_account = create(&app, &other).await;
  let nsec = Zeroizing::new(
    nostr::prelude::Keys::generate()
      .secret_key()
      .to_bech32()
      .unwrap(),
  );
  let (ticket, a) = imported(&app, &owner, &nsec).await;
  activate(&app, &owner, &ticket, &a).await;
  let (ticket, b) = dkg(&app, &owner, KeyPurpose::Signer).await;
  activate(&app, &owner, &ticket, &b).await;
  let (candidate, candidate_a) = imported(&app, &other, &nsec).await;
  let proof = answer(&app, &other, &candidate, &candidate_a).await;
  failure(
    &message(&app, &other, &candidate, &proof).await,
    StatusCode::CONFLICT,
    ErrorCode::KeyInUse,
  );

  let main = sql(&files);
  let local = Connection::open(files.data().join("local.db")).unwrap();
  let ownership_version = |db: &Connection| {
    db.query_row(
      "SELECT version FROM counters WHERE subject = ?1 AND kind = ?2",
      rusqlite::params![first_account.to_bytes(), CounterKind::Ownership as i64],
      |row| row.get::<_, i64>(0),
    )
    .unwrap()
  };
  let previous_version = ownership_version(&main);
  let _: RevokeDeviceResponse =
    ok(&signed(&app, &owner, "POST", &revoke_path(&owner), b"{}".to_vec()).await);
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM account_keys WHERE purpose = 'user'"
    ),
    0
  );
  assert_eq!(ownership_version(&main), previous_version + 1);
  assert_eq!(ownership_version(&local), previous_version + 1);
  activate(&app, &other, &candidate, &candidate_a).await;
  assert_eq!(
    main
      .query_row(
        "SELECT account_id FROM account_keys WHERE purpose = 'user'",
        [],
        |row| row.get::<_, [u8; 32]>(0),
      )
      .unwrap(),
    second_account.to_bytes()
  );
}

#[tokio::test]
async fn a_replaced_challenge_never_consumes_the_current_nonce_and_decisions_replay() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let (ticket, pair) = dkg(&app, &key, KeyPurpose::User).await;
  let (old_id, old) = challenge(&app, &key, &ticket, op()).await;
  let op_id = op();
  let issue = Message::StorageChallenge {
    op_id: op_id.clone(),
  };
  let (id, current) = challenge(&app, &key, &ticket, op_id).await;
  assert_eq!(
    ok::<Reply>(&message(&app, &key, &ticket, &issue).await),
    Reply::StorageChallenge {
      challenge_id: id.clone(),
      challenge: wire(&current)
    }
  );
  for stale in [
    check(old_id, &old, &pair.share, &pair.binding),
    check(id.clone(), &old, &pair.share, &pair.binding),
  ] {
    failure(
      &message(&app, &key, &ticket, &stale).await,
      StatusCode::UNPROCESSABLE_ENTITY,
      ErrorCode::CheckFailed,
    );
  }
  let valid = check(id, &current, &pair.share, &pair.binding);
  let response = message(&app, &key, &ticket, &valid).await;
  assert!(matches!(ok::<Reply>(&response), Reply::Active { .. }));
  assert_eq!(response, message(&app, &key, &ticket, &valid).await);
}

#[tokio::test]
async fn t1_committed_t2_rolled_back_restart_requires_fresh_nonce() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let (ticket, pair) = dkg(&app, &key, KeyPurpose::User).await;
  let issue_op = op();
  let (id, current) = challenge(&app, &key, &ticket, issue_op.clone()).await;
  let proof = check(id, &current, &pair.share, &pair.binding);
  let main = sql(&files);
  main
    .execute_batch(
      "CREATE TRIGGER fail_t2 BEFORE UPDATE OF phase ON enrollments WHEN new.phase = 'active'
     BEGIN SELECT RAISE(ABORT, 'test T2 rollback'); END;",
    )
    .unwrap();
  failure(
    &message(&app, &key, &ticket, &proof).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(phase(&files, &ticket), "pending");
  assert_eq!(
    row_count(&main, "SELECT count(*) FROM nonce_refs WHERE consumed = 1"),
    1
  );
  let local = Connection::open(files.data().join("local.db")).unwrap();
  assert_eq!(row_count(&local, "SELECT count(*) FROM secret_nonces"), 0);
  main.execute_batch("DROP TRIGGER fail_t2").unwrap();
  drop(app);

  let app = files.app(files.store(), ORIGIN, Registration::Open);
  failure(
    &message(&app, &key, &ticket, &proof).await,
    StatusCode::UNPROCESSABLE_ENTITY,
    ErrorCode::CheckFailed,
  );
  failure(
    &message(
      &app,
      &key,
      &ticket,
      &Message::StorageChallenge { op_id: issue_op },
    )
    .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  activate(&app, &key, &ticket, &pair).await;
}

#[tokio::test]
async fn a_copy_of_both_databases_never_checks_twice_with_one_nonce() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let key = DeviceKey::generate(&mut OsRng);
  create(&app, &key).await;
  let (ticket, pair) = dkg(&app, &key, KeyPurpose::User).await;
  let proof = answer(&app, &key, &ticket, &pair).await;
  drop(app);
  let copy = files.copy();
  let mut accepted = 0;
  for files in [&files, &copy] {
    let app = files.app(files.store(), ORIGIN, Registration::Open);
    let reply = message(&app, &key, &ticket, &proof).await;
    if reply.0 == StatusCode::OK {
      accepted += 1;
    } else {
      failure(
        &reply,
        StatusCode::UNPROCESSABLE_ENTITY,
        ErrorCode::CheckFailed,
      );
      // The device answers a new challenge.
      activate(&app, &key, &ticket, &pair).await;
    }
  }
  assert_eq!(accepted, 0, "answers taken with one nonce");
}

async fn imported(app: &Router, key: &DeviceKey, nsec: &str) -> (EnrollmentTicket, DeviceDkg) {
  let (ticket, pair, _) = prepare_import(app, key, nsec).await;
  (ticket, pair)
}

async fn prepare_import(
  app: &Router,
  key: &DeviceKey,
  nsec: &str,
) -> (EnrollmentTicket, DeviceDkg, Zeroizing<[u8; 32]>) {
  let ticket = start(app, key, EnrollmentSpec::Import {}).await;
  let imported = import_nsec(
    Zeroizing::new(nsec.to_owned()),
    ticket.account_id.to_bytes(),
    ticket.enrollment_id.to_bytes(),
    ORIGIN,
    NOW + 900,
    &mut OsRng,
  )
  .unwrap();
  let step = Message::ImportShares {
    for_server: wire(&imported.for_server),
  };
  let payload = imported.for_server.to_bytes().unwrap();
  // Header (6) and the three public context fields (96) precede the scalar.
  let marker = Zeroizing::new(payload[102..134].try_into().unwrap());
  let accepted = message(app, key, &ticket, &step).await;
  assert!(matches!(ok::<Reply>(&accepted), Reply::Accepted { .. }));
  assert_eq!(accepted, message(app, key, &ticket, &step).await);
  (
    ticket,
    DeviceDkg {
      share: imported.device,
      binding: imported.context.binding(),
    },
    marker,
  )
}

#[tokio::test]
async fn t2_competing_imports_leave_exactly_one_owner() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let first = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  create(&app, &first).await;
  create(&app, &second).await;
  let nsec = Zeroizing::new(
    nostr::prelude::Keys::generate()
      .secret_key()
      .to_bech32()
      .unwrap(),
  );
  let (ticket1, pair1) = imported(&app, &first, &nsec).await;
  let (ticket2, pair2) = imported(&app, &second, &nsec).await;
  assert_eq!(pair1.share.public_key(), pair2.share.public_key());
  let check1 = answer(&app, &first, &ticket1, &pair1).await;
  let check2 = answer(&app, &second, &ticket2, &pair2).await;
  let (r1, r2) = tokio::join!(
    message(&app, &first, &ticket1, &check1),
    message(&app, &second, &ticket2, &check2),
  );
  let (win, lose, rejected_ticket) = if r1.0 == StatusCode::OK {
    (&r1, &r2, &ticket2)
  } else {
    (&r2, &r1, &ticket1)
  };
  assert!(matches!(ok::<Reply>(win), Reply::Active { .. }));
  failure(lose, StatusCode::CONFLICT, ErrorCode::KeyInUse);
  assert_eq!(phase(&files, rejected_ticket), "pending");
  let main = sql(&files);
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM account_keys WHERE purpose = 'user'"
    ),
    1
  );
  assert_eq!(
    row_count(
      &main,
      "SELECT count(*) FROM enrollments WHERE phase = 'active'"
    ),
    1
  );
}

#[tokio::test]
async fn lost_owner_row_does_not_reopen_the_key_to_another_account_after_restore() {
  let files = Files::new();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  let owner = DeviceKey::generate(&mut OsRng);
  let other = DeviceKey::generate(&mut OsRng);
  create(&app, &owner).await;
  create(&app, &other).await;
  let nsec = Zeroizing::new(
    nostr::prelude::Keys::generate()
      .secret_key()
      .to_bech32()
      .unwrap(),
  );
  let (ticket, pair) = imported(&app, &owner, &nsec).await;
  let backup = files.root.join("before-ownership.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  activate(&app, &owner, &ticket, &pair).await;
  drop((app, store));

  fs::copy(&backup, files.data().join("main.db")).unwrap();
  let store = files.store();
  assert!(store.confirm_restore().await.unwrap());
  let app = files.app(store, ORIGIN, Registration::Open);
  failure(
    &message(
      &app,
      &owner,
      &ticket,
      &Message::StorageChallenge { op_id: op() },
    )
    .await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  let (candidate, candidate_pair) = imported(&app, &other, &nsec).await;
  let proof = answer(&app, &other, &candidate, &candidate_pair).await;
  failure(
    &message(&app, &other, &candidate, &proof).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(phase(&files, &candidate), "pending");
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM account_keys WHERE purpose = 'user'"
    ),
    0
  );
}

#[tokio::test]
async fn same_share_list_version_cannot_activate_two_new_pairs() {
  let files = Files::new();
  let app = files.app(files.store(), ORIGIN, Registration::Open);
  let creator = DeviceKey::generate(&mut OsRng);
  let first = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let (a, _) = activate_account(&app, &creator).await;
  let r1 = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&first, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &creator,
    &first,
    &a,
  );
  let r2 = reshare(
    start(
      &app,
      &creator,
      reshare_spec(&second, &a, KeyPurpose::User, &known(&a)),
    )
    .await,
    &creator,
    &second,
    &a,
  );
  let p1 = contribute(&app, &creator, &first, &r1).await;
  let p2 = contribute(&app, &creator, &second, &r2).await;
  let check1 = answer(&app, &first, &r1.ticket, &p1).await;
  let check2 = answer(&app, &second, &r2.ticket, &p2).await;
  let (first, second) = tokio::join!(
    message(&app, &first, &r1.ticket, &check1),
    message(&app, &second, &r2.ticket, &check2),
  );
  let (win, lose) = if first.0 == StatusCode::OK {
    (&first, &second)
  } else {
    (&second, &first)
  };
  assert!(matches!(ok::<Reply>(win), Reply::Active { .. }));
  failure(lose, StatusCode::CONFLICT, ErrorCode::Conflict);
  assert_eq!(
    row_count(
      &sql(&files),
      "SELECT count(*) FROM enrollments WHERE kind = 'reshare' AND phase = 'active'"
    ),
    1
  );
}
