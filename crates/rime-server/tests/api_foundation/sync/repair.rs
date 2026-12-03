use nostr::prelude::Keys;
use rime_api::{
  JobClaim, JobStep, JobStepReply, LeaseRef, LogRepairControl, LogRepairRange, LogRepairReply,
  LogRepairRound, LogRepairTargets, PairingKind, PairingMessage,
};
use rime_core::sync::{
  MemberRoles, RecoveryEvidence, RepairBoundary, RepairEntry, RepairGrantDraft, RepairRound,
  check_repair_range, current_sync_rules, grant_log_repair, known_sync_rules,
  seal_marked_checkpoint, seal_marked_record, seal_repair_checkpoint,
};
use rime_server::{config::JobProtocol, store::Scope};
use sha2::{Digest as _, Sha256};

use super::*;

#[path = "repair/publication.rs"]
mod publication;

const CONTROL: &str = "/v1/sync/log-repair";
const GRACE: u64 = 72 * 3600;

fn shared_store(files: &Files) -> Store {
  Store::open_with_job_protocol(&files.data(), &files.key(), JobProtocol::Shared, 300).unwrap()
}

async fn at(
  app: &Router,
  key: &DeviceKey,
  method: &str,
  path: &str,
  body: Vec<u8>,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  let header = sign(key, method, path, &body, now).to_header();
  let mut request = request(method, path, Some(&header), body, 1);
  request
    .headers_mut()
    .insert("x-rime-protocol", "2".parse().unwrap());
  send(app, request).await
}

async fn control(
  app: &Router,
  key: &DeviceKey,
  body: &LogRepairControl,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  at(app, key, "POST", CONTROL, json(body), now).await
}

async fn publish_v2(
  app: &Router,
  key: &DeviceKey,
  body: &PublishEpoch,
  now: u64,
) -> (StatusCode, Vec<u8>) {
  at(app, key, "POST", EPOCHS, json(body), now).await
}

async fn stage_v2(app: &Router, key: &DeviceKey, checkpoint: &SealedCheckpoint, now: u64) {
  for piece in &checkpoint.parts {
    let path = format!("{EPOCHS}/{}/parts", piece.epoch);
    let _: EpochStaged = ok(&at(app, key, "POST", &path, json(piece), now).await);
  }
  let path = format!("{EPOCHS}/{}/wraps", checkpoint.header.epoch);
  let _: EpochStaged = ok(&at(app, key, "POST", &path, json(&wraps(checkpoint)), now).await);
}

async fn d1_test_mailbox(app: &Router, now: u64) -> String {
  let d2 = DeviceKey::generate(&mut OsRng);
  let sid = Hex::from_bytes(&random::<16>());
  let path = format!("/v1/pairings/{}", sid.as_str());
  let commit = PairingMessage {
    kind: PairingKind::Commit2,
    value: URL_SAFE_NO_PAD.encode([2; 32]),
  };
  assert_eq!(
    at(app, &d2, "PUT", &path, json(&commit), now).await.0,
    StatusCode::NO_CONTENT
  );
  format!("{path}/messages")
}

async fn assert_repair_browser_authority(
  app: &Router,
  browser: &DeviceKey,
  mailbox: &str,
  now: u64,
  published: bool,
) {
  let audit = at(
    app,
    browser,
    "GET",
    "/v1/security-changes/after/0",
    vec![],
    now,
  )
  .await
  .0;
  let read = at(app, browser, "GET", mailbox, vec![], now).await.0;
  let commit = PairingMessage {
    kind: PairingKind::Commit1,
    value: URL_SAFE_NO_PAD.encode([1; 32]),
  };
  let append = at(app, browser, "POST", mailbox, json(&commit), now)
    .await
    .0;
  if published {
    assert_eq!(
      (audit, read, append),
      (StatusCode::OK, StatusCode::OK, StatusCode::NO_CONTENT)
    );
  } else {
    assert_eq!(
      (audit, read, append),
      (
        StatusCode::FORBIDDEN,
        StatusCode::NOT_FOUND,
        StatusCode::NOT_FOUND
      )
    );
  }
}

fn targets(keys: &[&DeviceKey]) -> LogRepairTargets {
  let mut keys: Vec<_> = keys.iter().map(|key| key.public_key().to_bytes()).collect();
  keys.sort_unstable();
  keys.dedup();
  let count = keys.len().try_into().unwrap();
  let mut digest = Sha256::new();
  digest.update(b"rime/sync/v1/repair-targets");
  digest.update(u64::to_be_bytes(count));
  for key in keys {
    digest.update(key);
  }
  LogRepairTargets {
    count,
    digest: Hex32::from_bytes(&digest.finalize().into()),
  }
}

fn begin(account: &Hex32, range: &LogRepairRange, generation: u64) -> LogRepairControl {
  LogRepairControl::Begin {
    op_id: op(),
    account_id: account.clone(),
    repair_id: op(),
    generation,
    range: range.clone(),
    replace: None,
  }
}

fn marked(writer: &DeviceKey, epoch: &SealedCheckpoint, head: &SyncHead) -> AppendSyncRecord {
  AppendSyncRecord {
    op_id: op(),
    suppress_push: None,
    record: seal_marked_record(
      writer,
      &epoch.keys,
      &RecordDraft {
        after: head,
        created_at: NOW,
        unique_tags: vec![],
        plaintext: b"synthetic failed state",
      },
      &mut OsRng,
    )
    .unwrap(),
  }
}

struct Incident {
  files: Files,
  store: Store,
  app: Router,
  account: Hex32,
  writer: DeviceKey,
  writer_pairs: (DeviceDkg, DeviceDkg),
  kit: DeviceKey,
  kit_pairs: (DeviceDkg, DeviceDkg),
  alternate: DeviceKey,
  alternate_pairs: (DeviceDkg, DeviceDkg),
  honest: DeviceKey,
  honest_pairs: (DeviceDkg, DeviceDkg),
  epoch: SealedCheckpoint,
  failed: AppendSyncRecord,
  range: LogRepairRange,
}

fn ledger(roster: &DeviceList, purpose: KeyPurpose) -> Vec<[u8; 33]> {
  roster
    .devices
    .iter()
    .flat_map(|entry| &entry.pairs)
    .filter(|pair| pair.purpose == purpose)
    .map(|pair| pair.device_share.to_bytes())
    .collect()
}

async fn reshare_repair(f: &Incident, recipient: &DeviceKey, now: u64) -> RecoveryEvidence {
  let roster: DeviceList = ok(&signed_at(&f.app, &f.kit, "GET", DEVICES, vec![], now).await);
  let mut enrollments = Vec::new();
  for (purpose, source) in [
    (KeyPurpose::User, &f.kit_pairs.0),
    (KeyPurpose::Signer, &f.kit_pairs.1),
  ] {
    let ledger = ledger(&roster, purpose);
    let ticket: EnrollmentTicket = ok(
      &signed_at(
        &f.app,
        &f.kit,
        "POST",
        START,
        start_body(reshare_spec(recipient, source, purpose, &ledger)),
        now,
      )
      .await,
    );
    enrollments.push(reshare(ticket, &f.kit, recipient, source));
  }
  let [user, signer] = enrollments.as_slice() else {
    unreachable!()
  };
  let user_pair = contribute_at(&f.app, &f.kit, recipient, user, now).await;
  let signer_pair = contribute_at(&f.app, &f.kit, recipient, signer, now).await;
  for (enrollment, pair) in [(user, &user_pair), (signer, &signer_pair)] {
    let path = message_path(&enrollment.ticket);
    let proof = answer_at(&f.app, recipient, &enrollment.ticket, pair, now).await;
    assert!(matches!(
      ok(&signed_at(&f.app, recipient, "POST", &path, json(&proof), now).await),
      Reply::Active { .. }
    ));
  }
  RecoveryEvidence {
    user: user.context.clone(),
    signer: signer.context.clone(),
    user_pair: user_pair.share.pair_id(),
    signer_pair: signer_pair.share.pair_id(),
  }
}

impl Incident {
  async fn new() -> Self {
    let files = Files::new();
    let store = shared_store(&files);
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    let writer = DeviceKey::generate(&mut OsRng);
    let kit = DeviceKey::generate(&mut OsRng);
    let alternate = DeviceKey::generate(&mut OsRng);
    let honest = DeviceKey::generate(&mut OsRng);
    let writer_pairs = activate_account(&app, &writer).await;
    let honest_pairs = kits::add(
      &app,
      &writer,
      &honest,
      &writer_pairs,
      DeviceKind::Browser,
      None,
    )
    .await;
    let kit_pairs = kits::add(
      &app,
      &writer,
      &kit,
      &writer_pairs,
      DeviceKind::RecoveryKit,
      Some(1),
    )
    .await;
    let alternate_pairs = kits::add(
      &app,
      &writer,
      &alternate,
      &writer_pairs,
      DeviceKind::RecoveryKit,
      Some(2),
    )
    .await;
    let account = ok::<DeviceList>(&signed(&app, &writer, "GET", DEVICES, vec![]).await).account_id;
    let anchor = genesis(&account, &writer);
    let epoch = marked_checkpoint(
      &writer,
      &anchor,
      version(&files, &account, 2),
      &[writer.public_key(), honest.public_key()],
      &[kit.public_key(), alternate.public_key()],
      &[],
    );
    stage_v2(&app, &writer, &epoch, NOW).await;
    let previous = ok(&publish_v2(&app, &writer, &epoch.publish(random()), NOW).await);
    let failed = marked(&writer, &epoch, &previous);
    let mut stale_rules = failed.clone();
    stale_rules.record.header.rules_id = Some(Hex32::from_bytes(&[0; 32]));
    assert_eq!(
      at(&app, &writer, "POST", RECORDS, json(&stale_rules), NOW)
        .await
        .0,
      StatusCode::CONFLICT,
    );
    let failed_head = head_of(&failed.record.header);
    let competing = marked(&honest, &epoch, &previous);
    let appended: AppendSyncReply =
      ok(&at(&app, &writer, "POST", RECORDS, json(&failed), NOW).await);
    assert_eq!(
      appended,
      AppendSyncReply::Appended {
        seq: failed_head.seq
      }
    );
    let behind: AppendSyncReply =
      ok(&at(&app, &honest, "POST", RECORDS, json(&competing), NOW).await);
    assert_eq!(
      behind,
      AppendSyncReply::Behind {
        head: failed_head.seq
      }
    );
    let range = LogRepairRange {
      rules_id: current_sync_rules().rules_id.clone(),
      previous,
      failed: failed_head.clone(),
      head: failed_head,
    };
    Self {
      files,
      store,
      app,
      account,
      writer,
      writer_pairs,
      kit,
      kit_pairs,
      alternate,
      alternate_pairs,
      honest,
      honest_pairs,
      epoch,
      failed,
      range,
    }
  }

  fn revoke(&self, round: LogRepairRound, descendants: &[&DeviceKey]) -> LogRepairControl {
    LogRepairControl::Revoke {
      op_id: op(),
      round,
      member_version: version(&self.files, &self.account, 2),
      authors: targets(&[&self.writer]),
      descendants: targets(descendants),
    }
  }

  async fn advance_head(&self, kits: &[PublicKey]) -> LogRepairRange {
    let browsers = [self.writer.public_key(), self.honest.public_key()];
    let members = [browsers.as_slice(), kits].concat();
    let anchor = self
      .epoch
      .anchor()
      .extend(
        std::slice::from_ref(&self.failed.record.header),
        Some(&browsers),
      )
      .unwrap();
    let next = seal_marked_checkpoint(
      &self.writer,
      EpochKeys::generate(anchor.account(), anchor.epoch() + 1, &mut OsRng),
      &CheckpointDraft {
        member_version: version(&self.files, &self.account, 2),
        members: &members,
        publishers: &browsers,
        recoverers: kits,
        grant: None,
        base: anchor.head(),
        candidate: random(),
        created_at: NOW,
        provisional: &[],
        state: b"another published checkpoint",
        carried_tags: &[],
      },
      &mut OsRng,
    )
    .unwrap();
    stage_v2(&self.app, &self.writer, &next, NOW).await;
    let head = ok(&publish_v2(&self.app, &self.writer, &next.publish(random()), NOW).await);
    LogRepairRange {
      head,
      ..self.range.clone()
    }
  }

  fn candidate(
    &self,
    round: &LogRepairRound,
    evidence: &RecoveryEvidence,
    recipient: &DeviceKey,
    deadline_passed: bool,
  ) -> SealedCheckpoint {
    let boundary = RepairBoundary {
      failed: round.range.failed.clone(),
      head: round.range.head.clone(),
      registration_version: round.registration_version,
    };
    let round = RepairRound {
      store: round.store.clone(),
      repair_id: round.repair_id.clone(),
      generation: round.generation,
    };
    let range = check_repair_range(
      &self.epoch.anchor(),
      &boundary,
      &[RepairEntry::Record(&self.failed.record)],
      &[],
    )
    .unwrap();
    let member_version = version(&self.files, &self.account, 2) + 1;
    let state = b"synthetic repaired state";
    let salt = random();
    let mut roles = MemberRoles {
      browsers: vec![self.honest.public_key(), recipient.public_key()],
      kits: vec![],
    };
    let mut expired = Vec::new();
    if deadline_passed {
      expired.push(self.alternate.public_key());
    } else {
      roles.kits.push(self.alternate.public_key());
    }
    let eligible = [self.honest.public_key(), self.alternate.public_key()];
    let grant = grant_log_repair(
      &self.kit,
      &range,
      (
        self.kit_pairs.0.share.pair_id(),
        self.kit_pairs.1.share.pair_id(),
      ),
      evidence,
      &RepairGrantDraft {
        round: &round,
        member_version,
        roles: &roles,
        eligible: &eligible,
        expired: &expired,
        salt: &salt,
        state,
      },
      &mut OsRng,
    )
    .unwrap();
    let members: Vec<_> = roles.browsers.iter().chain(&roles.kits).copied().collect();
    seal_repair_checkpoint(
      recipient,
      EpochKeys::generate(self.account.to_bytes(), 2, &mut OsRng),
      &CheckpointDraft {
        member_version,
        members: &members,
        publishers: &roles.browsers,
        recoverers: &roles.kits,
        grant: Some(&grant),
        base: &self.range.head,
        candidate: random(),
        created_at: NOW,
        provisional: &[],
        state,
        carried_tags: &[],
      },
      &salt,
      &mut OsRng,
    )
    .unwrap()
  }
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn repair_pins_registrations_and_notification_targets_then_revokes_exactly_s_and_d() {
  let mut f = Incident::new().await;
  let later = marked(&f.writer, &f.epoch, &f.range.head);
  let appended: AppendSyncReply =
    ok(&at(&f.app, &f.writer, "POST", RECORDS, json(&later), NOW).await);
  f.range.head = head_of(&later.record.header);
  assert_eq!(
    appended,
    AppendSyncReply::Appended {
      seq: f.range.head.seq
    }
  );
  let child = DeviceKey::generate(&mut OsRng);
  let child_kit = DeviceKey::generate(&mut OsRng);
  let unrelated = DeviceKey::generate(&mut OsRng);
  let child_pairs = kits::add(
    &f.app,
    &f.writer,
    &child,
    &f.writer_pairs,
    DeviceKind::Browser,
    None,
  )
  .await;
  kits::add(
    &f.app,
    &child,
    &child_kit,
    &child_pairs,
    DeviceKind::RecoveryKit,
    Some(3),
  )
  .await;
  kits::add(
    &f.app,
    &f.honest,
    &unrelated,
    &f.honest_pairs,
    DeviceKind::Browser,
    None,
  )
  .await;
  for key in [&f.writer, &f.honest] {
    assert_eq!(
      signed(&f.app, key, "PUT", SELF_PUSH, json(&subscription()))
        .await
        .0,
      StatusCode::NO_CONTENT,
    );
  }
  let begin = begin(&f.account, &f.range, 1);
  let response = control(&f.app, &f.kit, &begin, NOW).await;
  let LogRepairReply::Begun {
    round,
    registrations,
    repair_target_count,
    ..
  } = ok(&response)
  else {
    panic!("expected an occupied round")
  };
  assert_eq!(repair_target_count, 3);
  assert_eq!(registrations.len(), 6);
  assert!(registrations.iter().all(|reg| reg.head == f.range.head));
  assert_eq!(response, control(&f.app, &f.kit, &begin, NOW).await);
  for key in [&f.writer, &f.honest, &f.kit, &f.alternate, &child_kit] {
    let list: DeviceList = ok(&signed(&f.app, key, "GET", DEVICES, vec![]).await);
    assert_eq!(list.repair_target_count, Some(3));
  }
  assert_eq!(
    control(
      &f.app,
      &f.alternate,
      &LogRepairControl::Cancel {
        op_id: op(),
        round: LogRepairRound {
          generation: 99,
          ..round.clone()
        },
      },
      NOW
    )
    .await
    .0,
    StatusCode::CONFLICT,
  );
  assert_eq!(
    control(&f.app, &f.kit, &f.revoke(round.clone(), &[&child]), NOW)
      .await
      .0,
    StatusCode::CONFLICT,
  );
  assert_eq!(
    control(
      &f.app,
      &f.kit,
      &f.revoke(round.clone(), &[&child, &f.alternate]),
      NOW
    )
    .await
    .0,
    StatusCode::CONFLICT,
  );
  assert_eq!(
    control(
      &f.app,
      &f.kit,
      &f.revoke(round.clone(), &[&child, &child_kit, &f.alternate]),
      NOW
    )
    .await
    .0,
    StatusCode::CONFLICT,
  );
  let mut wrong_version = round.clone();
  wrong_version.registration_version -= 1;
  assert_eq!(
    control(
      &f.app,
      &f.kit,
      &f.revoke(wrong_version, &[&child, &child_kit]),
      NOW
    )
    .await
    .0,
    StatusCode::CONFLICT,
  );
  let mut shifted = round.clone();
  shifted.range.previous = f.range.failed.clone();
  shifted.range.failed = f.range.head.clone();
  assert_eq!(
    control(
      &f.app,
      &f.kit,
      &f.revoke(shifted, &[&child, &child_kit]),
      NOW
    )
    .await
    .0,
    StatusCode::CONFLICT,
  );
  let mut wrong_authors = f.revoke(round.clone(), &[&child, &child_kit]);
  let LogRepairControl::Revoke { authors, .. } = &mut wrong_authors else {
    unreachable!()
  };
  *authors = targets(&[]);
  assert_eq!(
    control(&f.app, &f.kit, &wrong_authors, NOW).await.0,
    StatusCode::CONFLICT
  );
  let revoke = f.revoke(round, &[&child, &child_kit]);
  let result = control(&f.app, &f.kit, &revoke, NOW).await;
  assert!(matches!(ok(&result), LogRepairReply::Revoked { .. }));
  assert_eq!(result, control(&f.app, &f.kit, &revoke, NOW).await);
  let db = sql(&f.files);
  for key in [&f.writer, &child, &child_kit] {
    let state: (String, u64) = db
      .query_row(
        "SELECT state, revocation_at FROM devices WHERE device_key = ?1",
        [key.public_key().to_bytes()],
        |row| Ok((row.get(0)?, row.get(1)?)),
      )
      .unwrap();
    assert_eq!(state, ("revoked".into(), NOW));
  }
  for key in [&f.writer, &f.honest] {
    assert!(
      db.query_row(
        "SELECT EXISTS (SELECT 1 FROM push_deliveries q JOIN devices_changed d
         ON d.id = q.source AND d.account_id = q.account_id
       WHERE q.kind = 'devices' AND q.device_key = ?1 AND d.repair_target_count = 3)",
        [key.public_key().to_bytes()],
        |row| row.get::<_, bool>(0),
      )
      .unwrap()
    );
  }
  for key in [&f.honest, &unrelated, &f.alternate] {
    assert_eq!(
      signed(&f.app, key, "GET", DEVICES, vec![]).await.0,
      StatusCode::OK
    );
  }
}

#[tokio::test]
async fn undiagnosed_kit_reads_the_published_chain_and_cancels_an_occupied_round() {
  let f = Incident::new().await;
  let tail = marked(&f.writer, &f.epoch, &f.range.head);
  let _: AppendSyncReply = ok(&at(&f.app, &f.writer, "POST", RECORDS, json(&tail), NOW).await);
  let pinned = LogRepairRange {
    head: head_of(&tail.record.header),
    ..f.range.clone()
  };
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &pinned, 1), NOW).await)
  else {
    panic!("expected an occupied round");
  };
  let now = round.expires_at - 1;
  f.files.clock.set(now);
  let page: SyncRecords = ok(&at(&f.app, &f.alternate, "GET", AFTER, vec![], now).await);
  let [
    SyncEntry::Checkpoint { header, checkpoint },
    SyncEntry::Record { record },
    _,
  ] = page.records.as_slice()
  else {
    panic!("expected P, X, and a later record");
  };
  let previous = head_of(header);
  let parts = format!("/v1/sync/checkpoints/{}/parts", previous.seq);
  for index in 0..checkpoint.part_count {
    let part: EpochPart = ok(
      &at(
        &f.app,
        &f.alternate,
        "GET",
        &format!("{parts}/{index}"),
        vec![],
        now,
      )
      .await,
    );
    assert_eq!(part, f.epoch.parts[index as usize]);
  }
  let wraps_path = format!("/v1/sync/checkpoints/{}/wraps", previous.seq);
  let fetched: SyncKeyWraps = ok(&at(&f.app, &f.alternate, "GET", &wraps_path, vec![], now).await);
  assert_eq!(rime_api::wraps_root(&fetched.wraps), f.epoch.wraps_root);
  let range = LogRepairRange {
    rules_id: record.header.rules_id.clone().unwrap(),
    previous,
    failed: head_of(&record.header),
    head: page.head,
  };
  let LogRepairReply::Begun { round: visible, .. } =
    ok(&control(&f.app, &f.alternate, &begin(&f.account, &range, 2), now).await)
  else {
    panic!("expected to discover the occupied round");
  };
  assert_eq!(visible, round);
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: visible,
  };
  assert_eq!(
    ok::<LogRepairReply>(&control(&f.app, &f.alternate, &cancel, now).await),
    LogRepairReply::Cancelled {},
  );
  let probe = begin(&f.account, &range, 2);
  assert!(matches!(
    ok(&control(&f.app, &f.alternate, &probe, now).await),
    LogRepairReply::Begun { round: next, .. } if next.generation == 2
  ));
}

#[tokio::test]
async fn alternate_repair_kit_gets_no_write_or_private_sync_authority() {
  let f = Incident::new().await;
  let roster: DeviceList = ok(&signed(&f.app, &f.alternate, "GET", DEVICES, vec![]).await);
  let browser = DeviceKey::generate(&mut OsRng);
  let spec = reshare_spec(
    &browser,
    &f.alternate_pairs.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
  );
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round");
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round, &[]), NOW).await);
  let stage_parts = format!("{EPOCHS}/{}/parts", f.epoch.header.epoch);
  let stage_wraps = format!("{EPOCHS}/{}/wraps", f.epoch.header.epoch);
  for (method, path, body) in [
    ("GET", SELF_KEYS, vec![]),
    (
      "POST",
      RECORDS,
      json(&marked(&f.alternate, &f.epoch, &f.range.head)),
    ),
    ("POST", &stage_parts, json(&f.epoch.parts[0])),
    ("POST", &stage_wraps, json(&wraps(&f.epoch))),
    ("POST", EPOCHS, json(&f.epoch.publish(random()))),
    ("POST", START, start_body(spec)),
  ] {
    assert_eq!(
      at(&f.app, &f.alternate, method, path, body, NOW).await.0,
      StatusCode::SERVICE_UNAVAILABLE,
      "{method} {path}",
    );
  }
}

#[tokio::test]
async fn kit_added_after_p_cannot_read_even_if_it_is_a_recoverer_at_h() {
  let f = Incident::new().await;
  let added = DeviceKey::generate(&mut OsRng);
  kits::add(
    &f.app,
    &f.honest,
    &added,
    &f.honest_pairs,
    DeviceKind::RecoveryKit,
    Some(3),
  )
  .await;
  let kits = [
    f.kit.public_key(),
    f.alternate.public_key(),
    added.public_key(),
  ];
  let range = f.advance_head(&kits).await;
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &begin(&f.account, &range, 1), NOW).await),
    LogRepairReply::Begun { .. }
  ));
  assert_eq!(
    at(&f.app, &added, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
}

#[tokio::test]
async fn alternate_repair_kit_must_still_be_a_recoverer_at_h() {
  let f = Incident::new().await;
  let db = sql(&f.files);
  // Model a registry whose current roles differ from the last published roles.
  let key = f.alternate.public_key().to_bytes();
  let state = "UPDATE devices SET state = ?1 WHERE device_key = ?2";
  db.execute(state, params!["revoked", key]).unwrap();
  let range = f.advance_head(&[f.kit.public_key()]).await;
  db.execute(state, params!["active", key]).unwrap();
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &begin(&f.account, &range, 1), NOW).await),
    LogRepairReply::Begun { .. }
  ));
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
}

#[tokio::test]
async fn alternate_repair_kit_in_the_pinned_descendants_cannot_read() {
  let f = Incident::new().await;
  // Pin synthetic registration evidence for an otherwise eligible P/H recoverer.
  assert_eq!(
    sql(&f.files)
      .execute(
        "UPDATE enrollments SET member_activation_seq = ?1, member_activation_hash = ?2,
       member_activation_version = ?3 WHERE recipient = ?4",
        params![
          f.range.failed.seq,
          f.range.failed.hash.to_bytes(),
          version(&f.files, &f.account, 2),
          f.alternate.public_key().to_bytes(),
        ],
      )
      .unwrap(),
    2,
  );
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await),
    LogRepairReply::Begun {
      repair_target_count: 2,
      ..
    }
  ));
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
}

#[tokio::test]
async fn alternate_repair_kit_needs_both_live_pairs_to_read() {
  let f = Incident::new().await;
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await),
    LogRepairReply::Begun { .. }
  ));
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  local
    .execute(
      "INSERT INTO isolation VALUES (?1, ?2)",
      params![f.account.to_bytes(), CounterKind::Membership as i64],
    )
    .unwrap();
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  local.execute("DELETE FROM isolation", []).unwrap();
  local
    .execute(
      "INSERT INTO tombstones VALUES (?1, ?2, ?3, ?4, ?5)",
      params![
        random::<32>(),
        f.account.to_bytes(),
        f.alternate.public_key().to_bytes(),
        f.alternate_pairs.0.share.pair_id().to_bytes(),
        NOW,
      ],
    )
    .unwrap();
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
}

#[tokio::test]
async fn repair_cancel_takeover_expiry_and_operator_isolation() {
  let f = Incident::new().await;
  let first = begin(&f.account, &f.range, 1);
  let LogRepairReply::Begun { round, .. } = ok(&control(&f.app, &f.kit, &first, NOW).await) else {
    panic!("expected an occupied round")
  };
  let list: DeviceList = ok(&signed(&f.app, &f.alternate, "GET", DEVICES, vec![]).await);
  assert_eq!(list.repair_target_count, Some(1));
  let competing = begin(&f.account, &f.range, 2);
  let LogRepairReply::Begun { round: visible, .. } =
    ok(&control(&f.app, &f.alternate, &competing, NOW).await)
  else {
    panic!("another eligible kit needs the occupied round")
  };
  assert_eq!(visible, round);
  assert_eq!(
    control(&f.app, &f.alternate, &f.revoke(round.clone(), &[]), NOW)
      .await
      .0,
    StatusCode::FORBIDDEN,
  );
  let mut takeover = begin(&f.account, &f.range, 2);
  let LogRepairControl::Begin { replace, .. } = &mut takeover else {
    unreachable!()
  };
  *replace = Some(round.clone());
  let LogRepairReply::Begun { round: second, .. } =
    ok(&control(&f.app, &f.alternate, &takeover, NOW).await)
  else {
    panic!("takeover failed")
  };
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: second.clone(),
  };
  assert_eq!(
    control(&f.app, &f.kit, &f.revoke(second.clone(), &[]), NOW)
      .await
      .0,
    StatusCode::FORBIDDEN,
  );
  assert_eq!(
    at(&f.app, &f.kit, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  assert_eq!(
    control(&f.app, &f.kit, &cancel, NOW).await.0,
    StatusCode::FORBIDDEN
  );
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  local
    .execute(
      "INSERT INTO isolation VALUES (?1, ?2)",
      params![f.account.to_bytes(), CounterKind::Membership as i64],
    )
    .unwrap();
  assert_eq!(
    control(&f.app, &f.alternate, &cancel, NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  local.execute("DELETE FROM isolation", []).unwrap();
  let response = control(&f.app, &f.alternate, &cancel, NOW).await;
  assert_eq!(
    ok::<LogRepairReply>(&response),
    LogRepairReply::Cancelled {}
  );
  assert_eq!(response, control(&f.app, &f.alternate, &cancel, NOW).await);
  let third = begin(&f.account, &f.range, 3);
  let LogRepairReply::Begun { round: third, .. } =
    ok(&control(&f.app, &f.alternate, &third, NOW).await)
  else {
    panic!("begin failed")
  };
  f.files.clock.set(third.expires_at);
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: third.clone(),
  };
  assert_eq!(
    control(&f.app, &f.alternate, &cancel, third.expires_at)
      .await
      .0,
    StatusCode::CONFLICT
  );
  assert_eq!(
    control(&f.app, &f.kit, &cancel, third.expires_at).await.0,
    StatusCode::CONFLICT
  );
  let restart = begin(&f.account, &f.range, 4);
  assert_eq!(
    control(&f.app, &f.alternate, &restart, third.expires_at)
      .await
      .0,
    StatusCode::CONFLICT,
  );
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &restart, third.expires_at).await),
    LogRepairReply::Begun { .. }
  ));
}

#[tokio::test]
async fn repair_rejects_unbound_enrollment_and_kit_recipient() {
  let f = Incident::new().await;
  let browser = DeviceKey::generate(&mut OsRng);
  let roster: DeviceList = ok(&signed(&f.app, &f.honest, "GET", DEVICES, vec![]).await);
  let spec = reshare_spec(
    &browser,
    &f.honest_pairs.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
  );
  let ticket = start(&f.app, &f.honest, spec).await;

  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round")
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round, &[]), NOW).await);
  failure(
    &message(&f.app, &f.honest, &ticket, &Message::Cancel {}).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert_eq!(phase(&f.files, &ticket), "protocol");

  let roster: DeviceList = ok(&signed(&f.app, &f.kit, "GET", DEVICES, vec![]).await);
  let kit_recipient = DeviceKey::generate(&mut OsRng);
  let mut spec = reshare_spec(
    &kit_recipient,
    &f.kit_pairs.0,
    KeyPurpose::User,
    &ledger(&roster, KeyPurpose::User),
  );
  let EnrollmentSpec::Reshare {
    new_device_kind, ..
  } = &mut spec
  else {
    unreachable!()
  };
  *new_device_kind = DeviceKind::RecoveryKit;
  failure(
    &signed(&f.app, &f.kit, "POST", START, start_body(spec)).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
}

#[tokio::test]
async fn repair_begins_with_recorded_partial_registration_in_range() {
  let f = Incident::new().await;
  seed_closed_partial_registration(&f.files, &f.account, &f.honest, &f.range.head, NOW);
  let LogRepairReply::Begun {
    registrations,
    repair_target_count,
    ..
  } = ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round")
  };
  assert_eq!(registrations, [] as [rime_api::RepairEnrollment; 0]);
  assert_eq!(repair_target_count, 1);
}

#[tokio::test]
async fn repair_discovery_retries_keep_the_original_receipt() {
  let f = Incident::new().await;
  let hint_request = begin(&f.account, &f.range, 0);
  let hint = control(&f.app, &f.alternate, &hint_request, NOW).await;
  assert_eq!(
    ok::<LogRepairReply>(&hint),
    LogRepairReply::Available { generation: 1 }
  );
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round")
  };
  assert_eq!(
    control(&f.app, &f.alternate, &hint_request, NOW).await,
    hint
  );
  let discovery = begin(&f.account, &f.range, 2);
  let discovered = control(&f.app, &f.alternate, &discovery, NOW).await;
  assert!(matches!(ok::<LogRepairReply>(&discovered),
    LogRepairReply::Begun { round: found, .. } if found == round));
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  let _: LogRepairReply = ok(&control(&f.app, &f.alternate, &cancel, NOW).await);
  assert_eq!(
    control(&f.app, &f.alternate, &discovery, NOW).await,
    discovered
  );
  let roster: DeviceList = ok(&signed(&f.app, &f.alternate, "GET", DEVICES, vec![]).await);
  assert_eq!(roster.repair_target_count, None);
}

#[tokio::test]
async fn cancellation_tombstones_bound_browser_before_reopening_account() {
  let f = Incident::new().await;
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round")
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round.clone(), &[]), NOW).await);
  let browser = DeviceKey::generate(&mut OsRng);
  let old = reshare_repair(&f, &browser, NOW).await;
  let mailbox = d1_test_mailbox(&f.app, NOW).await;
  assert_repair_browser_authority(&f.app, &browser, &mailbox, NOW, false).await;
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  assert!(matches!(
    ok(&control(&f.app, &f.alternate, &cancel, NOW).await),
    LogRepairReply::Cancelled {}
  ));
  assert_repair_browser_authority(&f.app, &browser, &mailbox, NOW, false).await;
  let roster: DeviceList = ok(&signed(&f.app, &f.honest, "GET", DEVICES, vec![]).await);
  assert_eq!(roster.repair_target_count, None);
  assert_eq!(
    signed(&f.app, &browser, "GET", DEVICES, vec![]).await.0,
    StatusCode::FORBIDDEN
  );
  let old_path = format!(
    "{START}/{}/status",
    Hex32::from_bytes(&old.user.enrollment_id).as_str()
  );
  assert_ne!(
    signed(&f.app, &f.kit, "GET", &old_path, vec![]).await.0,
    StatusCode::OK
  );
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 2), NOW).await)
  else {
    panic!("expected a new round")
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round, &[]), NOW).await);
  let start = reshare_spec(
    &browser,
    &f.kit_pairs.0,
    KeyPurpose::User,
    &known(&f.kit_pairs.0),
  );
  assert_eq!(
    signed(&f.app, &f.kit, "POST", START, start_body(start))
      .await
      .0,
    StatusCode::CONFLICT
  );
}

#[tokio::test]
async fn a_kit_that_authored_in_the_range_cannot_occupy_and_is_revoked_as_an_author() {
  let f = Incident::new().await;
  let tail = marked(&f.alternate, &f.epoch, &f.range.head);
  let range = LogRepairRange {
    head: head_of(&tail.record.header),
    ..f.range.clone()
  };
  assert_eq!(
    ok::<AppendSyncReply>(&at(&f.app, &f.alternate, "POST", RECORDS, json(&tail), NOW).await),
    AppendSyncReply::Appended {
      seq: range.head.seq
    },
  );
  let begin = begin(&f.account, &range, 1);
  assert_eq!(
    control(&f.app, &f.alternate, &begin, NOW).await.0,
    StatusCode::FORBIDDEN
  );
  let LogRepairReply::Begun {
    round,
    repair_target_count,
    ..
  } = ok(&control(&f.app, &f.kit, &begin, NOW).await)
  else {
    panic!("expected an occupied round")
  };
  assert_eq!(repair_target_count, 2);
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  let mut revoke = f.revoke(round, &[]);
  let LogRepairControl::Revoke { authors, .. } = &mut revoke else {
    unreachable!()
  };
  *authors = targets(&[&f.writer, &f.alternate]);
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &revoke, NOW).await);
  assert_eq!(
    signed(&f.app, &f.alternate, "GET", DEVICES, vec![]).await.0,
    StatusCode::FORBIDDEN
  );
}

#[tokio::test]
async fn repair_registration_survives_audit_retention_and_rejects_missing_legacy_evidence() {
  let f = Incident::new().await;
  let child = DeviceKey::generate(&mut OsRng);
  kits::add(
    &f.app,
    &f.writer,
    &child,
    &f.writer_pairs,
    DeviceKind::Browser,
    None,
  )
  .await;
  let db = sql(&f.files);
  let evidence: (u64, [u8; 32], u64, u64) = db.query_row(
    "SELECT min(member_activation_seq), member_activation_hash, min(member_activation_version), count(*)
     FROM enrollments WHERE recipient = ?1",
    [child.public_key().to_bytes()],
    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
  ).unwrap();
  assert_eq!(
    evidence,
    (
      f.range.failed.seq,
      f.range.failed.hash.to_bytes(),
      version(&f.files, &f.account, 2),
      2,
    )
  );
  db.execute(
    "INSERT INTO log_repair_evidence_floor VALUES (?1, ?2)",
    params![f.account.to_bytes(), f.range.head.seq],
  )
  .unwrap();
  db.execute(
    "UPDATE enrollments SET member_activation_seq = NULL, member_activation_hash = NULL,
       member_activation_version = NULL, activation_seq = NULL WHERE recipient = ?1",
    [child.public_key().to_bytes()],
  )
  .unwrap();
  let begin = begin(&f.account, &f.range, 1);
  assert_eq!(
    control(&f.app, &f.alternate, &begin, NOW).await.0,
    StatusCode::CONFLICT
  );
  db.execute(
    "UPDATE enrollments SET member_activation_seq = ?2, member_activation_hash = ?3,
       member_activation_version = ?4, activation_seq = ?2 WHERE recipient = ?1",
    params![
      child.public_key().to_bytes(),
      evidence.0,
      evidence.1,
      evidence.2
    ],
  )
  .unwrap();

  drop((f.app, f.store));
  let restored = shared_store(&f.files);
  let app = f.files.app(restored.clone(), ORIGIN, Registration::Open);
  let now = NOW + 31 * 24 * 3600;
  f.files.clock.set(now);
  let clock = f.files.clock.clone();
  let worker = tokio::spawn(async move { restored.maintain_enrollments(clock).await });
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  tokio::time::timeout(Duration::from_secs(3), async {
    loop {
      let retained: bool = local
        .query_row(
          "SELECT EXISTS (SELECT 1 FROM audit_outbox WHERE account_id = ?1 AND state = 'retention'
         AND COALESCE(actor, target) IS NULL)",
          [f.account.to_bytes()],
          |row| row.get(0),
        )
        .unwrap();
      if retained {
        break;
      }
      tokio::time::sleep(Duration::from_millis(25)).await;
    }
  })
  .await
  .unwrap();
  worker.abort();
  let LogRepairReply::Begun {
    repair_target_count,
    registrations,
    ..
  } = ok(&control(&app, &f.alternate, &begin, now).await)
  else {
    panic!("expected an occupied round")
  };
  assert_eq!(repair_target_count, 2);
  assert_eq!(registrations.len(), 2);
  assert!(registrations.iter().all(|row| row.head == f.range.failed
    && row.member_version == evidence.2
    && row.recipient == key_id(&child)));
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_kit_deadlines"),
    0
  );
}

#[tokio::test]
async fn alternate_repair_kit_cannot_read_or_cancel_after_publication_intent() {
  let f = Incident::new().await;
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round");
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round.clone(), &[]), NOW).await);
  let recipient = DeviceKey::generate(&mut OsRng);
  let evidence = reshare_repair(&f, &recipient, NOW).await;
  let candidate = f.candidate(&round, &evidence, &recipient, false);
  stage_v2(&f.app, &recipient, &candidate, NOW).await;
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::OK,
  );
  sql(&f.files)
    .execute_batch(
      "CREATE TRIGGER reject_repair_publish BEFORE INSERT ON log_repair_publications
       BEGIN SELECT RAISE(ABORT, 'fixture: interrupt publication'); END;",
    )
    .unwrap();
  assert_eq!(
    publish_v2(&f.app, &recipient, &candidate.publish(random()), NOW)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_publish_intents"),
    1
  );
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  let cancel = LogRepairControl::Cancel { op_id: op(), round };
  assert_eq!(
    control(&f.app, &f.alternate, &cancel, NOW).await.0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
}

#[tokio::test]
async fn repair_closes_old_authorization_and_requires_the_new_head_and_membership() {
  let f = Incident::new().await;
  let client = Keys::generate();
  let (old_path, old_lease) = bound_honest_job(&f, &client, "before repair").await;
  let old_version = version(&f.files, &f.account, 2);
  let old_head = f.range.head.clone();
  let old_authorize = JobStep::Authorize {
    lease: old_lease,
    sync_head: old_head.clone(),
    member_version: old_version,
    valid_before: None,
  };
  assert!(matches!(
    ok::<JobStepReply>(
      &at(
        &f.app,
        &f.honest,
        "POST",
        &old_path,
        json(&old_authorize),
        NOW,
      )
      .await,
    ),
    JobStepReply::Authorized { .. }
  ));

  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round");
  };
  assert_eq!(
    at(
      &f.app,
      &f.honest,
      "POST",
      &old_path,
      json(&old_authorize),
      NOW
    )
    .await
    .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round.clone(), &[]), NOW).await);
  let recipient = DeviceKey::generate(&mut OsRng);
  let evidence = reshare_repair(&f, &recipient, NOW).await;
  let candidate = f.candidate(&round, &evidence, &recipient, false);
  stage_v2(&f.app, &recipient, &candidate, NOW).await;
  let published: SyncHead =
    ok(&publish_v2(&f.app, &recipient, &candidate.publish(random()), NOW).await);
  assert_eq!(published.seq, old_head.seq + 1);
  assert_eq!(
    at(
      &f.app,
      &f.honest,
      "POST",
      &old_path,
      json(&old_authorize),
      NOW
    )
    .await
    .0,
    StatusCode::GONE
  );
  let authorization_count = || row_count(&sql(&f.files), "SELECT count(*) FROM job_authorizations");
  assert_eq!(authorization_count(), 0);

  let (fresh_path, lease) = bound_honest_job(&f, &client, "after repair").await;
  let current_version = version(&f.files, &f.account, 2);
  assert!(current_version > old_version);
  for (head, member_version) in [
    (old_head, current_version),
    (published.clone(), old_version),
  ] {
    let request = JobStep::Authorize {
      lease: lease.clone(),
      sync_head: head,
      member_version,
      valid_before: None,
    };
    let response = at(&f.app, &f.honest, "POST", &fresh_path, json(&request), NOW).await;
    assert_eq!(response.0, StatusCode::CONFLICT);
    assert_eq!(authorization_count(), 0);
  }
  let fresh = JobStep::Authorize {
    lease,
    sync_head: published,
    member_version: current_version,
    valid_before: None,
  };
  let response = at(&f.app, &f.honest, "POST", &fresh_path, json(&fresh), NOW).await;
  assert!(matches!(
    ok::<JobStepReply>(&response),
    JobStepReply::Authorized { .. }
  ));
  assert_eq!(authorization_count(), 1);
}

async fn bound_honest_job(f: &Incident, client: &Keys, label: &str) -> (String, LeaseRef) {
  let job = jobs::incoming_job(
    f.account.to_bytes(),
    f.honest_pairs.1.share.public_key().to_bytes(),
    client,
    label,
    NOW,
    NOW + 120,
  );
  let id = Hex32::from_bytes(
    &f.store
      .enqueue_job(job, f.files.clock.clone())
      .await
      .unwrap(),
  );
  let base = format!("/v1/jobs/{}", id.as_str());
  let claim: JobClaim = ok(
    &at(
      &f.app,
      &f.honest,
      "POST",
      &format!("{base}/claim"),
      b"{}".to_vec(),
      NOW,
    )
    .await,
  );
  let lease = LeaseRef {
    lease_id: claim.lease.lease_id,
    fence: claim.lease.fence,
  };
  let steps = format!("{base}/steps");
  let bind = JobStep::BindRequest {
    lease: lease.clone(),
    request_key: op(),
    request_digest: op(),
  };
  let _: JobStepReply = ok(&at(&f.app, &f.honest, "POST", &steps, json(&bind), NOW).await);
  (steps, lease)
}

#[tokio::test]
async fn repair_publish_rejects_a_current_candidate_for_an_occupied_round_with_old_rules() {
  let f = Incident::new().await;
  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), NOW).await)
  else {
    panic!("expected an occupied round");
  };
  let _: LogRepairReply = ok(&control(&f.app, &f.kit, &f.revoke(round.clone(), &[]), NOW).await);
  let recipient = DeviceKey::generate(&mut OsRng);
  let evidence = reshare_repair(&f, &recipient, NOW).await;
  let candidate = f.candidate(&round, &evidence, &recipient, false);
  stage_v2(&f.app, &recipient, &candidate, NOW).await;

  // Keep the staged grant current and change only the occupied round's diagnosis.
  // The grant checks must not mask a missing server-side check of the round itself.
  let previous =
    Hex32::try_from("5600dde537b30ed361b0f3f41398e91fa72bd311a22370e4a72936affd1a9677".to_owned())
      .unwrap();
  let known = known_sync_rules(&previous).unwrap();
  assert_ne!(known.rules_id, current_sync_rules().rules_id);
  assert_eq!(known.series, current_sync_rules().series);
  let mut old = round.clone();
  old.range.rules_id = previous;
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  let set_round = |stored: &LogRepairRound| {
    assert_eq!(
      local
        .execute(
          "UPDATE log_repair_rounds SET round = ?2 WHERE repair_id = ?1",
          params![round.repair_id.to_bytes(), json(stored)],
        )
        .unwrap(),
      1
    );
  };
  set_round(&old);
  assert_eq!(
    publish_v2(&f.app, &recipient, &candidate.publish(random()), NOW)
      .await
      .0,
    StatusCode::CONFLICT
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_publish_intents"),
    0
  );
  assert_eq!(
    row_count(
      &sql(&f.files),
      "SELECT count(*) FROM log_repair_publications"
    ),
    0
  );
  set_round(&round);
  let published: SyncHead =
    ok(&publish_v2(&f.app, &recipient, &candidate.publish(random()), NOW).await);
  assert_eq!(published.seq, round.range.head.seq + 1);
}

#[tokio::test]
async fn repair_publish_rechecks_kit_deadline_and_resumes_only_the_intended_candidate() {
  Box::pin(repair_publish_after_kit_deadline(false)).await;
}

#[tokio::test]
async fn replacement_deadline_keeps_its_original_time_during_repair() {
  Box::pin(repair_publish_after_kit_deadline(true)).await;
}

struct PublishClock {
  deadline: u64,
  reads: AtomicU64,
}

impl Clock for PublishClock {
  fn now(&self) -> u64 {
    let read = self.reads.fetch_add(1, Ordering::Relaxed);
    // Authenticate, enter the writer, and load the candidate first. The
    // deadline arrives at the final comparison before the durable intent.
    if read < 4 {
      self.deadline - 1
    } else {
      self.deadline
    }
  }
}

#[allow(clippy::too_many_lines)]
async fn repair_publish_after_kit_deadline(replacement: bool) {
  let mut f = Incident::new().await;
  let deadline = if replacement {
    std::mem::swap(&mut f.kit, &mut f.alternate);
    std::mem::swap(&mut f.kit_pairs, &mut f.alternate_pairs);
    let roster: DeviceList = ok(&signed(&f.app, &f.kit, "GET", DEVICES, vec![]).await);
    roster
      .devices
      .iter()
      .find(|device| device.device_key == key_id(&f.alternate))
      .unwrap()
      .revocation_at
      .unwrap()
  } else {
    let pending: RevokeDeviceResponse = ok(
      &signed(
        &f.app,
        &f.honest,
        "POST",
        &revoke_path(&f.alternate),
        b"{}".to_vec(),
      )
      .await,
    );
    pending.effective_at
  };
  assert_eq!(deadline, NOW + GRACE);
  let now = deadline - 60;
  f.files.clock.set(now);

  let LogRepairReply::Begun { round, .. } =
    ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 1), now).await)
  else {
    panic!("expected occupied round")
  };
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], now).await.0,
    StatusCode::OK,
  );
  let revoke = f.revoke(round.clone(), &[]);
  assert!(matches!(
    ok(&control(&f.app, &f.kit, &revoke, now).await),
    LogRepairReply::Revoked { .. }
  ));
  let recipient = DeviceKey::generate(&mut OsRng);
  let evidence = reshare_repair(&f, &recipient, now).await;
  assert_eq!(
    at(&f.app, &recipient, "GET", SELF_KEYS, vec![], now)
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE,
  );
  let stale = f.candidate(&round, &evidence, &recipient, false);
  stage_v2(&f.app, &recipient, &stale, now).await;
  let request = stale.publish(random());
  let rejected = if replacement {
    let app = Api::new(
      f.store.clone(),
      Arc::new(PublishClock {
        deadline,
        reads: AtomicU64::new(0),
      }),
      ORIGIN.into(),
      Registration::Open,
      vapid(),
      RELAY.into(),
    )
    .unwrap()
    .attach(router());
    publish_v2(&app, &recipient, &request, deadline - 1).await
  } else {
    f.files.clock.set(deadline);
    publish_v2(&f.app, &recipient, &request, deadline).await
  };
  assert_eq!(rejected.0, StatusCode::CONFLICT);
  f.files.clock.set(deadline);
  assert_eq!(
    at(&f.app, &f.alternate, "GET", AFTER, vec![], deadline)
      .await
      .0,
    StatusCode::FORBIDDEN,
  );
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: round.clone(),
  };
  assert_eq!(
    control(&f.app, &f.alternate, &cancel, deadline).await.0,
    StatusCode::FORBIDDEN,
  );
  let roster: DeviceList = ok(&signed_at(&f.app, &f.kit, "GET", DEVICES, vec![], deadline).await);
  let expired = roster
    .devices
    .iter()
    .find(|device| device.device_key == key_id(&f.alternate))
    .unwrap();
  assert_eq!(expired.state, DeviceState::Revoked);
  assert_eq!(expired.revocation_at, Some(deadline));
  let LogRepairReply::Begun {
    member_version,
    expired_kits,
    ..
  } = ok(&control(&f.app, &f.kit, &begin(&f.account, &f.range, 2), deadline).await)
  else {
    panic!("expected the occupied round with current membership")
  };
  assert_eq!(member_version, version(&f.files, &f.account, 2));
  assert_eq!(expired_kits, [key_id(&f.alternate)]);
  assert_eq!(roster.repair_target_count, Some(1));
  let local = Connection::open(f.files.data().join("local.db")).unwrap();
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_kit_deadlines"),
    1
  );
  let fresh = f.candidate(&round, &evidence, &recipient, true);
  stage_v2(&f.app, &recipient, &fresh, deadline).await;
  let request = fresh.publish(random());
  let mailbox = d1_test_mailbox(&f.app, deadline).await;
  let db = sql(&f.files);
  db.execute_batch(
    "CREATE TRIGGER reject_first_repair_publish BEFORE INSERT ON log_repair_publications
     BEGIN SELECT RAISE(ABORT, 'fixture: interrupt publication'); END;",
  )
  .unwrap();
  assert_eq!(
    publish_v2(&f.app, &recipient, &request, deadline).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert_repair_browser_authority(&f.app, &recipient, &mailbox, deadline, false).await;
  let cancel = LogRepairControl::Cancel {
    op_id: op(),
    round: round.clone(),
  };
  assert_eq!(
    control(&f.app, &f.kit, &cancel, deadline).await.0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  db.execute_batch("DROP TRIGGER reject_first_repair_publish")
    .unwrap();
  drop((f.app, f.store));
  let store = shared_store(&f.files);
  let app = f.files.app(store.clone(), ORIGIN, Registration::Open);
  let head: SyncHead = ok(&publish_v2(&app, &recipient, &request, deadline).await);
  assert_eq!(head, head_of(&fresh.header));
  assert_eq!(head.seq, f.range.head.seq + 1);
  assert_repair_browser_authority(&app, &recipient, &mailbox, deadline, true).await;
  let roster: DeviceList = ok(&signed_at(&app, &recipient, "GET", DEVICES, vec![], deadline).await);
  assert_eq!(roster.repair_target_count, None);
  assert_eq!(
    roster
      .devices
      .iter()
      .find(|device| device.device_key == key_id(&f.kit))
      .unwrap()
      .state,
    DeviceState::Revoked
  );
  assert_eq!(
    row_count(&local, "SELECT count(*) FROM log_repair_kit_deadlines"),
    0
  );
  if !replacement {
    drop((db, local, app));
    restore_after_partial_registration(&f.files, store, &f.account, &recipient, &head, deadline)
      .await;
  }
}

async fn restore_after_partial_registration(
  files: &Files,
  store: Store,
  account: &Hex32,
  owner: &DeviceKey,
  head: &SyncHead,
  now: u64,
) {
  // This later registry row never formed a member, so the published
  // repair still has exactly the same evidence after restoring.
  seed_closed_partial_registration(files, account, owner, head, now);
  let snapshot = files.root.join("repair-with-later-registration.db");
  store.backup(snapshot.clone(), now).await.unwrap();
  drop(store);
  fs::copy(&snapshot, files.data().join("main.db")).unwrap();
  let store = shared_store(files);
  assert!(store.confirm_restore().await.unwrap());
  assert!(
    !store
      .scopes_closed(vec![Scope {
        subject: account.to_bytes(),
        kind: CounterKind::LogHead,
      }])
      .await
      .unwrap()
  );
  let app = files.app(store, ORIGIN, Registration::Open);
  let restored: SyncRecords = ok(&at(&app, owner, "GET", AFTER, vec![], now).await);
  assert_eq!(restored.head, *head);
}

fn seed_closed_partial_registration(
  files: &Files,
  account: &Hex32,
  donor: &DeviceKey,
  head: &SyncHead,
  now: u64,
) {
  let db = sql(files);
  let recipient = random::<32>();
  db.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state, revocation_at)
     VALUES (?1, ?2, 'Fixture', ?3, 0, 'revoked', ?3)",
    params![recipient, account.to_bytes(), now],
  ).unwrap();
  db.execute(
    "INSERT INTO enrollments (
       id, account_id, initiator, recipient, purpose, kind, phase, expires_at,
       list_version, revoked_share, ticket, activation_seq, activation_hash, activation_member_version
     ) VALUES (?1, ?2, ?3, ?4, 'user', 'reshare', 'closed', ?5, 0, zeroblob(33), X'00', ?6, ?7, ?8)",
    params![
      random::<32>(), account.to_bytes(), key_id(donor).to_bytes(), recipient, now,
      head.seq, head.hash.to_bytes(), version(files, account, 2),
    ],
  ).unwrap();
}
