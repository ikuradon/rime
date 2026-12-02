//! Common Rust/Web vectors. All secrets in this fixture are test keys.

use super::*;
use crate::sync::{
  RepairBoundary, RepairCheckpoint, RepairEnrollment, RepairEntry, RepairGrantDraft, RepairRound,
  check_repair_range, grant_log_repair,
};

const HISTORICAL_RULE: &str = "80a2ad65f54a10d4523c526beb17968fcfc5b965a1f6c5bee8b49a929eb87dd1";
const STATE: &[u8] = br#"{"version":2,"clients":[],"requests":[],"secrets":[]}"#;

fn pieces_json(p: &Pieces) -> Value {
  json!({ "header": p.header, "info": p.info, "parts": p.parts, "wraps": p.wraps })
}

fn public(p: &Pieces) -> RepairCheckpoint<'_> {
  RepairCheckpoint {
    header: &p.header,
    info: &p.info,
    parts: &p.parts,
    wraps: &p.wraps,
  }
}

fn evidence(kit: &DeviceKey, target: &DeviceKey) -> RecoveryEvidence {
  let context = |purpose, seed| EnrollmentContext {
    account: ACCOUNT,
    purpose,
    group_key: kit.public_key(),
    source_pair: PairId::from_bytes([seed; 32]),
    enrollment_id: [seed + 1; 32],
    new_device_key: target.public_key(),
    known_shares: [seed + 2; 32],
  };
  RecoveryEvidence {
    user: context(KeyPurpose::User, 10),
    signer: context(KeyPurpose::Signer, 20),
    user_pair: PairId::from_bytes([30; 32]),
    signer_pair: PairId::from_bytes([40; 32]),
  }
}

#[test]
fn rereads_fixed_historical_repair_vector() {
  #[derive(serde::Deserialize)]
  #[serde(rename_all = "camelCase")]
  struct Vector {
    start: String,
    prior_key: String,
    target_key: String,
    initial: Pieces,
    older: SyncRecord,
    end: SyncRecord,
    range: Range,
    checkpoint: Pieces,
    round: RepairRound,
  }
  #[derive(serde::Deserialize)]
  struct Range {
    boundary: RepairBoundary,
    registrations: Vec<RepairEnrollment>,
  }
  let vector: Vector =
    serde_json::from_str(include_str!("sync-repair-historical-vector.json")).unwrap();
  let start = TrustAnchor::from_bytes(&hex::decode(vector.start).unwrap()).unwrap();
  let prior = DeviceKey::import_secret(&hex::decode(vector.prior_key).unwrap()).unwrap();
  let target = DeviceKey::import_secret(&hex::decode(vector.target_key).unwrap()).unwrap();
  let previous = vector.initial.open(&start, &prior).unwrap().anchor;
  let entries = [
    RepairEntry::Record(&vector.older),
    RepairEntry::Record(&vector.end),
  ];
  let boundary = &vector.range.boundary;
  let cp = public(&vector.checkpoint);
  assert_ne!(
    cp.header.rules_id.as_ref(),
    Some(&current_sync_rules().rules_id)
  );
  let range =
    check_repair_range(&previous, boundary, &entries, &vector.range.registrations).unwrap();
  let opened = range.open(&target, cp, &vector.round).unwrap();
  assert_eq!(opened.body.state.as_slice(), STATE);
  let reread = previous
    .open_repaired(&target, &boundary.failed, &entries, cp)
    .unwrap();
  assert_eq!(reread.body.state.as_slice(), STATE);
  assert_eq!(
    previous
      .follow_repaired(&boundary.failed, &entries, cp)
      .unwrap()
      .head(),
    opened.anchor.head()
  );
}

#[allow(
  clippy::too_many_lines,
  reason = "one end-to-end vector and its counterexamples"
)]
#[test]
fn compatible_marks_and_repair_grant_vector() {
  let rng = &mut VectorRng(100);
  let prior = DeviceKey::generate(rng);
  let kit = DeviceKey::generate(rng);
  let target = DeviceKey::generate(rng);
  let initial = TrustAnchor::first(ACCOUNT, prior.public_key());
  let members = [prior.public_key(), kit.public_key()];
  let publishers = [prior.public_key()];
  let recoverers = [kit.public_key()];
  let keys = EpochKeys::generate(ACCOUNT, 1, rng);
  let first = seal_checkpoint(
    &prior,
    keys,
    &CheckpointDraft {
      member_version: 1,
      members: &members,
      publishers: &publishers,
      recoverers: &recoverers,
      grant: None,
      base: initial.head(),
      candidate: new_candidate(rng),
      created_at: 100,
      provisional: &[],
      state: STATE,
      carried_tags: &[],
    },
    rng,
  )
  .unwrap();
  let previous = first.anchor();
  let legacy = seal_record(&prior, &first.keys, &RecordDraft {
    after: previous.head(),
    created_at: 101,
    plaintext: br#"{"kind":"issue_secret","secret":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}"#,
    unique_tags: vec![first.keys.unique_tag("issue", &[&[b'f'; 64]])],
  }, rng).unwrap();
  verify_header(&legacy.header).unwrap();
  let mut older = legacy.clone();
  older.header.rules_id = Some(Hex32::try_from(HISTORICAL_RULE.to_owned()).unwrap());
  sign_header(&prior, &mut older.header, rng).unwrap();
  let opened = open_record(&first.keys, previous.head(), &members, &older).unwrap();
  assert_eq!(
    opened.plaintext,
    open_record(&first.keys, previous.head(), &members, &legacy)
      .unwrap()
      .plaintext
  );
  // X has an authenticated old rule and valid ciphertext, but omits its
  // required opaque secret tag. The supported old vector above keeps it.
  let accepted = older.clone();
  older.header.unique_tags.clear();
  sign_header(&prior, &mut older.header, rng).unwrap();
  let end = seal_marked_record(
    &prior,
    &first.keys,
    &RecordDraft {
      after: &head_of(&older.header),
      created_at: 102,
      plaintext: br#"{"v":999,"kind":"issue_secret"}"#,
      unique_tags: Vec::new(),
    },
    rng,
  )
  .unwrap();
  let boundary = RepairBoundary {
    failed: head_of(&older.header),
    head: head_of(&end.header),
    registration_version: 3,
  };
  let child = DeviceKey::generate(rng);
  let grandchild = DeviceKey::generate(rng);
  let registrations = [
    RepairEnrollment {
      account_id: Hex32::from_bytes(&ACCOUNT),
      enrollment_id: Hex32::from_bytes(&[51; 32]),
      purpose: rime_api::KeyPurpose::User,
      initiator: device_key::key_hex(child.public_key()),
      recipient: device_key::key_hex(grandchild.public_key()),
      head: boundary.failed.clone(),
      member_version: 2,
    },
    RepairEnrollment {
      account_id: Hex32::from_bytes(&ACCOUNT),
      enrollment_id: Hex32::from_bytes(&[52; 32]),
      purpose: rime_api::KeyPurpose::Signer,
      initiator: device_key::key_hex(prior.public_key()),
      recipient: device_key::key_hex(child.public_key()),
      head: boundary.head.clone(),
      member_version: 3,
    },
  ];
  let entries = [RepairEntry::Record(&older), RepairEntry::Record(&end)];
  let range = check_repair_range(&previous, &boundary, &entries, &registrations).unwrap();
  assert_eq!(
    range.authors().collect::<Vec<_>>(),
    [device_key::key_hex(prior.public_key())]
  );
  let mut descendants = [child.public_key(), grandchild.public_key()].map(device_key::key_hex);
  descendants.sort_by(|a, b| a.as_str().cmp(b.as_str()));
  assert_eq!(range.descendants().collect::<Vec<_>>(), descendants);
  assert_eq!(range.rules(), current_sync_rules());
  assert!(check_repair_range(&previous, &boundary, &entries[1..], &[]).is_err());
  assert!(check_repair_range(&previous, &boundary, &entries[..1], &[]).is_err());
  let mut relabelled = legacy.clone();
  relabelled.header.rules_id = older.header.rules_id.clone();
  assert!(verify_header(&relabelled.header).is_err());
  let mut changed_old_rule = older.clone();
  changed_old_rule.header.rules_id = Some(current_sync_rules().rules_id.clone());
  assert!(verify_header(&changed_old_rule.header).is_err());
  let mut unknown = older.clone();
  unknown.header.rules_id = Some(Hex32::from_bytes(&[255; 32]));
  sign_header(&prior, &mut unknown.header, rng).unwrap();
  assert!(matches!(
    verify_header(&unknown.header),
    Err(Error::Sync("unknown sync rules"))
  ));

  let round = RepairRound {
    store: Hex32::from_bytes(&[70; 32]),
    repair_id: Hex32::from_bytes(&[71; 32]),
    generation: 1,
  };
  let evidence = evidence(&kit, &target);
  let roles = MemberRoles {
    browsers: vec![target.public_key()],
    kits: Vec::new(),
  };
  let salt = [90; 32];
  let draft = RepairGrantDraft {
    round: &round,
    eligible: &members,
    member_version: 7,
    roles: &roles,
    expired: &[],
    salt: &salt,
    state: STATE,
  };
  let pairs = (evidence.user.source_pair, evidence.signer.source_pair);
  let grant = grant_log_repair(&kit, &range, pairs, &evidence, &draft, rng).unwrap();
  let encoded = grant.to_bytes().unwrap();
  assert_eq!(RecoveryGrant::from_bytes(&encoded).unwrap(), grant);
  range.check_grant(&grant).unwrap();
  let omitted = check_repair_range(&previous, &boundary, &entries, &registrations[..1]).unwrap();
  assert!(omitted.check_grant(&grant).is_err());
  let shortened_boundary = RepairBoundary {
    head: boundary.failed.clone(),
    ..boundary.clone()
  };
  let shorter = check_repair_range(&previous, &shortened_boundary, &entries[..1], &[]).unwrap();
  assert!(shorter.check_grant(&grant).is_err());
  let mut modified_grant = grant.clone();
  let full = previous
    .extend(&[older.header.clone(), end.header.clone()], Some(&members))
    .unwrap();
  let legacy_grant = grant_recovery(&kit, &full, pairs, &evidence, rng).unwrap();
  modified_grant.sig = legacy_grant.sig;
  assert!(range.check_grant(&modified_grant).is_err());

  let mut bad_roles = roles.clone();
  bad_roles.browsers.push(prior.public_key());
  let bad_draft = RepairGrantDraft {
    roles: &bad_roles,
    ..draft
  };
  assert!(grant_log_repair(&kit, &range, pairs, &evidence, &bad_draft, rng).is_err());
  let cp_draft = CheckpointDraft {
    member_version: draft.member_version,
    members: &roles.browsers,
    publishers: &roles.browsers,
    recoverers: &[],
    grant: Some(&grant),
    base: &boundary.head,
    candidate: [80; 32],
    created_at: 103,
    provisional: &[],
    state: STATE,
    carried_tags: &[],
  };
  let bad_state = CheckpointDraft {
    state: b"changed",
    ..cp_draft
  };
  assert!(
    seal_repair_checkpoint(
      &target,
      EpochKeys::generate(ACCOUNT, 2, rng),
      &bad_state,
      &salt,
      rng
    )
    .is_err()
  );
  let next = seal_repair_checkpoint(
    &target,
    EpochKeys::generate(ACCOUNT, 2, rng),
    &cp_draft,
    &salt,
    rng,
  )
  .unwrap();
  let piece = Pieces::from_sealed(&next);
  assert!(piece.follow(&full).is_err());
  assert!(piece.open(&full, &target).is_err());
  let wrong_round = RepairRound {
    generation: 2,
    ..round.clone()
  };
  assert!(range.open(&target, public(&piece), &wrong_round).is_err());
  assert_eq!(
    range
      .open(&target, public(&piece), &round)
      .unwrap()
      .body
      .state
      .as_slice(),
    STATE
  );
  assert_eq!(
    range.follow(public(&piece), &round).unwrap().head(),
    next.anchor().head()
  );

  let vector = json!({
    "start": hex::encode(initial.to_bytes().unwrap().as_slice()),
    "priorKey": hex::encode(prior.export_secret().as_slice()),
    "targetKey": hex::encode(target.export_secret().as_slice()),
    "accountId": hex::encode(ACCOUNT),
    "initial": pieces_json(&Pieces::from_sealed(&first)),
    "previous": hex::encode(previous.to_bytes().unwrap().as_slice()),
    "legacy": legacy,
    "older": older,
    "accepted": accepted,
    "end": end,
    "unknown": unknown,
    "relabelled": relabelled,
    "range": {
      "boundary": { "head": boundary.head, "failed": boundary.failed, "registration_version": 3 },
      "entries": [{ "kind": "record", "record": older }, { "kind": "record", "record": end }],
      "registrations": registrations,
    },
    "grant": hex::encode(encoded.as_slice()),
    "legacyGrant": hex::encode(legacy_grant.to_bytes().unwrap().as_slice()),
    "checkpoint": pieces_json(&piece),
    "round": { "store": round.store, "repair_id": round.repair_id, "generation": round.generation },
  });
  let path = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/tests/sync-repair-vector.json"
  );
  if std::env::var_os("RIME_UPDATE_SYNC_REPAIR_VECTOR").is_some() {
    std::fs::write(path, serde_json::to_string_pretty(&vector).unwrap() + "\n").unwrap();
  } else {
    assert_eq!(
      serde_json::from_str::<Value>(&std::fs::read_to_string(path).unwrap()).unwrap(),
      vector
    );
  }
}
