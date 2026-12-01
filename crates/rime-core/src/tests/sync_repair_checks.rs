//! Exercises the repair gates with independently verified, synthetic histories.

#![allow(clippy::unwrap_used, reason = "test-only fixture construction")]

use rand_core::OsRng;

use super::*;
use crate::reshare::LookupError;

const ACCOUNT: [u8; 32] = [41; 32];
const SALT: [u8; 32] = [42; 32];
const STATE: &[u8] = b"checkpoint state";
const MEMBER_VERSION: u64 = 7;
const EARLIER_ID: &str = "80a2ad65f54a10d4523c526beb17968fcfc5b965a1f6c5bee8b49a929eb87dd1";

fn earlier_id() -> Hex32 {
  Hex32::try_from(EARLIER_ID.to_owned()).unwrap()
}

struct Scenario {
  publisher: DeviceKey,
  kit: DeviceKey,
  replacement: DeviceKey,
  other_kit: DeviceKey,
  initial: SealedCheckpoint,
  evidence: RecoveryEvidence,
  round: RepairRound,
}

impl Scenario {
  fn new() -> Self {
    let publisher = DeviceKey::generate(&mut OsRng);
    let kit = DeviceKey::generate(&mut OsRng);
    let replacement = DeviceKey::generate(&mut OsRng);
    let other_kit = DeviceKey::generate(&mut OsRng);
    let author = publisher.public_key();
    let recoverers = [kit.public_key(), other_kit.public_key()];
    let initial = seal_marked_checkpoint(
      &publisher,
      EpochKeys::generate(ACCOUNT, 1, &mut OsRng),
      &CheckpointDraft {
        member_version: 1,
        members: &[author, recoverers[0], recoverers[1]],
        publishers: &[author],
        recoverers: &recoverers,
        grant: None,
        base: TrustAnchor::first(ACCOUNT, author).head(),
        candidate: [43; 32],
        created_at: 100,
        provisional: &[],
        state: STATE,
        carried_tags: &[],
      },
      &mut OsRng,
    )
    .unwrap();

    let enrollment = |purpose, label| EnrollmentContext {
      account: ACCOUNT,
      purpose,
      group_key: author,
      source_pair: PairId::from_bytes([label; 32]),
      enrollment_id: [label + 1; 32],
      new_device_key: replacement.public_key(),
      known_shares: [label + 2; 32],
    };
    let evidence = RecoveryEvidence {
      user: enrollment(KeyPurpose::User, 10),
      signer: enrollment(KeyPurpose::Signer, 20),
      user_pair: PairId::from_bytes([30; 32]),
      signer_pair: PairId::from_bytes([40; 32]),
    };

    Self {
      publisher,
      kit,
      replacement,
      other_kit,
      initial,
      evidence,
      round: RepairRound {
        store: Hex32::from_bytes(&[44; 32]),
        repair_id: Hex32::from_bytes(&[45; 32]),
        generation: 1,
      },
    }
  }

  fn record(&self, author: &DeviceKey, after: &SyncHead, mark: Option<Hex32>) -> SyncRecord {
    seal_record_with_mark(
      author,
      &self.initial.keys,
      &RecordDraft {
        after,
        created_at: 101,
        plaintext: br#"{"v":999}"#,
        unique_tags: Vec::new(),
      },
      mark,
      &mut OsRng,
    )
    .unwrap()
  }

  fn first_record(&self, mark: Option<Hex32>) -> SyncRecord {
    self.record(&self.publisher, self.initial.anchor().head(), mark)
  }

  fn range(
    &self,
    records: &[&SyncRecord],
    registrations: &[RepairEnrollment],
  ) -> Result<VerifiedRepairRange> {
    check_repair_range(
      &self.initial.anchor(),
      &boundary(records),
      &records
        .iter()
        .map(|record| RepairEntry::Record(record))
        .collect::<Vec<_>>(),
      registrations,
    )
  }

  fn registration(&self, head: SyncHead, recipient: PublicKey) -> RepairEnrollment {
    RepairEnrollment {
      account_id: Hex32::from_bytes(&ACCOUNT),
      enrollment_id: Hex32::from_bytes(&[46; 32]),
      purpose: rime_api::KeyPurpose::User,
      initiator: device_key::key_hex(self.publisher.public_key()),
      recipient: device_key::key_hex(recipient),
      head,
      member_version: 2,
    }
  }

  fn roles(&self) -> MemberRoles {
    MemberRoles {
      browsers: vec![self.replacement.public_key()],
      kits: vec![],
    }
  }

  fn grant(
    &self,
    range: &VerifiedRepairRange,
    roles: &MemberRoles,
    expired: &[PublicKey],
  ) -> Result<RecoveryGrant> {
    grant_log_repair(
      &self.kit,
      range,
      (
        self.evidence.user.source_pair,
        self.evidence.signer.source_pair,
      ),
      &self.evidence,
      &RepairGrantDraft {
        round: &self.round,
        member_version: MEMBER_VERSION,
        roles,
        eligible: &[self.other_kit.public_key()],
        expired,
        salt: &SALT,
        state: STATE,
      },
      &mut OsRng,
    )
  }

  fn seal(&self, grant: &RecoveryGrant, roles: &MemberRoles) -> Result<SealedCheckpoint> {
    let members = sorted_members(roles);
    seal_repair_checkpoint(
      &self.replacement,
      EpochKeys::generate(ACCOUNT, 2, &mut OsRng),
      &CheckpointDraft {
        member_version: MEMBER_VERSION,
        members: &members,
        publishers: &roles.browsers,
        recoverers: &roles.kits,
        grant: Some(grant),
        base: &grant.base,
        candidate: [47; 32],
        created_at: 102,
        provisional: &[],
        state: STATE,
        carried_tags: &[],
      },
      &SALT,
      &mut OsRng,
    )
  }

  fn resign(&self, grant: &mut RecoveryGrant) {
    grant.sig = self
      .kit
      .sign_digest(
        &DeviceKeyMessage::recovery_grant(grant.digest().unwrap()),
        &mut OsRng,
      )
      .unwrap();
    grant.check_signature().unwrap();
  }
}

fn boundary(records: &[&SyncRecord]) -> RepairBoundary {
  RepairBoundary {
    failed: head_of(&records.first().unwrap().header),
    head: head_of(&records.last().unwrap().header),
    registration_version: 3,
  }
}

fn sorted_members(roles: &MemberRoles) -> Vec<PublicKey> {
  let mut members: Vec<_> = roles.browsers.iter().chain(&roles.kits).copied().collect();
  members.sort_unstable_by_key(|key| key.to_bytes());
  members
}

fn info(cp: &SealedCheckpoint) -> CheckpointInfo {
  let publish = cp.publish([48; 32]);
  CheckpointInfo {
    epoch: publish.epoch,
    member_version: publish.member_version,
    base: publish.base,
    candidate: publish.candidate,
    part_count: publish.part_count,
    wrap_count: publish.wrap_count,
    wraps_root: publish.wraps_root,
  }
}

fn proof<'a>(cp: &'a SealedCheckpoint, info: &'a CheckpointInfo) -> RepairCheckpoint<'a> {
  RepairCheckpoint {
    header: &cp.header,
    info,
    parts: &cp.parts,
    wraps: &cp.wraps,
  }
}

#[test]
fn accepts_older_same_series_record_after_newer_one() {
  let scenario = Scenario::new();
  let latest = scenario.first_record(Some(current_sync_rules().rules_id.clone()));
  let older = scenario.record(
    &scenario.publisher,
    &head_of(&latest.header),
    Some(earlier_id()),
  );
  let range = scenario.range(&[&latest, &older], &[]).unwrap();
  assert_eq!(range.boundary().head, head_of(&older.header));
}

#[test]
fn rejects_unmarked_repair_range() {
  let scenario = Scenario::new();
  let marked = scenario.first_record(Some(earlier_id()));
  let legacy = scenario.record(&scenario.publisher, &head_of(&marked.header), None);
  verify_header(&legacy.header).unwrap();
  assert!(matches!(
    scenario.range(&[&marked, &legacy], &[]),
    Err(Error::Sync("unmarked or incompatible repair rules"))
  ));
}

#[test]
fn rejects_a_grant_from_a_kit_in_either_target_set() {
  let scenario = Scenario::new();
  let authored = scenario.record(
    &scenario.kit,
    scenario.initial.anchor().head(),
    Some(earlier_id()),
  );
  let range = scenario.range(&[&authored], &[]).unwrap();
  assert!(range.authors().any(|key| key == authored.header.author_key));
  assert!(matches!(
    scenario.grant(&range, &scenario.roles(), &[]),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));

  let marked = scenario.first_record(Some(earlier_id()));
  let registered = scenario.registration(head_of(&marked.header), scenario.kit.public_key());
  let range = scenario
    .range(&[&marked], std::slice::from_ref(&registered))
    .unwrap();
  assert!(range.descendants().any(|key| key == registered.recipient));
  assert!(matches!(
    scenario.grant(&range, &scenario.roles(), &[]),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));
}

#[test]
fn binds_the_registration_digest_independently_of_targets() {
  let scenario = Scenario::new();
  let marked = scenario.first_record(Some(earlier_id()));
  let registration =
    scenario.registration(head_of(&marked.header), scenario.other_kit.public_key());
  let original = scenario
    .range(&[&marked], std::slice::from_ref(&registration))
    .unwrap();
  let grant = scenario.grant(&original, &scenario.roles(), &[]).unwrap();

  let changed = RepairEnrollment {
    enrollment_id: Hex32::from_bytes(&[49; 32]),
    ..registration
  };
  let replacement = scenario.range(&[&marked], &[changed]).unwrap();
  assert!(original.authors().eq(replacement.authors()));
  assert!(original.descendants().eq(replacement.descendants()));
  original.check_grant(&grant).unwrap();
  assert!(matches!(
    replacement.check_grant(&grant),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));
}

struct Registry<'a> {
  kit: PublicKey,
  evidence: &'a RecoveryEvidence,
  roles: MemberRoles,
}

impl PublishRegistry for Registry<'_> {
  fn roles(
    &self,
    account: &[u8; 32],
    version: u64,
  ) -> core::result::Result<MemberRoles, LookupError> {
    if *account == ACCOUNT && version == MEMBER_VERSION {
      Ok(self.roles.clone())
    } else {
      Err(LookupError)
    }
  }

  fn recovery(&self, id: &[u8; 32]) -> core::result::Result<Option<RecoveryFacts>, LookupError> {
    Ok(
      [
        (&self.evidence.user, self.evidence.user_pair),
        (&self.evidence.signer, self.evidence.signer_pair),
      ]
      .into_iter()
      .find(|(context, _)| context.enrollment_id == *id)
      .map(|(context, result_pair)| RecoveryFacts {
        account: context.account,
        purpose: context.purpose,
        source_device: self.kit,
        source_pair: context.source_pair,
        new_device: context.new_device_key,
        result_pair,
        result_active: true,
        source_could_recover_at_activation: true,
        new_device_is_browser: true,
      }),
    )
  }
}

fn replace_checkpoint_grant(
  mut checkpoint: SealedCheckpoint,
  new_grant: &RecoveryGrant,
  author: &DeviceKey,
) -> SealedCheckpoint {
  // Preserve the encrypted test body and all wraps while changing the signed public grant.
  assert_eq!(checkpoint.parts.len(), 1);
  let data = from_b64(&checkpoint.parts[0].data, MAX_EPOCH_PART_BYTES).unwrap();
  let mut reader = Reader::open(&data, Kind::CheckpointData, max_checkpoint_ciphertext()).unwrap();
  let (publishers, recoverers, root, _) =
    read_public(&mut reader, &ACCOUNT, &info(&checkpoint)).unwrap();
  let sealed = reader.take(reader.remaining()).unwrap();
  let mut writer = Writer::new(Kind::CheckpointData, data.len());
  write_keys(&mut writer, &publishers).unwrap();
  write_keys(&mut writer, &recoverers).unwrap();
  writer.bytes(&root);
  writer.u8(2);
  new_grant.write_body(&mut writer).unwrap();
  writer.bytes(sealed);
  checkpoint.parts[0].data = to_b64(&writer.finish()).unwrap();
  checkpoint.parts_root = parts_root(&[part_digest(&checkpoint.parts[0])]);
  checkpoint.header.rules_id = Some(new_grant.repair.as_ref().unwrap().rules_id.clone());
  checkpoint.header.ciphertext_hash = Hex32::from_bytes(&checkpoint.parts_root);
  sign_header(author, &mut checkpoint.header, &mut OsRng).unwrap();
  checkpoint
}

fn older_diagnosis(scenario: &Scenario, grant: &RecoveryGrant) -> RecoveryGrant {
  let mut earlier = grant.clone();
  earlier.repair.as_mut().unwrap().rules_id = earlier_id();
  scenario.resign(&mut earlier);
  earlier
}

#[test]
fn requires_current_diagnosis_for_publish_but_accepts_historical_checkpoint() {
  let scenario = Scenario::new();
  let record = scenario.first_record(Some(earlier_id()));
  let range = scenario.range(&[&record], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let old_grant = older_diagnosis(&scenario, &grant);
  let checkpoint = replace_checkpoint_grant(
    scenario.seal(&grant, &roles).unwrap(),
    &old_grant,
    &scenario.replacement,
  );
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);

  assert_eq!(
    range.follow(cp, &scenario.round).unwrap().head(),
    &head_of(cp.header)
  );
  assert_eq!(
    range
      .open(&scenario.replacement, cp, &scenario.round)
      .unwrap()
      .body
      .state
      .as_slice(),
    STATE
  );
  let registry = Registry {
    kit: scenario.kit.public_key(),
    evidence: &scenario.evidence,
    roles,
  };
  assert!(matches!(
    range.check_publish(cp, &scenario.round, &[], &registry),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));
  assert!(matches!(
    range.check_grant(&old_grant),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));
}

#[test]
fn rejects_historical_diagnosis_older_than_any_record_in_range() {
  let scenario = Scenario::new();
  let current = &current_sync_rules().rules_id;
  let earlier = earlier_id();
  for (first, second) in [(current, &earlier), (&earlier, current)] {
    let first = scenario.first_record(Some(first.clone()));
    let second = scenario.record(
      &scenario.publisher,
      &head_of(&first.header),
      Some(second.clone()),
    );
    let range = scenario.range(&[&first, &second], &[]).unwrap();
    let roles = scenario.roles();
    let grant = scenario.grant(&range, &roles, &[]).unwrap();
    let old_grant = older_diagnosis(&scenario, &grant);
    let checkpoint = replace_checkpoint_grant(
      scenario.seal(&grant, &roles).unwrap(),
      &old_grant,
      &scenario.replacement,
    );
    let meta = info(&checkpoint);
    let cp = proof(&checkpoint, &meta);
    assert!(matches!(
      range.follow(cp, &scenario.round),
      Err(Error::Sync(
        "repair grant does not cover the verified range"
      ))
    ));
  }
}

#[test]
fn excludes_expired_kits_from_checkpoint_recipients() {
  let scenario = Scenario::new();
  let marked = scenario.first_record(Some(earlier_id()));
  let range = scenario.range(&[&marked], &[]).unwrap();
  let roles = MemberRoles {
    kits: vec![scenario.other_kit.public_key()],
    ..scenario.roles()
  };
  let mut grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let expired = vec![scenario.other_kit.public_key()];
  assert!(scenario.grant(&range, &roles, &expired).is_err());
  grant.repair.as_mut().unwrap().expired = expired;
  scenario.resign(&mut grant);

  let checkpoint = replace_checkpoint_grant(checkpoint, &grant, &scenario.replacement);
  let meta = info(&checkpoint);
  assert!(matches!(
    range.open(
      &scenario.replacement,
      proof(&checkpoint, &meta),
      &scenario.round
    ),
    Err(Error::Sync("repair grant does not match the checkpoint"))
  ));
  assert!(matches!(
    scenario.seal(&grant, &roles),
    Err(Error::Sync("repair grant does not match the checkpoint"))
  ));
}

#[test]
fn reader_checks_recipients_against_both_target_sets() {
  let scenario = Scenario::new();
  let marked = scenario.first_record(Some(earlier_id()));
  let registration =
    scenario.registration(head_of(&marked.header), scenario.other_kit.public_key());
  let range = scenario.range(&[&marked], &[registration]).unwrap();
  let roles = scenario.roles();
  let valid = scenario.grant(&range, &roles, &[]).unwrap();

  let mut publishers = vec![
    scenario.publisher.public_key(),
    scenario.replacement.public_key(),
  ];
  publishers.sort_unstable_by_key(|key| key.to_bytes());
  for roles in [
    MemberRoles {
      browsers: publishers,
      kits: vec![],
    },
    MemberRoles {
      kits: vec![scenario.other_kit.public_key()],
      ..roles
    },
  ] {
    let mut grant = valid.clone();
    let authority = Authority {
      publishers: roles.browsers.clone(),
      recoverers: roles.kits.clone(),
    };
    grant.repair.as_mut().unwrap().members =
      member_commitment(&authority, &sorted_members(&roles)).unwrap();
    scenario.resign(&mut grant);
    range.check_grant(&grant).unwrap();
    let checkpoint = scenario.seal(&grant, &roles).unwrap();
    let meta = info(&checkpoint);
    assert!(matches!(
      range.open(
        &scenario.replacement,
        proof(&checkpoint, &meta),
        &scenario.round
      ),
      Err(Error::Sync("repair round or members differ"))
    ));
  }
}

#[test]
fn repair_publish_requires_its_own_gate_and_matching_deadline_tombstones() {
  let scenario = Scenario::new();
  let marked = scenario.first_record(Some(earlier_id()));
  let range = scenario.range(&[&marked], &[]).unwrap();
  let roles = scenario.roles();
  let expired = [scenario.other_kit.public_key()];
  let grant = scenario.grant(&range, &roles, &expired).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);
  let registry = Registry {
    kit: scenario.kit.public_key(),
    evidence: &scenario.evidence,
    roles,
  };

  assert_eq!(
    range
      .check_publish(cp, &scenario.round, &expired, &registry)
      .unwrap()
      .head(),
    &head_of(cp.header)
  );
  assert!(matches!(
    range.check_publish(cp, &scenario.round, &[], &registry),
    Err(Error::Sync("repair deadline tombstones differ"))
  ));
  assert!(matches!(
    range.end.check_publish(
      range.end.head(),
      cp.header,
      cp.info,
      cp.parts,
      cp.wraps,
      &registry
    ),
    Err(Error::Sync("repair grant requires the repair publish gate"))
  ));
}

#[test]
fn rejects_mixed_series_and_mark_after_current_in_full_range() {
  let scenario = Scenario::new();
  let earlier = known_sync_rules(&earlier_id()).unwrap();
  let current = current_sync_rules();
  let newest = scenario.first_record(Some(current.rules_id.clone()));
  let older = scenario.record(
    &scenario.publisher,
    &head_of(&newest.header),
    Some(earlier.rules_id.clone()),
  );
  let entries = [RepairEntry::Record(&newest), RepairEntry::Record(&older)];
  let boundary = boundary(&[&newest, &older]);
  let anchor = scenario.initial.anchor();

  let bumped = SyncRules {
    series: current.series + 1,
    ..current.clone()
  };
  let incompatible = [earlier.clone(), bumped.clone()];
  assert!(matches!(
    check_repair_range_in(&anchor, &boundary, &entries, &[], &incompatible, &bumped),
    Err(Error::Sync("unmarked or incompatible repair rules"))
  ));
  let same_series = [earlier.clone(), current.clone()];
  assert!(matches!(
    check_repair_range_in(&anchor, &boundary, &entries, &[], &same_series, earlier),
    Err(Error::Sync("unmarked or incompatible repair rules"))
  ));
}
