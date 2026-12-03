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
    seal_repair_for(&self.replacement, grant, roles)
  }

  fn resign(&self, grant: &mut RecoveryGrant) {
    resign_grant(&self.kit, grant);
  }
}

fn seal_repair_for(
  author: &DeviceKey,
  grant: &RecoveryGrant,
  roles: &MemberRoles,
) -> Result<SealedCheckpoint> {
  seal_repair_checkpoint(
    author,
    EpochKeys::generate(ACCOUNT, grant.epoch, &mut OsRng),
    &CheckpointDraft {
      member_version: grant.repair.as_ref().unwrap().member_version,
      members: &sorted_members(roles),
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

fn resign_grant(kit: &DeviceKey, grant: &mut RecoveryGrant) {
  grant.sig = kit
    .sign_digest(
      &DeviceKeyMessage::recovery_grant(grant.digest().unwrap()),
      &mut OsRng,
    )
    .unwrap();
  grant.check_signature().unwrap();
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
  let opened = scenario.initial.anchor().open_repaired(
    &scenario.replacement,
    &range.boundary().failed,
    &[RepairEntry::Record(&record)],
    cp,
  );
  assert_eq!(opened.unwrap().body.state.as_slice(), STATE);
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
    assert!(matches!(
      scenario.initial.anchor().follow_repaired(
        &range.boundary().failed,
        &[RepairEntry::Record(&first), RepairEntry::Record(&second)],
        cp,
      ),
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
    scenario.initial.anchor().follow_repaired(
      &range.boundary().failed,
      &[RepairEntry::Record(&marked)],
      proof(&checkpoint, &meta),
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
  for (roles, author_is_recipient) in [
    (
      MemberRoles {
        browsers: publishers,
        kits: vec![],
      },
      true,
    ),
    (
      MemberRoles {
        kits: vec![scenario.other_kit.public_key()],
        ..roles
      },
      false,
    ),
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
    let reread = scenario.initial.anchor().follow_repaired(
      &range.boundary().failed,
      &[RepairEntry::Record(&marked)],
      proof(&checkpoint, &meta),
    );
    if author_is_recipient {
      assert!(matches!(
        reread,
        Err(Error::Sync("repair recipients include a range author"))
      ));
    } else {
      // The ledger-based exclusion is enforced at publication.
      assert_eq!(reread.unwrap().head(), &head_of(&checkpoint.header));
    }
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
    range.public.end.check_publish(
      range.public.end.head(),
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

#[test]
#[allow(
  clippy::too_many_lines,
  reason = "one signed history and its independent counterexamples"
)]
fn published_reader_binds_the_observation_range_and_wraps() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let first = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&first.header);
  let last = scenario.record(&scenario.publisher, &failed, Some(earlier_id()));
  let end = head_of(&last.header);
  let range = scenario.range(&[&first, &last], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let entries = [RepairEntry::Record(&first), RepairEntry::Record(&last)];
  let cp = proof(&checkpoint, &meta);
  assert_eq!(
    previous
      .follow_repaired(&failed, &entries, cp)
      .unwrap()
      .head(),
    &head_of(cp.header),
  );
  assert_eq!(previous.head(), scenario.initial.anchor().head());

  let wrong_hash = SyncHead {
    hash: end.hash.clone(),
    ..failed.clone()
  };
  for observed in [&wrong_hash, &end] {
    assert!(matches!(
      previous.follow_repaired(observed, &entries, cp),
      Err(Error::Sync("repair range endpoints differ"))
    ));
  }

  let extension = scenario.record(&scenario.publisher, &end, Some(earlier_id()));
  let fork = scenario.record(&scenario.publisher, &failed, Some(earlier_id()));
  let unmarked = scenario.record(&scenario.publisher, &failed, None);
  let mut bad_ciphertext = first.clone();
  bad_ciphertext.ciphertext.clone_from(&last.ciphertext);
  let mut bad_signature = first.clone();
  bad_signature.header.sig.clone_from(&last.header.sig);
  for altered in [
    &[][..],
    &entries[..1],
    &[entries[0], entries[1], RepairEntry::Record(&extension)],
    &[entries[0], RepairEntry::Record(&fork)],
    &[entries[0], RepairEntry::Record(&unmarked)],
    &[RepairEntry::Record(&bad_ciphertext), entries[1]],
  ] {
    assert!(
      previous.follow_repaired(&failed, altered, cp).is_err(),
      "{altered:?}"
    );
  }
  for altered in [&entries[1..], &[entries[1], entries[0]]] {
    assert!(matches!(
      previous.follow_repaired(&failed, altered, cp),
      Err(Error::Sync("record does not follow the head"))
    ));
  }
  assert!(matches!(
    previous.follow_repaired(
      &failed,
      &[RepairEntry::Record(&bad_signature), entries[1]],
      cp
    ),
    Err(Error::InvalidSignature)
  ));

  let mut bad_parts = checkpoint.parts.clone();
  let mut data = from_b64(&bad_parts[0].data, MAX_EPOCH_PART_BYTES).unwrap();
  *data.last_mut().unwrap() ^= 1;
  bad_parts[0].data = to_b64(&data).unwrap();
  assert!(matches!(
    previous.follow_repaired(
      &failed,
      &entries,
      RepairCheckpoint {
        parts: &bad_parts,
        ..cp
      }
    ),
    Err(Error::Sync("parts do not match"))
  ));

  let substituted_wraps = [wrap_keys(
    &scenario.replacement,
    scenario.replacement.public_key(),
    &checkpoint.keys,
    &mut OsRng,
  )
  .unwrap()];
  let substituted_info = CheckpointInfo {
    wraps_root: Hex32::from_bytes(&wraps_root(&substituted_wraps)),
    ..meta.clone()
  };
  assert!(matches!(
    previous.follow_repaired(
      &failed,
      &entries,
      RepairCheckpoint {
        info: &substituted_info,
        ..cp
      }
    ),
    Err(Error::Sync("wraps do not match the server's root"))
  ));
  assert!(matches!(
    previous.follow_repaired(
      &failed,
      &entries,
      RepairCheckpoint {
        info: &substituted_info,
        wraps: &substituted_wraps,
        ..cp
      }
    ),
    Err(Error::Sync("wraps differ from the author's"))
  ));

  let mut changed = grant.clone();
  changed.repair.as_mut().unwrap().state[0] ^= 1;
  scenario.resign(&mut changed);
  let different_state = replace_checkpoint_grant(checkpoint, &changed, &scenario.replacement);
  let info = info(&different_state);
  let cp = proof(&different_state, &info);
  previous.follow_repaired(&failed, &entries, cp).unwrap();
  assert!(matches!(
    previous.open_repaired(&scenario.replacement, &failed, &entries, cp),
    Err(Error::Sync("repair state commitment differs"))
  ));
}

#[test]
fn published_reader_checks_signed_grant_fields_and_accepts_a_separately_signed_round() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let record = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&record.header);
  let range = scenario.range(&[&record], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let entries = [RepairEntry::Record(&record)];
  for edit in [
    (|repair: &mut RepairGrant| repair.store[0] ^= 1) as fn(&mut RepairGrant),
    |repair| repair.repair_id[0] ^= 1,
    |repair| repair.generation += 1,
    |repair| repair.registrations[0] ^= 1,
    |repair| repair.descendants.digest[0] ^= 1,
  ] {
    let mut altered = grant.clone();
    edit(altered.repair.as_mut().unwrap());
    let cp = replace_checkpoint_grant(
      scenario.seal(&grant, &roles).unwrap(),
      &altered,
      &scenario.replacement,
    );
    let meta = info(&cp);
    assert!(matches!(
      previous.follow_repaired(&failed, &entries, proof(&cp, &meta)),
      Err(Error::Sync(
        "checkpoint author is not trusted by this device"
      ))
    ));
  }
  for edit in [
    (|repair: &mut RepairGrant| repair.previous.hash = Hex32::from_bytes(&[91; 32]))
      as fn(&mut RepairGrant),
    |repair| repair.failed.hash = Hex32::from_bytes(&[92; 32]),
    |repair| repair.authors.count += 1,
    |repair| repair.authors.digest[0] ^= 1,
  ] {
    let mut altered = grant.clone();
    edit(altered.repair.as_mut().unwrap());
    scenario.resign(&mut altered);
    let cp = scenario.seal(&altered, &roles).unwrap();
    assert!(matches!(
      previous.follow_repaired(&failed, &entries, proof(&cp, &info(&cp))),
      Err(Error::Sync(
        "repair grant does not cover the verified range"
      ))
    ));
  }
  let mut other_round = grant;
  other_round.repair.as_mut().unwrap().generation += 1;
  scenario.resign(&mut other_round);
  let cp = scenario.seal(&other_round, &roles).unwrap();
  let meta = info(&cp);
  let cp = proof(&cp, &meta);
  assert!(range.follow(cp, &scenario.round).is_err());
  assert_eq!(
    previous
      .follow_repaired(&failed, &entries, cp)
      .unwrap()
      .head(),
    &head_of(cp.header),
  );
}

fn ordinary_checkpoint(
  scenario: &Scenario,
  epoch: u64,
  after: &SyncHead,
  member_version: u64,
  roles: &MemberRoles,
) -> SealedCheckpoint {
  seal_marked_checkpoint(
    &scenario.publisher,
    EpochKeys::generate(ACCOUNT, epoch, &mut OsRng),
    &CheckpointDraft {
      member_version,
      members: &sorted_members(roles),
      publishers: &roles.browsers,
      recoverers: &roles.kits,
      grant: None,
      base: after,
      candidate: [53; 32],
      created_at: 102,
      provisional: &[],
      state: STATE,
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap()
}

fn recovery_for(template: &RecoveryEvidence, author: &DeviceKey) -> RecoveryEvidence {
  let mut evidence = template.clone();
  evidence.user.new_device_key = author.public_key();
  evidence.signer.new_device_key = author.public_key();
  evidence
}

fn delegated_checkpoint(
  anchor: &TrustAnchor,
  kit: &DeviceKey,
  author: &DeviceKey,
  template: &RecoveryEvidence,
  member_version: u64,
  recoverers: &[PublicKey],
) -> SealedCheckpoint {
  let evidence = recovery_for(template, author);
  let grant = grant_recovery(
    kit,
    anchor,
    (evidence.user.source_pair, evidence.signer.source_pair),
    &evidence,
    &mut OsRng,
  )
  .unwrap();
  let publishers = [author.public_key()];
  let members: Vec<_> = publishers.iter().chain(recoverers).copied().collect();
  seal_marked_checkpoint(
    author,
    EpochKeys::generate(ACCOUNT, grant.epoch, &mut OsRng),
    &CheckpointDraft {
      member_version,
      members: &members,
      publishers: &publishers,
      recoverers,
      grant: Some(&grant),
      base: anchor.head(),
      candidate: [55; 32],
      created_at: 102,
      provisional: &[],
      state: STATE,
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap()
}

#[test]
#[allow(
  clippy::too_many_lines,
  reason = "one signed history and all uses of its author set"
)]
fn in_range_checkpoint_grantors_are_excluded_from_repair_roles_and_wraps() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let x = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&x.header);
  let after_x = previous
    .extend(std::slice::from_ref(&x.header), None)
    .unwrap();
  let delegate = DeviceKey::generate(&mut OsRng);
  let kit = scenario.kit.public_key();
  let new_device = scenario.replacement.public_key();
  let other_kit = scenario.other_kit.public_key();

  // K delegates and leaves the recoverer set. N becomes a recoverer just
  // long enough to delegate back to the original publisher, restoring K.
  let first = delegated_checkpoint(
    &after_x,
    &scenario.kit,
    &delegate,
    &scenario.evidence,
    2,
    &[other_kit, new_device],
  );
  let last = delegated_checkpoint(
    &first.anchor(),
    &scenario.replacement,
    &scenario.publisher,
    &scenario.evidence,
    3,
    &[kit, other_kit],
  );
  let first_info = info(&first);
  let last_info = info(&last);
  let entries = [
    RepairEntry::Record(&x),
    RepairEntry::Checkpoint(proof(&first, &first_info)),
    RepairEntry::Checkpoint(proof(&last, &last_info)),
  ];
  let boundary = RepairBoundary {
    failed: failed.clone(),
    head: head_of(&last.header),
    registration_version: 3,
  };
  let range = check_repair_range(&previous, &boundary, &entries, &[]).unwrap();
  let clean_author = DeviceKey::generate(&mut OsRng);
  let clean_evidence = recovery_for(&scenario.evidence, &clean_author);
  let clean_roles = MemberRoles {
    browsers: vec![clean_author.public_key()],
    kits: Vec::new(),
  };
  let issue = |issuer: &DeviceKey| {
    grant_log_repair(
      issuer,
      &range,
      (
        clean_evidence.user.source_pair,
        clean_evidence.signer.source_pair,
      ),
      &clean_evidence,
      &RepairGrantDraft {
        round: &scenario.round,
        member_version: MEMBER_VERSION,
        roles: &clean_roles,
        eligible: &[],
        expired: &[],
        salt: &SALT,
        state: STATE,
      },
      &mut OsRng,
    )
  };
  let clean_grant = issue(&scenario.other_kit).unwrap();
  let clean = seal_repair_for(&clean_author, &clean_grant, &clean_roles).unwrap();
  previous
    .follow_repaired(&failed, &entries, proof(&clean, &info(&clean)))
    .unwrap();

  let authors: BTreeSet<_> = range.authors().map(|key| key.to_bytes()).collect();
  let expected = [
    scenario.publisher.public_key(),
    delegate.public_key(),
    kit,
    new_device,
  ]
  .into_iter()
  .map(PublicKey::to_bytes)
  .collect();
  let mut missed = Vec::new();
  if authors != expected {
    missed.push("include both ordinary grantors in S");
  }
  let grant_error = "repair grant does not cover the verified range";
  if !matches!(issue(&scenario.kit), Err(Error::Sync(reason)) if reason == grant_error) {
    missed.push("reject issuance by a grantor in S");
  }
  for (issuer, author, roles, expected, label) in [
    (
      &scenario.kit,
      &clean_author,
      clean_roles.clone(),
      grant_error,
      "reject K in S",
    ),
    (
      &scenario.other_kit,
      &scenario.replacement,
      scenario.roles(),
      grant_error,
      "reject N in S",
    ),
    (
      &scenario.other_kit,
      &clean_author,
      MemberRoles {
        kits: vec![kit],
        ..clean_roles
      },
      "repair recipients include a range author",
      "reject a wrap recipient in S",
    ),
  ] {
    let mut grant = clean_grant.clone();
    grant.grantor = issuer.public_key();
    grant.evidence = recovery_for(&scenario.evidence, author);
    let authority = Authority {
      publishers: roles.browsers.clone(),
      recoverers: roles.kits.clone(),
    };
    grant.repair.as_mut().unwrap().members =
      member_commitment(&authority, &sorted_members(&roles)).unwrap();
    resign_grant(issuer, &mut grant);
    let candidate = seal_repair_for(author, &grant, &roles).unwrap();
    if !matches!(
      previous.follow_repaired(&failed, &entries, proof(&candidate, &info(&candidate))),
      Err(Error::Sync(reason)) if reason == expected
    ) {
      missed.push(label);
    }
  }
  assert!(missed.is_empty(), "missed checks: {missed:?}");
}

#[test]
#[allow(
  clippy::too_many_lines,
  reason = "two consecutive repairs of the same signed log"
)]
fn published_reader_crosses_a_normal_checkpoint_then_two_repairs() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let record = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&record.header);
  let normal_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![scenario.kit.public_key(), scenario.other_kit.public_key()],
  };
  let normal = ordinary_checkpoint(&scenario, 2, &failed, 2, &normal_roles);
  let normal_info = info(&normal);
  let normal_proof = proof(&normal, &normal_info);
  let entries = [
    RepairEntry::Record(&record),
    RepairEntry::Checkpoint(normal_proof),
  ];
  let first_boundary = RepairBoundary {
    failed: failed.clone(),
    head: head_of(&normal.header),
    registration_version: 3,
  };
  let range = check_repair_range(&previous, &first_boundary, &entries, &[]).unwrap();
  let roles = MemberRoles {
    kits: vec![scenario.other_kit.public_key()],
    ..scenario.roles()
  };
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);

  assert!(
    previous
      .follow_repaired(&failed, &entries[..1], normal_proof)
      .is_err()
  );
  let first_repair = previous
    .open_repaired(&scenario.other_kit, &failed, &entries, cp)
    .unwrap();
  assert_eq!(first_repair.body.state.as_slice(), STATE);
  let anchor = first_repair.anchor;
  assert_eq!(anchor.head(), &head_of(&checkpoint.header));

  let mut altered = grant.clone();
  altered.repair.as_mut().unwrap().registration_version = 1;
  scenario.resign(&mut altered);
  let candidate = scenario.seal(&altered, &roles).unwrap();
  assert!(matches!(
    previous.follow_repaired(&failed, &entries, proof(&candidate, &info(&candidate))),
    Err(Error::Sync("repair range endpoints differ"))
  ));

  let second = Scenario {
    kit: scenario.other_kit,
    ..Scenario::new()
  };
  let x2 = seal_marked_record(
    &scenario.replacement,
    &checkpoint.keys,
    &RecordDraft {
      after: anchor.head(),
      created_at: 104,
      plaintext: br#"{"v":999}"#,
      unique_tags: Vec::new(),
    },
    &mut OsRng,
  )
  .unwrap();
  let entries2 = [RepairEntry::Record(&x2)];
  let boundary2 = RepairBoundary {
    registration_version: MEMBER_VERSION,
    ..boundary(&[&x2])
  };
  let range2 = check_repair_range(&anchor, &boundary2, &entries2, &[]).unwrap();
  let roles2 = second.roles();
  let grant2 = grant_log_repair(
    &second.kit,
    &range2,
    (
      second.evidence.user.source_pair,
      second.evidence.signer.source_pair,
    ),
    &second.evidence,
    &RepairGrantDraft {
      round: &second.round,
      member_version: MEMBER_VERSION + 1,
      roles: &roles2,
      expired: &[],
      eligible: &[],
      salt: &SALT,
      state: STATE,
    },
    &mut OsRng,
  )
  .unwrap();
  let checkpoint2 = second.seal(&grant2, &roles2).unwrap();
  let meta2 = info(&checkpoint2);
  let cp2 = proof(&checkpoint2, &meta2);
  let open = anchor
    .open_repaired(&second.replacement, &boundary2.failed, &entries2, cp2)
    .unwrap();
  assert_eq!(open.anchor.head(), &head_of(cp2.header));
  assert_eq!(open.body.state.as_slice(), STATE);
  assert!(
    previous
      .follow_repaired(&boundary2.failed, &entries2, cp2)
      .is_err()
  );
  assert!(
    open
      .anchor
      .follow_repaired(&boundary2.failed, &entries2, cp2)
      .is_err()
  );
}

#[test]
fn published_reader_checks_roles_and_authors_across_checkpoint_changes() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let x = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&x.header);
  let old_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![scenario.kit.public_key(), scenario.other_kit.public_key()],
  };
  let with_new_publisher = MemberRoles {
    browsers: vec![
      scenario.publisher.public_key(),
      scenario.replacement.public_key(),
    ],
    ..old_roles.clone()
  };
  let with_new_recoverer = MemberRoles {
    kits: vec![
      scenario.kit.public_key(),
      scenario.other_kit.public_key(),
      scenario.replacement.public_key(),
    ],
    ..old_roles.clone()
  };
  let without_kit = MemberRoles {
    kits: vec![scenario.other_kit.public_key()],
    ..old_roles.clone()
  };
  let normal = ordinary_checkpoint(&scenario, 2, &failed, 2, &old_roles);
  let meta = info(&normal);
  let entries = [
    RepairEntry::Record(&x),
    RepairEntry::Checkpoint(proof(&normal, &meta)),
  ];
  let boundary = RepairBoundary {
    failed: failed.clone(),
    head: head_of(&normal.header),
    registration_version: 3,
  };
  let range = check_repair_range(&previous, &boundary, &entries, &[]).unwrap();
  let grant = scenario.grant(&range, &scenario.roles(), &[]).unwrap();
  let valid = scenario.seal(&grant, &scenario.roles()).unwrap();
  let valid_meta = info(&valid);
  previous
    .follow_repaired(&failed, &entries, proof(&valid, &valid_meta))
    .unwrap();
  for authority in [
    Authority {
      publishers: with_new_publisher.browsers.clone(),
      recoverers: old_roles.kits.clone(),
    },
    Authority {
      publishers: old_roles.browsers.clone(),
      recoverers: without_kit.kits.clone(),
    },
    Authority {
      publishers: old_roles.browsers.clone(),
      recoverers: with_new_recoverer.kits.clone(),
    },
  ] {
    let prior_roles = TrustAnchor {
      authority,
      ..previous.clone()
    };
    assert!(matches!(
      prior_roles.follow_repaired(&failed, &entries, proof(&valid, &valid_meta)),
      Err(Error::Sync(
        "repair grant does not cover the verified range"
      ))
    ));
  }
  for (roles, message) in [
    (
      &with_new_publisher,
      "repair grant does not cover the verified range",
    ),
    (
      &without_kit,
      "checkpoint author is not trusted by this device",
    ),
    (
      &with_new_recoverer,
      "checkpoint author is not trusted by this device",
    ),
  ] {
    let mid = ordinary_checkpoint(&scenario, 2, &failed, 2, roles);
    let mid_meta = info(&mid);
    let entries = [entries[0], RepairEntry::Checkpoint(proof(&mid, &mid_meta))];
    let mut altered = grant.clone();
    altered.base = head_of(&mid.header);
    scenario.resign(&mut altered);
    let candidate = scenario.seal(&altered, &scenario.roles()).unwrap();
    assert!(matches!(
      previous.follow_repaired(&failed, &entries, proof(&candidate, &info(&candidate))),
      Err(Error::Sync(reason)) if reason == message
    ));
  }
}

#[test]
fn published_reader_requires_an_unexpired_kit_at_both_ends_outside_the_author_set() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let record = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&record.header);
  let range = scenario.range(&[&record], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let cp = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&cp);
  let entries = [RepairEntry::Record(&record)];

  let mut wrong_authority = previous.clone();
  wrong_authority
    .authority
    .recoverers
    .retain(|key| *key != scenario.kit.public_key());
  assert!(matches!(
    wrong_authority.follow_repaired(&failed, &entries, proof(&cp, &meta)),
    Err(Error::Sync(
      "checkpoint author is not trusted by this device"
    ))
  ));

  let mut expired = grant.clone();
  expired
    .repair
    .as_mut()
    .unwrap()
    .expired
    .push(scenario.kit.public_key());
  scenario.resign(&mut expired);
  let cp = scenario.seal(&expired, &roles).unwrap();
  assert!(matches!(
    previous.follow_repaired(&failed, &entries, proof(&cp, &info(&cp))),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));

  let authored = scenario.record(&scenario.kit, previous.head(), Some(earlier_id()));
  let authored_range = scenario.range(&[&authored], &[]).unwrap();
  let mut from_author = grant;
  from_author.base = authored_range.boundary().head.clone();
  let repair = from_author.repair.as_mut().unwrap();
  repair.failed = authored_range.boundary().failed.clone();
  repair.authors = set_commitment(&authored_range.public.authors).unwrap();
  scenario.resign(&mut from_author);
  let cp = scenario.seal(&from_author, &roles).unwrap();
  assert!(matches!(
    previous.follow_repaired(
      &head_of(&authored.header),
      &[RepairEntry::Record(&authored)],
      proof(&cp, &info(&cp))
    ),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));
}

#[test]
fn published_reader_rejects_a_grantee_who_wrote_inside_the_range() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let x = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&x.header);
  let kit = scenario.kit.public_key();
  let normal_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![kit],
  };
  let temporary_roles = MemberRoles {
    browsers: vec![
      scenario.publisher.public_key(),
      scenario.replacement.public_key(),
    ],
    ..normal_roles.clone()
  };
  let temporary = ordinary_checkpoint(&scenario, 2, &failed, 2, &temporary_roles);
  let written = seal_marked_record(
    &scenario.replacement,
    &temporary.keys,
    &RecordDraft {
      after: &head_of(&temporary.header),
      created_at: 103,
      plaintext: b"range record",
      unique_tags: Vec::new(),
    },
    &mut OsRng,
  )
  .unwrap();
  let written_head = head_of(&written.header);
  let latest = ordinary_checkpoint(&scenario, 3, &written_head, 3, &normal_roles);
  let temporary_info = info(&temporary);
  let latest_info = info(&latest);
  let entries = [
    RepairEntry::Record(&x),
    RepairEntry::Checkpoint(proof(&temporary, &temporary_info)),
    RepairEntry::Record(&written),
    RepairEntry::Checkpoint(proof(&latest, &latest_info)),
  ];
  let boundary = RepairBoundary {
    failed: failed.clone(),
    head: head_of(&latest.header),
    registration_version: 3,
  };
  let range = check_repair_range(&previous, &boundary, &entries, &[]).unwrap();
  let earlier = scenario.range(&[&x], &[]).unwrap();
  let roles = scenario.roles();
  let mut grant = scenario.grant(&earlier, &roles, &[]).unwrap();
  grant.epoch = latest.header.epoch + 1;
  grant.base = boundary.head;
  grant.repair.as_mut().unwrap().authors = set_commitment(&range.public.authors).unwrap();
  scenario.resign(&mut grant);
  let cp = scenario.seal(&grant, &roles).unwrap();
  assert!(matches!(
    previous.follow_repaired(&failed, &entries, proof(&cp, &info(&cp))),
    Err(Error::Sync(
      "repair grant does not cover the verified range"
    ))
  ));

  let regressed = ordinary_checkpoint(&scenario, 3, &written_head, 1, &normal_roles);
  grant.base = head_of(&regressed.header);
  scenario.resign(&mut grant);
  let cp = scenario.seal(&grant, &roles).unwrap();
  let regressed_info = info(&regressed);
  let mut entries = entries;
  entries[3] = RepairEntry::Checkpoint(proof(&regressed, &regressed_info));
  assert!(matches!(
    previous.follow_repaired(&failed, &entries, proof(&cp, &info(&cp))),
    Err(Error::Sync("repair member version went backwards"))
  ));
}

/// An anchor with the given head, epoch and lists, as a reader could hold
/// after storing one (only to drive [`TrustAnchor::repair_at_head`]'s checks).
fn anchor_with(
  head: &SyncHead,
  epoch: u64,
  publishers: &[PublicKey],
  recoverers: &[PublicKey],
) -> TrustAnchor {
  anchor_for(&ACCOUNT, head, epoch, publishers, recoverers)
}

/// [`anchor_with`] for another account.
fn anchor_for(
  account: &[u8; 32],
  head: &SyncHead,
  epoch: u64,
  publishers: &[PublicKey],
  recoverers: &[PublicKey],
) -> TrustAnchor {
  let mut w = Writer::new(Kind::TrustAnchor, 4096);
  w.bytes(account);
  w.u64(epoch);
  w.u64(head.seq);
  w.bytes(&head.hash.to_bytes());
  write_keys(&mut w, publishers).unwrap();
  write_keys(&mut w, recoverers).unwrap();
  <TrustAnchor as crate::wire::Wire>::from_bytes(&w.finish()).unwrap()
}

#[test]
#[allow(
  clippy::too_many_lines,
  reason = "each check of the read-only repair flag on one signed history"
)]
fn repair_at_head_reads_only_the_verified_checkpoint_at_this_anchor() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let first = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&first.header);
  let last = scenario.record(&scenario.publisher, &failed, Some(earlier_id()));
  let end = head_of(&last.header);
  let range = scenario.range(&[&first, &last], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);
  let entries = [RepairEntry::Record(&first), RepairEntry::Record(&last)];
  // The anchor a reader holds at H+1 (a 4.7 offer sealed there).
  let repaired = previous.follow_repaired(&failed, &entries, cp).unwrap();
  let repaired_head = head_of(&checkpoint.header);
  assert_eq!(repaired.head(), &repaired_head);
  assert_eq!(
    repaired.repair_at_head(cp).unwrap(),
    Some(repaired_head.clone())
  );
  // Acceptance is unchanged: the ordinary reader still refuses the repair checkpoint.
  let at_end = previous
    .extend(&[first.header.clone(), last.header.clone()], None)
    .unwrap();
  assert!(
    at_end
      .follow(cp.header, cp.info, cp.parts, cp.wraps)
      .is_err()
  );

  // Not the checkpoint at this anchor's head: another position, or another
  // repair checkpoint of the same epoch, lists and position.
  for other in [&previous, &at_end] {
    assert!(matches!(
      other.repair_at_head(cp),
      Err(Error::Sync("checkpoint is not at this anchor's head"))
    ));
  }
  let resealed = scenario.seal(&grant, &roles).unwrap();
  let resealed_info = info(&resealed);
  assert_ne!(head_of(&resealed.header), repaired_head);
  assert!(matches!(
    repaired.repair_at_head(proof(&resealed, &resealed_info)),
    Err(Error::Sync("checkpoint is not at this anchor's head"))
  ));
  // A changed header no longer hashes to the head.
  let mut moved = checkpoint.header.clone();
  moved.created_at += 1;
  assert!(matches!(
    repaired.repair_at_head(RepairCheckpoint {
      header: &moved,
      ..cp
    }),
    Err(Error::Sync("checkpoint is not at this anchor's head"))
  ));
  // Parts that do not match the signed root.
  let mut bad_parts = checkpoint.parts.clone();
  let mut data = from_b64(&bad_parts[0].data, MAX_EPOCH_PART_BYTES).unwrap();
  *data.last_mut().unwrap() ^= 1;
  bad_parts[0].data = to_b64(&data).unwrap();
  assert!(matches!(
    repaired.repair_at_head(RepairCheckpoint {
      parts: &bad_parts,
      ..cp
    }),
    Err(Error::Sync("parts do not match"))
  ));
  // Wraps other than the author's sealed set.
  assert!(
    repaired
      .repair_at_head(RepairCheckpoint {
        wraps: &checkpoint.wraps[1..],
        ..cp
      })
      .is_err()
  );
  let publishers = repaired.publishers().to_vec();
  let recoverers = repaired.recoverers().to_vec();
  // A broken header signature, even at an anchor whose head is its hash.
  let mut unsigned = checkpoint.header.clone();
  let mut sig = unsigned.sig.to_bytes();
  sig[5] ^= 1;
  unsigned.sig = Hex64::from_bytes(&sig);
  let at_unsigned = anchor_with(&head_of(&unsigned), meta.epoch, &publishers, &recoverers);
  assert!(
    at_unsigned
      .repair_at_head(RepairCheckpoint {
        header: &unsigned,
        ..cp
      })
      .is_err()
  );
  // A grant whose kit signature no longer covers it, re-signed by the author.
  let mut forged_grant = grant.clone();
  forged_grant.repair.as_mut().unwrap().state[0] ^= 1;
  let forged = replace_checkpoint_grant(
    scenario.seal(&grant, &roles).unwrap(),
    &forged_grant,
    &scenario.replacement,
  );
  let forged_info = info(&forged);
  let at_forged = anchor_with(
    &head_of(&forged.header),
    meta.epoch,
    &publishers,
    &recoverers,
  );
  assert!(
    at_forged
      .repair_at_head(proof(&forged, &forged_info))
      .is_err()
  );
  // The same head held with another epoch or other lists.
  let wrong_epoch = anchor_with(&repaired_head, meta.epoch + 1, &publishers, &recoverers);
  assert!(matches!(
    wrong_epoch.repair_at_head(cp),
    Err(Error::Sync("checkpoint is not at this anchor's head"))
  ));
  assert!(!publishers.contains(&scenario.publisher.public_key()));
  let wrong_lists = anchor_with(
    &repaired_head,
    meta.epoch,
    &[scenario.publisher.public_key()],
    &recoverers,
  );
  assert!(matches!(
    wrong_lists.repair_at_head(cp),
    Err(Error::Sync("checkpoint lists differ from this anchor"))
  ));
  // The same anchor bytes as the followed one still read the repair.
  let rebuilt = anchor_with(&repaired_head, meta.epoch, &publishers, &recoverers);
  assert_eq!(rebuilt, repaired);
  assert_eq!(rebuilt.repair_at_head(cp).unwrap(), Some(repaired_head));

  // An ordinary checkpoint at its own anchor is not a repair.
  let normal_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![scenario.kit.public_key(), scenario.other_kit.public_key()],
  };
  let plain = ordinary_checkpoint(&scenario, 2, &end, 2, &normal_roles);
  let plain_info = info(&plain);
  let plain_cp = proof(&plain, &plain_info);
  let at_plain = at_end
    .follow(
      plain_cp.header,
      plain_cp.info,
      plain_cp.parts,
      plain_cp.wraps,
    )
    .unwrap();
  assert_eq!(at_plain.repair_at_head(plain_cp).unwrap(), None);
  // Nor is a 4.7 recovery checkpoint, whose grant has no repair extension.
  let recovered = delegated_checkpoint(
    &at_end,
    &scenario.kit,
    &DeviceKey::generate(&mut OsRng),
    &scenario.evidence,
    2,
    &[scenario.other_kit.public_key()],
  );
  let recovered_info = info(&recovered);
  let recovered_cp = proof(&recovered, &recovered_info);
  let at_recovered = at_end
    .follow(
      recovered_cp.header,
      recovered_cp.info,
      recovered_cp.parts,
      recovered_cp.wraps,
    )
    .unwrap();
  assert_eq!(at_recovered.repair_at_head(recovered_cp).unwrap(), None);
  // Neither reads as a repair at the repair checkpoint's anchor.
  assert!(repaired.repair_at_head(plain_cp).is_err());
  assert!(at_plain.repair_at_head(cp).is_err());
}

/// Rewrites a grant-less checkpoint's public lists and signed wraps root
/// (keeping its encrypted body) and re-signs the header with `author`.
fn replace_checkpoint_lists(
  mut checkpoint: SealedCheckpoint,
  publishers: &[PublicKey],
  recoverers: &[PublicKey],
  root: &[u8; 32],
  author: &DeviceKey,
) -> SealedCheckpoint {
  assert_eq!(checkpoint.parts.len(), 1);
  let data = from_b64(&checkpoint.parts[0].data, MAX_EPOCH_PART_BYTES).unwrap();
  let mut reader = Reader::open(&data, Kind::CheckpointData, max_checkpoint_ciphertext()).unwrap();
  let (_, _, _, grant) = read_public(&mut reader, &ACCOUNT, &info(&checkpoint)).unwrap();
  assert!(grant.is_none());
  let sealed = reader.take(reader.remaining()).unwrap();
  let mut writer = Writer::new(Kind::CheckpointData, data.len());
  write_keys(&mut writer, publishers).unwrap();
  write_keys(&mut writer, recoverers).unwrap();
  writer.bytes(root);
  writer.u8(0);
  writer.bytes(sealed);
  checkpoint.parts[0].data = to_b64(&writer.finish()).unwrap();
  checkpoint.parts_root = parts_root(&[part_digest(&checkpoint.parts[0])]);
  checkpoint.header.ciphertext_hash = Hex32::from_bytes(&checkpoint.parts_root);
  sign_header(author, &mut checkpoint.header, &mut OsRng).unwrap();
  checkpoint
}

/// L150 (t407 G2–G5): without a previous anchor, `repair_at_head` still
/// runs the checks the head hash already binds — the account, the signed
/// wraps root, the author among the members and the repair grant against
/// the checkpoint — each on a checkpoint that hashes to the anchor's head.
/// Each case would otherwise read as a checkpoint (a repair for G3 and G4).
#[test]
#[allow(
  clippy::too_many_lines,
  reason = "each bound check of the read-only repair flag on one signed history"
)]
fn repair_at_head_without_a_previous_anchor_keeps_the_hash_bound_checks() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let first = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&first.header);
  let last = scenario.record(&scenario.publisher, &failed, Some(earlier_id()));
  let end = head_of(&last.header);
  let range = scenario.range(&[&first, &last], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);
  let entries = [RepairEntry::Record(&first), RepairEntry::Record(&last)];
  let repaired = previous.follow_repaired(&failed, &entries, cp).unwrap();
  let head = head_of(&checkpoint.header);
  let publishers = repaired.publishers().to_vec();
  let recoverers = repaired.recoverers().to_vec();
  assert_eq!(repaired.repair_at_head(cp).unwrap(), Some(head.clone()));

  // G2: the same head held for another account.
  let other_account = [43; 32];
  let elsewhere = anchor_for(&other_account, &head, meta.epoch, &publishers, &recoverers);
  assert!(matches!(
    elsewhere.repair_at_head(cp),
    Err(Error::Sync("checkpoint is for another account"))
  ));

  // Also for a grant-less checkpoint, whose other checks never read the account.
  let normal_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![scenario.kit.public_key(), scenario.other_kit.public_key()],
  };
  let ordinary = ordinary_checkpoint(&scenario, 2, &end, 2, &normal_roles);
  let ordinary_info = info(&ordinary);
  let mut kits = normal_roles.kits.clone();
  kits.sort_unstable_by_key(|key| key.to_bytes());
  let ordinary_elsewhere = anchor_for(
    &other_account,
    &head_of(&ordinary.header),
    2,
    &normal_roles.browsers,
    &kits,
  );
  assert!(matches!(
    ordinary_elsewhere.repair_at_head(proof(&ordinary, &ordinary_info)),
    Err(Error::Sync("checkpoint is for another account"))
  ));

  // G3: a repair grant the kit signed, but for another member version than
  // the checkpoint's, at an anchor whose head is that checkpoint's hash.
  let mut mismatched = grant.clone();
  mismatched.repair.as_mut().unwrap().member_version += 1;
  scenario.resign(&mut mismatched);
  let forged = replace_checkpoint_grant(
    scenario.seal(&grant, &roles).unwrap(),
    &mismatched,
    &scenario.replacement,
  );
  let forged_info = info(&forged);
  assert_eq!(forged_info.member_version, meta.member_version);
  let at_forged = anchor_with(
    &head_of(&forged.header),
    meta.epoch,
    &publishers,
    &recoverers,
  );
  assert!(matches!(
    at_forged.repair_at_head(proof(&forged, &forged_info)),
    Err(Error::Sync("repair grant does not match the checkpoint"))
  ));

  // G4: wraps the same author sealed for the same members and epoch, but not
  // the set it signed, with the server's root claimed for them.
  let resealed = scenario.seal(&grant, &roles).unwrap();
  let mut swapped = meta.clone();
  swapped.wraps_root = info(&resealed).wraps_root;
  assert_ne!(swapped.wraps_root, meta.wraps_root);
  assert!(matches!(
    repaired.repair_at_head(RepairCheckpoint {
      info: &swapped,
      wraps: &resealed.wraps,
      ..cp
    }),
    Err(Error::Sync("wraps differ from the author's"))
  ));

  // G5: a grant-less checkpoint whose signed lists and wraps leave out its
  // own author (as if the server served it at an anchor held there).
  let plain = ordinary_checkpoint(&scenario, 2, &end, 2, &normal_roles);
  let author = scenario.publisher.public_key();
  let others: Vec<SyncKeyWrap> = plain
    .wraps
    .iter()
    .filter(|wrap| public_key(&wrap.recipient_key).unwrap() != author)
    .cloned()
    .collect();
  assert_eq!(others.len() + 1, plain.wraps.len());
  let root = wraps_root(&others);
  let lists = (
    [scenario.kit.public_key()],
    [scenario.other_kit.public_key()],
  );
  let outside = replace_checkpoint_lists(plain, &lists.0, &lists.1, &root, &scenario.publisher);
  let mut outside_info = info(&outside);
  outside_info.wrap_count = u32::try_from(others.len()).unwrap();
  outside_info.wraps_root = Hex32::from_bytes(&root);
  let at_outside = anchor_with(&head_of(&outside.header), 2, &lists.0, &lists.1);
  assert!(matches!(
    at_outside.repair_at_head(RepairCheckpoint {
      header: &outside.header,
      info: &outside_info,
      parts: &outside.parts,
      wraps: &others,
    }),
    Err(Error::Sync("the author is not a member"))
  ));
}

#[test]
fn repair_boundary_reads_only_a_verified_repair_checkpoint_at_this_anchor() {
  let scenario = Scenario::new();
  let previous = scenario.initial.anchor();
  let first = scenario.first_record(Some(earlier_id()));
  let failed = head_of(&first.header);
  let last = scenario.record(&scenario.publisher, &failed, Some(earlier_id()));
  let end = head_of(&last.header);
  let range = scenario.range(&[&first, &last], &[]).unwrap();
  let roles = scenario.roles();
  let grant = scenario.grant(&range, &roles, &[]).unwrap();
  let checkpoint = scenario.seal(&grant, &roles).unwrap();
  let meta = info(&checkpoint);
  let cp = proof(&checkpoint, &meta);
  let at_end = previous
    .extend(&[first.header.clone(), last.header.clone()], None)
    .unwrap();
  assert_eq!(
    at_end.repair_boundary(cp).unwrap(),
    PublishedRepairBoundary {
      previous: previous.head().clone(),
      failed: failed.clone(),
      head: end.clone(),
    }
  );
  // Acceptance is unchanged: the ordinary reader still refuses the repair checkpoint.
  assert!(matches!(
    at_end.follow(cp.header, cp.info, cp.parts, cp.wraps),
    Err(Error::Sync(
      "repair checkpoint needs independently verified repair evidence"
    ))
  ));

  // Only from the anchor the checkpoint follows.
  for other in [
    &previous,
    &previous
      .extend(std::slice::from_ref(&first.header), None)
      .unwrap(),
  ] {
    assert!(other.repair_boundary(cp).is_err());
  }
  // Unverified pieces return no boundary.
  let mut bad_parts = checkpoint.parts.clone();
  let mut data = from_b64(&bad_parts[0].data, MAX_EPOCH_PART_BYTES).unwrap();
  *data.last_mut().unwrap() ^= 1;
  bad_parts[0].data = to_b64(&data).unwrap();
  assert!(matches!(
    at_end.repair_boundary(RepairCheckpoint {
      parts: &bad_parts,
      ..cp
    }),
    Err(Error::Sync("parts do not match"))
  ));
  let mut unsigned = grant.clone();
  unsigned.repair.as_mut().unwrap().state[0] ^= 1;
  let forged = replace_checkpoint_grant(checkpoint, &unsigned, &scenario.replacement);
  let forged_info = info(&forged);
  assert!(
    at_end
      .repair_boundary(proof(&forged, &forged_info))
      .is_err()
  );
  // An ordinary checkpoint has no repair boundary.
  let normal_roles = MemberRoles {
    browsers: vec![scenario.publisher.public_key()],
    kits: vec![scenario.kit.public_key(), scenario.other_kit.public_key()],
  };
  let plain = ordinary_checkpoint(&scenario, 2, &end, 2, &normal_roles);
  let plain_info = info(&plain);
  assert!(matches!(
    at_end.repair_boundary(proof(&plain, &plain_info)),
    Err(Error::Sync("missing repair grant"))
  ));
  // Nor has a 4.7 recovery checkpoint, whose grant has no repair extension.
  let recovered = delegated_checkpoint(
    &at_end,
    &scenario.kit,
    &DeviceKey::generate(&mut OsRng),
    &scenario.evidence,
    2,
    &[scenario.other_kit.public_key()],
  );
  let recovered_info = info(&recovered);
  let recovered_cp = proof(&recovered, &recovered_info);
  at_end
    .follow(
      recovered_cp.header,
      recovered_cp.info,
      recovered_cp.parts,
      recovered_cp.wraps,
    )
    .unwrap();
  assert!(matches!(
    at_end.repair_boundary(recovered_cp),
    Err(Error::Sync("missing repair grant"))
  ));
}
