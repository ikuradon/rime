//! U1-h: the permission log's cryptography, and Issue #7's U1-h items: a
//! checkpoint read with only the read API, checked against the author's
//! own member list, and a late confirmation that does not override a
//! logout across a checkpoint.

use std::collections::HashMap;
use std::fmt::Write as _;

use rand_core::OsRng;
use rime_api::{
  CheckpointInfo, EpochPart, Hex32, MAX_EPOCH_PART_BYTES, MAX_WRAP_SEALED_BYTES, SyncHead,
  SyncKeyWrap, SyncRecord,
};

use super::rand32;
use crate::Error;
use crate::Zeroizing;
use crate::device_key::{self, DeviceKey};
use crate::reshare::EnrollmentContext;
use crate::share::PublicKey;
use crate::share::{KeyPurpose, PairId, PairShare};
use crate::sync::{
  self, CheckpointDraft, CheckpointTrust, EpochKeys, OpenedCheckpoint, Provisional, RecordDraft,
  SealedCheckpoint, TrustAnchor,
};
use crate::sync::{MemberRoles, PublishRegistry, RecoveryEvidence, RecoveryFacts, RecoveryGrant};
use crate::wire::Wire;

fn genesis() -> SyncHead {
  SyncHead {
    seq: 0,
    hash: Hex32::from_bytes(&[0; 32]),
  }
}

fn append(
  author: &DeviceKey,
  keys: &EpochKeys,
  after: &SyncHead,
  tags: Vec<[u8; 32]>,
  plaintext: &[u8],
) -> SyncRecord {
  sync::seal_record(
    author,
    keys,
    &RecordDraft {
      after,
      created_at: 1_790_000_000,
      unique_tags: tags,
      plaintext,
    },
    &mut OsRng,
  )
  .unwrap()
}

#[test]
fn wraps_open_only_for_their_member_account_and_epoch() {
  let account = rand32();
  let author = DeviceKey::generate(&mut OsRng);
  let member = DeviceKey::generate(&mut OsRng);
  let keys = EpochKeys::generate(account, 3, &mut OsRng);
  let wrap = sync::wrap_keys(&author, member.public_key(), &keys, &mut OsRng).unwrap();
  assert!(wrap.sealed.as_str().len().div_ceil(4) * 3 <= MAX_WRAP_SEALED_BYTES);
  let opened = sync::open_wrap(&member, &account, &wrap).unwrap();
  assert_eq!(opened.epoch(), 3);
  assert_eq!(
    opened.request_tag(author.public_key(), "1"),
    keys.request_tag(author.public_key(), "1")
  );
  // The author's own copy.
  let own = sync::wrap_keys(&author, author.public_key(), &keys, &mut OsRng).unwrap();
  sync::open_wrap(&author, &account, &own).unwrap();

  // Another device, account, epoch label, sender label.
  let other = DeviceKey::generate(&mut OsRng);
  assert!(sync::open_wrap(&other, &account, &wrap).is_err());
  assert!(sync::open_wrap(&member, &rand32(), &wrap).is_err());
  let mut relabelled = wrap.clone();
  relabelled.epoch = 4;
  assert!(sync::open_wrap(&member, &account, &relabelled).is_err());
  let mut resent = wrap.clone();
  resent.sender_key = device_key::key_hex(other.public_key());
  assert!(sync::open_wrap(&member, &account, &resent).is_err());
  let mut retargeted = wrap;
  retargeted.recipient_key = device_key::key_hex(other.public_key());
  assert!(sync::open_wrap(&other, &account, &retargeted).is_err());
}

#[test]
fn tags_are_keyed_per_epoch_and_label() {
  let account = rand32();
  let e1 = EpochKeys::generate(account, 1, &mut OsRng);
  let e2 = EpochKeys::generate(account, 2, &mut OsRng);
  let client = DeviceKey::generate(&mut OsRng).public_key();
  assert_eq!(e1.request_tag(client, "r1"), e1.request_tag(client, "r1"));
  assert_ne!(e1.request_tag(client, "r1"), e2.request_tag(client, "r1"));
  assert_ne!(e1.request_tag(client, "r1"), e1.request_tag(client, "r2"));
  assert_ne!(e1.secret_tag(b"r1"), e1.unique_tag("req", &[b"r1"]));
  // Length prefixes: moving a byte between parts changes the tag.
  assert_ne!(
    e1.unique_tag("x", &[b"ab", b"c"]),
    e1.unique_tag("x", &[b"a", b"bc"])
  );
  assert_ne!(e1.retry_tag(&[1; 32]), e1.retry_tag(&[2; 32]));
}

#[test]
fn records_open_in_their_place_only() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let outsider = DeviceKey::generate(&mut OsRng);
  let members = [d1.public_key(), d2.public_key()];
  let keys = EpochKeys::generate(account, 1, &mut OsRng);
  let tag = keys.request_tag(d1.public_key(), "req-1");

  let r1 = append(&d1, &keys, &genesis(), vec![tag], b"first");
  let o1 = sync::open_record(&keys, &genesis(), &members, &r1).unwrap();
  assert_eq!(o1.plaintext.as_slice(), b"first");
  assert_eq!(o1.unique_tags, vec![tag]);
  assert_eq!(o1.head, sync::head_of(&r1.header));
  sync::verify_header(&r1.header).unwrap();
  assert_eq!(
    sync::ciphertext_hash(&r1.ciphertext).unwrap(),
    r1.header.ciphertext_hash.to_bytes()
  );
  let r2 = append(&d2, &keys, &o1.head, vec![], b"second");
  let o2 = sync::open_record(&keys, &o1.head, &members, &r2).unwrap();
  assert_eq!(o2.seq, 2);

  // Out of order, or after the wrong head.
  assert!(sync::open_record(&keys, &genesis(), &members, &r2).is_err());
  assert!(sync::open_record(&keys, &o2.head, &members, &r1).is_err());
  // A changed header field (signature), ciphertext (hash), another
  // ciphertext with the same header.
  let mut later = r1.clone();
  later.header.created_at += 1;
  assert!(matches!(
    sync::open_record(&keys, &genesis(), &members, &later),
    Err(Error::InvalidSignature)
  ));
  let mut swapped = r1.clone();
  swapped.ciphertext = r2.ciphertext.clone();
  assert!(sync::open_record(&keys, &genesis(), &members, &swapped).is_err());
  let mut dropped_tag = r1.clone();
  dropped_tag.header.unique_tags.clear();
  assert!(sync::verify_header(&dropped_tag.header).is_err());
  // The author re-signs r1's ciphertext at another position: the
  // ciphertext does not open there.
  let mut moved = r2.clone();
  moved.ciphertext = r1.ciphertext.clone();
  moved.header.ciphertext_hash = r1.header.ciphertext_hash.clone();
  moved.header.author_key = r1.header.author_key.clone();
  resign(&d1, &mut moved);
  assert!(matches!(
    sync::open_record(&keys, &o1.head, &members, &moved),
    Err(Error::Sync("record does not open"))
  ));
  // A non-member author (a revoked device), another epoch's keys, another
  // account's keys.
  let foreign = append(&outsider, &keys, &genesis(), vec![], b"x");
  assert!(matches!(
    sync::open_record(&keys, &genesis(), &members, &foreign),
    Err(Error::Sync("author is not a member of the epoch"))
  ));
  let e2 = EpochKeys::generate(account, 2, &mut OsRng);
  assert!(sync::open_record(&e2, &genesis(), &members, &r1).is_err());
  let other_account = EpochKeys::generate(rand32(), 1, &mut OsRng);
  assert!(sync::open_record(&other_account, &genesis(), &members, &r1).is_err());
  // Limits.
  let empty = sync::seal_record(
    &d1,
    &keys,
    &RecordDraft {
      after: &genesis(),
      created_at: 0,
      unique_tags: vec![],
      plaintext: b"",
    },
    &mut OsRng,
  );
  assert!(empty.is_err());
  let too_long = vec![1; sync::MAX_RECORD_PLAINTEXT + 1];
  let long = sync::seal_record(
    &d1,
    &keys,
    &RecordDraft {
      after: &genesis(),
      created_at: 0,
      unique_tags: vec![],
      plaintext: &too_long,
    },
    &mut OsRng,
  );
  assert!(long.is_err());
}

/// Re-signs a header as `author` (a misbehaving member).
fn resign(author: &DeviceKey, record: &mut SyncRecord) {
  let digest = sync::header_digest(&record.header);
  let sig = author
    .sign_digest(
      &device_key::DeviceKeyMessage::sync_header(digest),
      &mut OsRng,
    )
    .unwrap();
  record.header.sig = rime_api::Hex64::from_bytes(&sig);
}

fn info_of(sealed: &SealedCheckpoint) -> CheckpointInfo {
  let publish = sealed.publish(rand32());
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

struct Rotation {
  account: [u8; 32],
  author: DeviceKey,
  members: Vec<DeviceKey>,
  sealed: SealedCheckpoint,
}

fn rotate(
  members: usize,
  state: &[u8],
  tags: &[[u8; 32]],
  provisional: &[Provisional],
) -> Rotation {
  let account = rand32();
  let author = DeviceKey::generate(&mut OsRng);
  let members: Vec<DeviceKey> = (0..members)
    .map(|_| DeviceKey::generate(&mut OsRng))
    .collect();
  let mut keys: Vec<PublicKey> = members.iter().map(DeviceKey::public_key).collect();
  keys.push(author.public_key());
  let base = SyncHead {
    seq: 41,
    hash: Hex32::from_bytes(&rand32()),
  };
  let sealed = sync::seal_checkpoint(
    &author,
    EpochKeys::generate(account, 7, &mut OsRng),
    &CheckpointDraft {
      member_version: 12,
      members: &keys,
      publishers: &keys,
      recoverers: &[],
      grant: None,
      base: &base,
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 1_790_000_000,
      provisional,
      state,
      carried_tags: tags,
    },
    &mut OsRng,
  )
  .unwrap();
  Rotation {
    account,
    author,
    members,
    sealed,
  }
}

fn open(
  r: &Rotation,
  reader: &DeviceKey,
  parts: &[EpochPart],
  wraps: &[SyncKeyWrap],
  info: &CheckpointInfo,
) -> crate::Result<OpenedCheckpoint> {
  let authors = [r.author.public_key()];
  sync::open_checkpoint(
    reader,
    &r.account,
    &r.sealed.header,
    info,
    parts,
    wraps,
    &trusting(&authors),
  )
}

fn trusting(authors: &[PublicKey]) -> CheckpointTrust<'_> {
  CheckpointTrust {
    authors,
    recoverers: &[],
    known_head: None,
  }
}

#[test]
fn every_member_opens_the_checkpoint_from_the_read_api() {
  let tags: Vec<[u8; 32]> = (0..300).map(|_| rand32()).collect();
  let state = vec![0x5a; 3 * MAX_EPOCH_PART_BYTES + 17];
  let provisional = [Provisional {
    origin_seq: 40,
    job_id: [9; 32],
    content: Zeroizing::new(b"connect provisional".to_vec()),
  }];
  let r = rotate(2, &state, &tags, &provisional);
  let s = &r.sealed;
  assert!(s.parts.len() >= 4, "over one request: {}", s.parts.len());
  assert_eq!(s.header.seq, 42);
  assert_eq!(s.header.unique_tags.len(), 0);
  assert_eq!(s.header.ciphertext_hash.to_bytes(), s.parts_root);
  // The server's own check of the signed header.
  sync::verify_header(&s.header).unwrap();
  let info = info_of(s);
  for reader in r.members.iter().chain([&r.author]) {
    let opened = open(&r, reader, &s.parts, &s.wraps, &info).unwrap();
    assert_eq!(opened.body.state.as_slice(), state.as_slice());
    assert_eq!(opened.body.provisional, provisional);
    assert_eq!(opened.carried_tags, tags);
    assert_eq!(opened.body.member_version, 12);
    assert_eq!(opened.keys.epoch(), 7);
    assert_eq!(opened.author, r.author.public_key());
    assert_eq!(opened.head, sync::head_of(&s.header));
    // The epoch's keys work for the records after it.
    let next = append(&r.author, &s.keys, &opened.head, vec![], b"after");
    let members: Vec<PublicKey> = opened.body.members.clone();
    sync::open_record(&opened.keys, &opened.head, &members, &next).unwrap();
  }
  // A device that is not a member (revoked before the rotation) has no wrap.
  let revoked = DeviceKey::generate(&mut OsRng);
  assert!(matches!(
    open(&r, &revoked, &s.parts, &s.wraps, &info),
    Err(Error::Sync("no wrap for this device"))
  ));
}

/// Issue #7 (U1-h): the wraps and the server's root can agree with each
/// other and still not be what the author sealed; the reader goes by the
/// author's own list inside the ciphertext.
#[test]
fn the_author_s_member_list_decides() {
  let r = rotate(2, b"state", &[], &[]);
  let s = &r.sealed;
  let info = info_of(s);
  let reader = &r.members[0];

  // A member's wrap dropped, the count and root recomputed to match.
  let fewer: Vec<SyncKeyWrap> = s
    .wraps
    .iter()
    .filter(|w| w.recipient_key.to_bytes() != r.members[1].public_key().to_bytes())
    .cloned()
    .collect();
  let mut info_fewer = info.clone();
  info_fewer.wrap_count = 2;
  info_fewer.wraps_root = Hex32::from_bytes(&rime_api::wraps_root(&fewer));
  assert!(matches!(
    open(&r, reader, &s.parts, &fewer, &info_fewer),
    Err(Error::Sync(
      "the author's members differ from the fetched wraps"
        | "a publisher or recoverer is not a member"
        | "wraps differ from the author's"
    ))
  ));
  // An extra wrap for a stranger, sealed by someone else and relabelled as
  // the author's: refused (it is not the author's, and the list differs).
  let stranger = DeviceKey::generate(&mut OsRng);
  let mut extra = s.wraps.clone();
  let mut forged = sync::wrap_keys(&stranger, stranger.public_key(), &s.keys, &mut OsRng).unwrap();
  forged.sender_key = device_key::key_hex(r.author.public_key());
  extra.push(forged);
  let mut info_extra = info.clone();
  info_extra.wrap_count = 4;
  info_extra.wraps_root = Hex32::from_bytes(&rime_api::wraps_root(&extra));
  assert!(open(&r, reader, &s.parts, &extra, &info_extra).is_err());
  // A wrap that names another sender.
  let mut other_sender = s.wraps.clone();
  other_sender[0].sender_key = device_key::key_hex(stranger.public_key());
  assert!(open(&r, reader, &s.parts, &other_sender, &info).is_err());
  // The server's root disagrees with the wraps.
  let mut wrong_root = info.clone();
  wrong_root.wraps_root = Hex32::from_bytes(&rand32());
  assert!(open(&r, reader, &s.parts, &s.wraps, &wrong_root).is_err());
  // Another member version.
  let mut version = info.clone();
  version.member_version = 13;
  assert!(open(&r, reader, &s.parts, &s.wraps, &version).is_err());
  // Counts out of range are refused before anything is fetched.
  let mut zero = info.clone();
  zero.part_count = 0;
  assert!(sync::check_checkpoint_info(&zero).is_err());
  let mut huge = info.clone();
  huge.wrap_count = rime_api::MAX_EPOCH_WRAPS + 1;
  assert!(sync::check_checkpoint_info(&huge).is_err());
  sync::check_checkpoint_info(&info).unwrap();
  // The genuine set opens.
  open(&r, reader, &s.parts, &s.wraps, &info).unwrap();
}

#[test]
fn changed_or_missing_parts_are_refused() {
  let tags: Vec<[u8; 32]> = (0..200).map(|_| rand32()).collect();
  let r = rotate(1, &vec![1; 2 * MAX_EPOCH_PART_BYTES], &tags, &[]);
  let s = &r.sealed;
  let info = info_of(s);
  let reader = &r.members[0];
  let mut missing = s.parts.clone();
  missing.pop();
  assert!(open(&r, reader, &missing, &s.wraps, &info).is_err());
  let mut reordered = s.parts.clone();
  reordered.swap(0, 1);
  assert!(open(&r, reader, &reordered, &s.wraps, &info).is_err());
  let mut retagged = s.parts.clone();
  retagged[0].unique_tags[0] = Hex32::from_bytes(&rand32());
  assert!(open(&r, reader, &retagged, &s.wraps, &info).is_err());
  // Another author's header over the same parts (re-signed by a member).
  let mut header = s.header.clone();
  header.author_key = device_key::key_hex(reader.public_key());
  let mut record = SyncRecord {
    header,
    ciphertext: s.parts[0].data.clone(),
  };
  resign(reader, &mut record);
  assert!(
    sync::open_checkpoint(
      reader,
      &r.account,
      &record.header,
      &info,
      &s.parts,
      &s.wraps,
      &trusting(&[r.author.public_key(), reader.public_key()]),
    )
    .is_err()
  );
  // Another account.
  let authors = [r.author.public_key()];
  assert!(
    sync::open_checkpoint(
      reader,
      &rand32(),
      &s.header,
      &info,
      &s.parts,
      &s.wraps,
      &trusting(&authors)
    )
    .is_err()
  );
}

#[test]
fn checkpoint_ciphertext_length_hides_the_nip44_prefix_change_within_a_bucket() {
  // rotate(1) creates two members and no provisionals here.
  let edge = crate::nip44::EXTENDED_PREFIX_THRESHOLD - OVERHEAD_TWO_MEMBERS;
  let sizes = |size| {
    let state = vec![42; size];
    let r = rotate(1, &state, &[], &[]);
    let opened = open(
      &r,
      &r.members[0],
      &r.sealed.parts,
      &r.sealed.wraps,
      &info_of(&r.sealed),
    )
    .unwrap();
    assert_eq!(opened.body.state.as_slice(), state);
    r.sealed
      .parts
      .iter()
      .map(|part| part.data.as_str().len())
      .collect::<Vec<_>>()
  };
  assert_eq!(sizes(edge - 1), sizes(edge));
  assert_ne!(sizes(edge), sizes(edge + 1));
}

/// More tags than the ciphertext has bytes: the body is padded so every
/// part carries data.
#[test]
fn a_checkpoint_of_mostly_tags_still_splits() {
  let tags: Vec<[u8; 32]> = (0..128 * 300).map(|_| rand32()).collect();
  let r = rotate(1, b"s", &tags, &[]);
  assert_eq!(r.sealed.parts.len(), 300);
  let opened = open(
    &r,
    &r.members[0],
    &r.sealed.parts,
    &r.sealed.wraps,
    &info_of(&r.sealed),
  )
  .unwrap();
  assert_eq!(opened.carried_tags.len(), tags.len());
}

#[test]
fn the_author_must_be_a_member() {
  let author = DeviceKey::generate(&mut OsRng);
  let other = DeviceKey::generate(&mut OsRng).public_key();
  let result = sync::seal_checkpoint(
    &author,
    EpochKeys::generate(rand32(), 2, &mut OsRng),
    &CheckpointDraft {
      member_version: 1,
      members: &[other],
      publishers: &[other],
      recoverers: &[],
      grant: None,
      base: &genesis(),
      candidate: [1; 32],
      created_at: 0,
      provisional: &[],
      state: b"x",
      carried_tags: &[],
    },
    &mut OsRng,
  );
  assert!(result.is_err());
}

/// A model of the WebApp's fold (U8), only to show that the checkpoint
/// keeps what it needs: a confirmation takes effect at its provisional
/// record's position, so a later logout wins, also when the provisional
/// record, the logout and the late confirmation sit on both sides of a
/// checkpoint, for a device that can read only the new epoch.
#[derive(Default)]
struct Model {
  /// Client → position of the last widening that took effect.
  granted: HashMap<String, u64>,
  /// Client → position of the last narrowing.
  narrowed: HashMap<String, u64>,
  /// Job → (client, position of its provisional record).
  provisional: HashMap<String, (String, u64)>,
}

impl Model {
  fn apply(&mut self, seq: u64, record: &str) {
    let fields: Vec<&str> = record.split(' ').collect();
    match fields.as_slice() {
      ["provisional", job, client] => {
        self
          .provisional
          .insert((*job).to_owned(), ((*client).to_owned(), seq));
      }
      ["logout", client] => {
        self.narrowed.insert((*client).to_owned(), seq);
      }
      ["confirm", job] => {
        if let Some((client, at)) = self.provisional.remove(*job) {
          // At the provisional record's position, not at `seq`.
          let entry = self.granted.entry(client).or_insert(0);
          *entry = (*entry).max(at);
        }
      }
      _ => panic!("unknown record {record}"),
    }
  }

  fn allows(&self, client: &str) -> bool {
    self
      .granted
      .get(client)
      .is_some_and(|g| *g > self.narrowed.get(client).copied().unwrap_or(0))
  }

  /// The checkpoint's state (narrowings and grants with their positions)
  /// and its unresolved provisional records.
  fn checkpoint(&self) -> (Vec<u8>, Vec<Provisional>) {
    let mut state = String::new();
    for (client, at) in &self.granted {
      let _ = writeln!(state, "granted {client} {at}");
    }
    for (client, at) in &self.narrowed {
      let _ = writeln!(state, "narrowed {client} {at}");
    }
    let provisional = self
      .provisional
      .iter()
      .map(|(job, (client, at))| {
        let mut job_id = [0u8; 32];
        job_id[..job.len()].copy_from_slice(job.as_bytes());
        Provisional {
          origin_seq: *at,
          job_id,
          content: Zeroizing::new(client.as_bytes().to_vec()),
        }
      })
      .collect();
    (state.into_bytes(), provisional)
  }

  fn from_checkpoint(body: &sync::CheckpointBody) -> Self {
    let mut model = Self::default();
    for line in std::str::from_utf8(&body.state).unwrap().lines() {
      let f: Vec<&str> = line.split(' ').collect();
      let at: u64 = f[2].parse().unwrap();
      match f[0] {
        "granted" => model.granted.insert(f[1].to_owned(), at),
        _ => model.narrowed.insert(f[1].to_owned(), at),
      };
    }
    for p in &body.provisional {
      let job = std::str::from_utf8(&p.job_id)
        .unwrap()
        .trim_end_matches('\0')
        .to_owned();
      let client = String::from_utf8(p.content.to_vec()).unwrap();
      model.provisional.insert(job, (client, p.origin_seq));
    }
    model
  }
}

#[test]
fn a_late_confirmation_does_not_undo_a_logout_across_a_checkpoint() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let d3 = DeviceKey::generate(&mut OsRng);
  // Epoch 1: only D1.
  let e1 = EpochKeys::generate(account, 1, &mut OsRng);
  let members1 = [d1.public_key()];
  let mut d1_model = Model::default();
  let mut head = genesis();
  for text in ["provisional J C", "logout C"] {
    let record = append(&d1, &e1, &head, vec![], text.as_bytes());
    let opened = sync::open_record(&e1, &head, &members1, &record).unwrap();
    d1_model.apply(opened.seq, std::str::from_utf8(&opened.plaintext).unwrap());
    head = opened.head;
  }
  assert!(!d1_model.allows("C"));
  // D3 joins: D1 publishes epoch 2 with the state and the unresolved
  // provisional record at its original position.
  let (state, provisional) = d1_model.checkpoint();
  assert_eq!(provisional[0].origin_seq, 1);
  let sealed = sync::seal_checkpoint(
    &d1,
    EpochKeys::generate(account, 2, &mut OsRng),
    &CheckpointDraft {
      member_version: 2,
      members: &[d1.public_key(), d3.public_key()],
      publishers: &[d1.public_key(), d3.public_key()],
      recoverers: &[],
      grant: None,
      base: &head,
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 0,
      provisional: &provisional,
      state: &state,
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap();
  // The late confirmation (the server completed J), written after the
  // checkpoint, in epoch 2.
  let after_checkpoint = sync::head_of(&sealed.header);
  let late = append(&d1, &sealed.keys, &after_checkpoint, vec![], b"confirm J");

  // D3 reads only epoch 2: the checkpoint, then the late record.
  let info = info_of(&sealed);
  // D3 trusts D1: the sender of its pairing boxes.
  let opened = sync::open_checkpoint(
    &d3,
    &account,
    &sealed.header,
    &info,
    &sealed.parts,
    &sealed.wraps,
    &trusting(&[d1.public_key()]),
  )
  .unwrap();
  assert!(sync::open_record(&opened.keys, &head, &opened.body.members, &late).is_err());
  let mut d3_model = Model::from_checkpoint(&opened.body);
  let record = sync::open_record(&opened.keys, &opened.head, &opened.body.members, &late).unwrap();
  d3_model.apply(record.seq, std::str::from_utf8(&record.plaintext).unwrap());
  // The next signing request from C is refused on the new device, as on D1.
  assert!(!d3_model.allows("C"));
  d1_model.apply(record.seq, "confirm J");
  assert!(!d1_model.allows("C"));

  // Without the original position (a confirmation placed at its own
  // seq) the logout would lose: the position is what the checkpoint keeps.
  let mut naive = Model::from_checkpoint(&opened.body);
  naive
    .provisional
    .values_mut()
    .for_each(|v| v.1 = record.seq);
  naive.apply(record.seq, "confirm J");
  assert!(naive.allows("C"));
}

/// Review of PR #10, (A) 1: the carried-over tags are made with the new
/// epoch's keys, so the same request arriving in the new epoch makes the
/// same tag a reader computes, and not the old epoch's.
#[test]
fn a_repeated_request_collides_with_the_carried_tag() {
  let account = rand32();
  let author = DeviceKey::generate(&mut OsRng);
  let reader = DeviceKey::generate(&mut OsRng);
  let client = DeviceKey::generate(&mut OsRng).public_key();
  let old = EpochKeys::generate(account, 1, &mut OsRng);
  let old_tag = old.request_tag(client, "req-7");
  let new = EpochKeys::generate(account, 2, &mut OsRng);
  let carried = [new.request_tag(client, "req-7"), new.secret_tag(b"bunker")];
  let sealed = sync::seal_checkpoint(
    &author,
    new,
    &CheckpointDraft {
      member_version: 2,
      members: &[author.public_key(), reader.public_key()],
      publishers: &[author.public_key(), reader.public_key()],
      recoverers: &[],
      grant: None,
      base: &genesis(),
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 0,
      provisional: &[],
      state: b"s",
      carried_tags: &carried,
    },
    &mut OsRng,
  )
  .unwrap();
  let opened = sync::open_checkpoint(
    &reader,
    &account,
    &sealed.header,
    &info_of(&sealed),
    &sealed.parts,
    &sealed.wraps,
    &trusting(&[author.public_key()]),
  )
  .unwrap();
  // The reader, receiving the same request in epoch 2, makes the tag the
  // server already holds.
  let again = opened.keys.request_tag(client, "req-7");
  assert!(opened.carried_tags.contains(&again));
  assert!(
    opened
      .carried_tags
      .contains(&opened.keys.secret_tag(b"bunker"))
  );
  assert!(!opened.carried_tags.contains(&old_tag));
  assert_ne!(again, old_tag);
}

fn rotate_body(state_len: usize) -> Rotation {
  rotate(1, &vec![0x42; state_len], &[], &[])
}

/// The body's overhead for two members and nothing else (see `body_len`).
const OVERHEAD_TWO_MEMBERS: usize = crate::wire::HEADER_LEN + 32 + 8 + 2 + 2 + 8 + 8 + 2 * 32;

/// Review of PR #10, (A) 2: the largest body, and bodies on both sides of
/// NIP-44's extended length prefix, publish and read back.
#[test]
fn the_largest_checkpoint_and_the_prefix_boundary_read_back() {
  for body in [
    65_535,
    65_536,
    65_537,
    sync::MAX_CHECKPOINT_PLAINTEXT - 1,
    sync::MAX_CHECKPOINT_PLAINTEXT,
  ] {
    let r = rotate_body(body - OVERHEAD_TWO_MEMBERS);
    let total: usize = r
      .sealed
      .parts
      .iter()
      .map(|p| p.data.as_str().len() * 3 / 4)
      .sum();
    assert!(total <= sync::max_checkpoint_ciphertext(), "{body}");
    let opened = open(
      &r,
      &r.members[0],
      &r.sealed.parts,
      &r.sealed.wraps,
      &info_of(&r.sealed),
    )
    .unwrap_or_else(|e| panic!("body {body}: {e}"));
    assert_eq!(opened.body.state.len(), body - OVERHEAD_TWO_MEMBERS);
  }
  // One byte more is refused by the writer, before anything is encrypted.
  let author = DeviceKey::generate(&mut OsRng);
  let state = vec![0; sync::MAX_CHECKPOINT_PLAINTEXT - OVERHEAD_TWO_MEMBERS + 1];
  let too_big = sync::seal_checkpoint(
    &author,
    EpochKeys::generate(rand32(), 2, &mut OsRng),
    &CheckpointDraft {
      member_version: 1,
      members: &[
        author.public_key(),
        DeviceKey::generate(&mut OsRng).public_key(),
      ],
      publishers: &[author.public_key()],
      recoverers: &[],
      grant: None,
      base: &genesis(),
      candidate: [1; 32],
      created_at: 0,
      provisional: &[],
      state: &state,
      carried_tags: &[],
    },
    &mut OsRng,
  );
  assert!(matches!(too_big, Err(Error::Sync("checkpoint too large"))));
}

/// Review of PR #10, (A) 3: the author must be one this device trusts from
/// outside the candidate, and the checkpoint must continue the log this
/// device has.
#[test]
fn the_author_and_the_base_come_from_the_reader() {
  let r = rotate(1, b"state", &[], &[]);
  let s = &r.sealed;
  let info = info_of(s);
  let reader = &r.members[0];
  let open_with = |trust: &CheckpointTrust<'_>| {
    sync::open_checkpoint(
      reader, &r.account, &s.header, &info, &s.parts, &s.wraps, trust,
    )
  };
  // A consistent candidate by an author this device does not know.
  let stranger = DeviceKey::generate(&mut OsRng).public_key();
  assert!(matches!(
    open_with(&trusting(&[stranger])),
    Err(Error::Sync(
      "checkpoint author is not trusted by this device"
    ))
  ));
  // A device whose log is at another head (a stale or replayed candidate).
  let elsewhere = SyncHead {
    seq: info.base.seq,
    hash: Hex32::from_bytes(&rand32()),
  };
  let later = SyncHead {
    seq: info.base.seq + 5,
    hash: info.base.hash.clone(),
  };
  for known in [&elsewhere, &later] {
    assert!(matches!(
      open_with(&CheckpointTrust {
        authors: &[r.author.public_key()],
        recoverers: &[],
        known_head: Some(known),
      }),
      Err(Error::Sync(
        "checkpoint does not continue this device's log"
      ))
    ));
  }
  // The device at exactly the base, trusting the author.
  open_with(&CheckpointTrust {
    authors: &[r.author.public_key()],
    recoverers: &[],
    known_head: Some(&info.base),
  })
  .unwrap();
}

/// Review of PR #10, (A) 4: inputs over the writer's limits are refused
/// before any digest, signature check or decoding.
#[test]
fn oversized_inputs_are_refused_first() {
  let r = rotate(1, b"state", &[[3; 32]], &[]);
  let s = &r.sealed;
  let info = info_of(s);
  let reader = &r.members[0];
  let refused = |parts: &[EpochPart], wraps: &[SyncKeyWrap], info: &CheckpointInfo| {
    let e = open(&r, reader, parts, wraps, info).unwrap_err();
    assert!(
      matches!(
        e,
        Error::Sync(
          "part exceeds the limits"
            | "wrap exceeds the limits"
            | "counts differ from the checkpoint info"
            | "checkpoint exceeds the limits"
        )
      ),
      "{e}"
    );
  };
  let mut many_tags = s.parts.clone();
  many_tags[0].unique_tags = vec![Hex32::from_bytes(&[1; 32]); rime_api::MAX_EPOCH_PART_TAGS + 1];
  refused(&many_tags, &s.wraps, &info);
  let mut long_data = s.parts.clone();
  long_data[0].data =
    rime_api::B64::try_from("A".repeat((MAX_EPOCH_PART_BYTES * 4).div_ceil(3) + 4)).unwrap();
  refused(&long_data, &s.wraps, &info);
  let mut long_wrap = s.wraps.clone();
  long_wrap[1].sealed =
    rime_api::B64::try_from("A".repeat((MAX_WRAP_SEALED_BYTES * 4).div_ceil(3) + 4)).unwrap();
  refused(&s.parts, &long_wrap, &info);
  let mut extra = s.parts.clone();
  extra.push(s.parts[0].clone());
  refused(&extra, &s.wraps, &info);
  // More parts than the largest checkpoint needs, each at the part limit:
  // the total is over the bound before anything is decoded.
  let full =
    rime_api::B64::try_from("A".repeat((MAX_EPOCH_PART_BYTES * 4).div_ceil(3) - 1)).unwrap();
  let count = sync::max_checkpoint_ciphertext() / MAX_EPOCH_PART_BYTES + 2;
  let huge: Vec<EpochPart> = (0..count)
    .map(|i| EpochPart {
      index: u32::try_from(i).unwrap(),
      data: full.clone(),
      ..s.parts[0].clone()
    })
    .collect();
  let mut huge_info = info.clone();
  huge_info.part_count = u32::try_from(count).unwrap();
  refused(&huge, &s.wraps, &huge_info);

  // A record header with more tags than a writer may put.
  let keys = EpochKeys::generate(r.account, 1, &mut OsRng);
  let mut record = append(&r.author, &keys, &genesis(), vec![], b"x");
  record.header.unique_tags = vec![Hex32::from_bytes(&[2; 32]); sync::MAX_RECORD_TAGS + 1];
  resign(&r.author, &mut record);
  assert!(matches!(
    sync::verify_header(&record.header),
    Err(Error::Sync("too many tags"))
  ));
  assert!(matches!(
    sync::open_record(&keys, &genesis(), &[r.author.public_key()], &record),
    Err(Error::Sync("record exceeds the limits"))
  ));
}

/// Review of PR #10, (A) 5: plaintext never shows in `Debug`.
#[test]
fn debug_shows_no_plaintext() {
  let secret = "bunker-secret-0123456789";
  let provisional = [Provisional {
    origin_seq: 3,
    job_id: [1; 32],
    content: Zeroizing::new(secret.as_bytes().to_vec()),
  }];
  let author = DeviceKey::generate(&mut OsRng);
  let draft = CheckpointDraft {
    member_version: 1,
    members: &[author.public_key()],
    publishers: &[author.public_key()],
    recoverers: &[],
    grant: None,
    base: &genesis(),
    candidate: [1; 32],
    created_at: 0,
    provisional: &provisional,
    state: secret.as_bytes(),
    carried_tags: &[],
  };
  let record = RecordDraft {
    after: &genesis(),
    created_at: 0,
    unique_tags: vec![],
    plaintext: secret.as_bytes(),
  };
  let r = rotate(1, secret.as_bytes(), &[], &provisional);
  let opened = open(
    &r,
    &r.members[0],
    &r.sealed.parts,
    &r.sealed.wraps,
    &info_of(&r.sealed),
  )
  .unwrap();
  let keys = EpochKeys::generate(r.account, 1, &mut OsRng);
  let rec = append(&r.author, &keys, &genesis(), vec![], secret.as_bytes());
  let read = sync::open_record(&keys, &genesis(), &[r.author.public_key()], &rec).unwrap();
  let shown = format!("{draft:?} {record:?} {provisional:?} {opened:?} {read:?}");
  for needle in [secret.to_owned(), format!("{:?}", secret.as_bytes())] {
    assert!(!shown.contains(&needle), "{shown}");
  }
  assert!(!shown.contains("98, 117, 110"), "{shown}");
}

/// One epoch published by `author`, at the head after `after`.
fn publish(
  author: &DeviceKey,
  account: [u8; 32],
  epoch: u64,
  after: &SyncHead,
  members: &[PublicKey],
  publishers: &[PublicKey],
  state: &[u8],
) -> SealedCheckpoint {
  publish_with(
    author,
    account,
    epoch,
    after,
    (members, publishers, &[]),
    None,
    state,
  )
}

/// [`publish`] with recoverers and a grant.
fn publish_with(
  author: &DeviceKey,
  account: [u8; 32],
  epoch: u64,
  after: &SyncHead,
  (members, publishers, recoverers): (&[PublicKey], &[PublicKey], &[PublicKey]),
  grant: Option<&RecoveryGrant>,
  state: &[u8],
) -> SealedCheckpoint {
  try_publish(
    author,
    account,
    epoch,
    after,
    (members, publishers, recoverers),
    grant,
    state,
  )
  .unwrap()
}

fn try_publish(
  author: &DeviceKey,
  account: [u8; 32],
  epoch: u64,
  after: &SyncHead,
  (members, publishers, recoverers): (&[PublicKey], &[PublicKey], &[PublicKey]),
  grant: Option<&RecoveryGrant>,
  state: &[u8],
) -> crate::Result<SealedCheckpoint> {
  sync::seal_checkpoint(
    author,
    EpochKeys::generate(account, epoch, &mut OsRng),
    &CheckpointDraft {
      member_version: epoch,
      members,
      publishers,
      recoverers,
      grant,
      base: after,
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 0,
      provisional: &[],
      state,
      carried_tags: &[],
    },
    &mut OsRng,
  )
}

struct Devices {
  account: [u8; 32],
  d1: DeviceKey,
  d2: DeviceKey,
  kit: DeviceKey,
}

fn devices() -> Devices {
  Devices {
    account: rand32(),
    d1: DeviceKey::generate(&mut OsRng),
    d2: DeviceKey::generate(&mut OsRng),
    kit: DeviceKey::generate(&mut OsRng),
  }
}

/// Re-review of PR #10: D1 makes the kit and hands it its anchor (sealed
/// in the pairing box), another active device D2 publishes the next
/// epochs, D1 is revoked, and later the kit alone recovers from the latest
/// checkpoint: every author is authenticated from the kit's own anchor,
/// none from the server.
#[test]
fn a_kit_recovers_from_epochs_another_device_published() {
  let Devices {
    account,
    d1,
    d2,
    kit,
  } = devices();
  let (k1, k2, kk) = (d1.public_key(), d2.public_key(), kit.public_key());
  // Epoch 1 by the first device D1 (D2 already paired).
  let e1 = publish(&d1, account, 1, &genesis(), &[k1, k2], &[k1, k2], b"e1");
  let d1_anchor = TrustAnchor::first(account, k1)
    .open(&d1, &e1.header, &info_of(&e1), &e1.parts, &e1.wraps)
    .unwrap()
    .anchor;
  assert_eq!(d1_anchor, e1.anchor());
  // D1 makes the kit: the anchor goes into the pairing box and the file.
  let kit_file = d1_anchor.to_bytes().unwrap();
  // D2 publishes epoch 2 (the kit joins), then epoch 3 (D1 revoked).
  let e1_head = sync::head_of(&e1.header);
  let e2 = publish(&d2, account, 2, &e1_head, &[k1, k2, kk], &[k1, k2], b"e2");
  let e2_head = sync::head_of(&e2.header);
  let e3 = publish(&d2, account, 3, &e2_head, &[k2, kk], &[k2], b"latest");

  // The kit alone, much later.
  let anchor = TrustAnchor::from_bytes(&kit_file).unwrap();
  // Trusting only the kit's maker (D1) cannot open D2's checkpoint.
  assert!(
    sync::open_checkpoint(
      &kit,
      &account,
      &e2.header,
      &info_of(&e2),
      &e2.parts,
      &e2.wraps,
      &trusting(&[k1]),
    )
    .is_err()
  );
  let opened2 = anchor
    .open(&kit, &e2.header, &info_of(&e2), &e2.parts, &e2.wraps)
    .unwrap();
  assert_eq!(opened2.author, k2);
  let opened3 = opened2
    .anchor
    .open(&kit, &e3.header, &info_of(&e3), &e3.parts, &e3.wraps)
    .unwrap();
  assert_eq!(opened3.body.state.as_slice(), b"latest");
  assert_eq!(opened3.anchor.publishers(), &[k2]);
  // The new device the kit recovers onto receives this anchor in its
  // pairing box (`seal_bundle`), like any new device.
  assert_eq!(opened3.anchor.epoch(), 3);
}

/// An epoch the reader is not a member of (published before it joined) is
/// followed from its public data only.
#[test]
fn an_epoch_before_joining_is_followed_publicly() {
  let Devices {
    account,
    d1,
    d2,
    kit,
  } = devices();
  let (k1, k2, kk) = (d1.public_key(), d2.public_key(), kit.public_key());
  let anchor = TrustAnchor::first(account, k1);
  let e1 = publish(&d1, account, 1, &genesis(), &[k1, k2], &[k1, k2], b"e1");
  // The kit is not a member of epoch 1: it cannot open it, but follows it.
  assert!(
    anchor
      .open(&kit, &e1.header, &info_of(&e1), &e1.parts, &e1.wraps)
      .is_err()
  );
  let after1 = anchor
    .follow(&e1.header, &info_of(&e1), &e1.parts, &e1.wraps)
    .unwrap();
  assert_eq!(after1, e1.anchor());
  let e2 = publish(
    &d2,
    account,
    2,
    &sync::head_of(&e1.header),
    &[k1, k2, kk],
    &[k1, k2],
    b"e2",
  );
  after1
    .open(&kit, &e2.header, &info_of(&e2), &e2.parts, &e2.wraps)
    .unwrap();
  // Public data changed (the publisher list in the first part) does not
  // follow: the parts are signed.
  let mut parts = e1.parts.clone();
  let mut data = base64::Engine::decode(
    &base64::engine::general_purpose::URL_SAFE_NO_PAD,
    parts[0].data.as_str(),
  )
  .unwrap();
  data[8] ^= 1;
  parts[0].data = rime_api::B64::try_from(base64::Engine::encode(
    &base64::engine::general_purpose::URL_SAFE_NO_PAD,
    &data,
  ))
  .unwrap();
  assert!(
    anchor
      .follow(&e1.header, &info_of(&e1), &parts, &e1.wraps)
      .is_err()
  );
}

/// A key that only reads (the kit), a device removed from the publishers,
/// a skipped epoch and a checkpoint before the anchor are all refused as
/// the next checkpoint.
#[test]
fn only_a_publisher_of_the_previous_epoch_authors_the_next() {
  let Devices {
    account,
    d1,
    d2,
    kit,
  } = devices();
  let (k1, k2, kk) = (d1.public_key(), d2.public_key(), kit.public_key());
  let e1 = publish(&d1, account, 1, &genesis(), &[k1, k2, kk], &[k1, k2], b"e1");
  let a1 = e1.anchor();
  let h1 = sync::head_of(&e1.header);
  // The kit publishes epoch 2 (it is a member, not a publisher).
  let by_kit = publish(&kit, account, 2, &h1, &[k1, k2, kk], &[kk], b"forged");
  assert!(matches!(
    a1.open(
      &d2,
      &by_kit.header,
      &info_of(&by_kit),
      &by_kit.parts,
      &by_kit.wraps
    ),
    Err(Error::Sync(
      "checkpoint author is not trusted by this device"
    ))
  ));
  assert!(
    a1.follow(
      &by_kit.header,
      &info_of(&by_kit),
      &by_kit.parts,
      &by_kit.wraps
    )
    .is_err()
  );
  // D2 publishes epoch 2 without D1 among the publishers; D1 then
  // publishes epoch 3: refused.
  let e2 = publish(&d2, account, 2, &h1, &[k1, k2, kk], &[k2], b"e2");
  let a2 = a1
    .open(&kit, &e2.header, &info_of(&e2), &e2.parts, &e2.wraps)
    .unwrap()
    .anchor;
  let h2 = sync::head_of(&e2.header);
  let by_d1 = publish(&d1, account, 3, &h2, &[k1, k2, kk], &[k1], b"stale");
  assert!(
    a2.open(
      &kit,
      &by_d1.header,
      &info_of(&by_d1),
      &by_d1.parts,
      &by_d1.wraps
    )
    .is_err()
  );
  // A skipped epoch: from epoch 1's anchor straight to epoch 3.
  let e3 = publish(&d2, account, 3, &h2, &[k2, kk], &[k2], b"e3");
  assert!(matches!(
    a1.open(&kit, &e3.header, &info_of(&e3), &e3.parts, &e3.wraps),
    Err(Error::Sync("checkpoint is not the next epoch"))
  ));
  // Epoch 3 taken at a head before the anchor's.
  let early = publish(&d2, account, 3, &genesis(), &[k2, kk], &[k2], b"early");
  assert!(
    a2.open(
      &kit,
      &early.header,
      &info_of(&early),
      &early.parts,
      &early.wraps
    )
    .is_err()
  );
  // The genuine epoch 3.
  a2.open(&kit, &e3.header, &info_of(&e3), &e3.parts, &e3.wraps)
    .unwrap();
  // A publisher that is not a member is refused by the writer.
  let other = DeviceKey::generate(&mut OsRng).public_key();
  assert!(
    sync::seal_checkpoint(
      &d2,
      EpochKeys::generate(account, 4, &mut OsRng),
      &CheckpointDraft {
        member_version: 4,
        members: &[k2, kk],
        publishers: &[other],
        recoverers: &[],
        grant: None,
        base: &genesis(),
        candidate: [1; 32],
        created_at: 0,
        provisional: &[],
        state: b"x",
        carried_tags: &[],
      },
      &mut OsRng,
    )
    .is_err()
  );
}

/// The anchor travels in the pairing box: a new device paired by D1 opens
/// a checkpoint D2 published afterwards.
#[test]
fn a_new_device_starts_from_the_anchor_in_its_pairing_box() {
  let Devices {
    account,
    d1,
    d2,
    kit: d3,
  } = devices();
  let (k1, k2, k3) = (d1.public_key(), d2.public_key(), d3.public_key());
  let e1 = publish(&d1, account, 1, &genesis(), &[k1, k2], &[k1, k2], b"e1");
  let anchor = e1.anchor();
  // Through a real box (what `PairingSession::open_bundle` reads).
  let encoded = anchor.to_bytes().unwrap();
  let back = TrustAnchor::from_bytes(&encoded).unwrap();
  assert_eq!(back, anchor);
  let mut other_kind = encoded.to_vec();
  other_kind[4] = crate::wire::Kind::SyncKeyWrap as u8;
  assert!(TrustAnchor::from_bytes(&other_kind).is_err());
  let e2 = publish(
    &d2,
    account,
    2,
    &sync::head_of(&e1.header),
    &[k1, k2, k3],
    &[k1, k2, k3],
    b"e2",
  );
  back
    .open(&d3, &e2.header, &info_of(&e2), &e2.parts, &e2.wraps)
    .unwrap();
}

/// A normal record by `author` in `keys`' epoch after `after`.
fn record(author: &DeviceKey, keys: &EpochKeys, after: &SyncHead, text: &[u8]) -> SyncRecord {
  append(author, keys, after, vec![], text)
}

/// The server's registry (recovery enrollments, member roles), in memory.
#[derive(Clone, Default)]
struct Recoveries(HashMap<[u8; 32], RecoveryFacts>, MemberRoles);

impl Recoveries {
  /// The roles of the current member version.
  fn with_roles(mut self, browsers: &[PublicKey], kits: &[PublicKey]) -> Self {
    self.1 = MemberRoles {
      browsers: browsers.to_vec(),
      kits: kits.to_vec(),
    };
    self
  }
}

impl PublishRegistry for Recoveries {
  fn recovery(
    &self,
    enrollment_id: &[u8; 32],
  ) -> Result<Option<RecoveryFacts>, crate::reshare::LookupError> {
    Ok(self.0.get(enrollment_id).copied())
  }

  fn roles(
    &self,
    _account: &[u8; 32],
    _member_version: u64,
  ) -> Result<MemberRoles, crate::reshare::LookupError> {
    Ok(self.1.clone())
  }
}

/// A kit's pairs (A and B) with the server's halves.
struct KitPairs {
  user: (PairShare, PairShare),
  signer: (PairShare, PairShare),
}

fn kit_pairs() -> KitPairs {
  KitPairs {
    user: super::dkg_pair(KeyPurpose::User),
    signer: super::dkg_pair(KeyPurpose::Signer),
  }
}

/// One real reshare from the kit's pair to N, through the storage check:
/// the context and N's active pair.
fn recover_pair(
  (kit_dev, kit_srv): &(PairShare, PairShare),
  account: [u8; 32],
  new_device: PublicKey,
) -> (EnrollmentContext, PairId) {
  let known = super::reshare::known_for(kit_dev, &[]);
  let ctx = EnrollmentContext {
    account,
    purpose: kit_dev.purpose(),
    group_key: kit_dev.public_key(),
    source_pair: kit_dev.pair_id(),
    enrollment_id: rand32(),
    new_device_key: new_device,
    known_shares: crate::reshare::known_shares_digest(&known).unwrap(),
  };
  let (state, commitment) =
    crate::reshare::server_commit(kit_srv, &ctx, &known, &mut OsRng).unwrap();
  let (to_new, to_srv) =
    crate::reshare::device_start(kit_dev, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (mut enrollment, from_srv) = crate::reshare::server_respond(kit_srv, state, to_srv).unwrap();
  let n_dev = crate::reshare::new_device_finish(&ctx, to_new, from_srv).unwrap();
  super::activate_and_store(&mut enrollment, &n_dev, &ctx.binding(), &super::registry()).unwrap();
  (ctx, n_dev.pair_id())
}

/// The whole recovery onto N (A and B), as the server records it.
fn recover(
  kit: &KitPairs,
  kit_key: PublicKey,
  account: [u8; 32],
  n: PublicKey,
  registry: &mut Recoveries,
) -> RecoveryEvidence {
  let (user, user_pair) = recover_pair(&kit.user, account, n);
  let (signer, signer_pair) = recover_pair(&kit.signer, account, n);
  for (ctx, pair) in [(&user, user_pair), (&signer, signer_pair)] {
    registry.0.insert(
      ctx.enrollment_id,
      RecoveryFacts {
        account,
        purpose: ctx.purpose,
        source_device: kit_key,
        source_pair: ctx.source_pair,
        new_device: n,
        result_pair: pair,
        result_active: true,
        source_could_recover_at_activation: true,
        new_device_is_browser: true,
      },
    );
  }
  RecoveryEvidence {
    user,
    signer,
    user_pair,
    signer_pair,
  }
}

fn own_pairs(kit: &KitPairs) -> (PairId, PairId) {
  (kit.user.0.pair_id(), kit.signer.0.pair_id())
}

/// Re-review of PR #10 (19e56ef), (A) 1: every browser is gone; the kit
/// recovers N for real (A and B through the storage check), revokes itself,
/// and grants N the publishing right with the recovery as evidence; the
/// server checks the grant against its registry before publishing; N
/// publishes the next epoch without the kit, and a device holding the old
/// anchor (another kit) accepts it, and the epoch after.
#[test]
#[allow(clippy::too_many_lines, reason = "one recovery, step by step")]
fn a_device_recovered_by_a_kit_publishes_and_old_anchors_accept_it() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let other_kit = DeviceKey::generate(&mut OsRng);
  let n = DeviceKey::generate(&mut OsRng);
  let (k1, kk, ko, kn) = (
    d1.public_key(),
    kit.public_key(),
    other_kit.public_key(),
    n.public_key(),
  );
  let kit_shares = kit_pairs();
  // Epoch 1 by D1: the two kits are recoverers, not publishers.
  let e1 = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[k1, kk, ko], &[k1], &[kk, ko]),
    None,
    b"e1",
  );
  let old_anchor = TrustAnchor::first(account, k1)
    .open(&other_kit, &e1.header, &info_of(&e1), &e1.parts, &e1.wraps)
    .unwrap()
    .anchor;
  let after1 = sync::head_of(&e1.header);
  let r2 = record(&d1, &e1.keys, &after1, b"r2");
  let r3 = record(&d1, &e1.keys, &sync::head_of(&r2.header), b"r3");
  let between = [r2.header.clone(), r3.header.clone()];
  // Every browser is lost. The kit, alone, at the current head.
  let kit_anchor = TrustAnchor::from_bytes(&e1.anchor().to_bytes().unwrap())
    .unwrap()
    .extend(&between, Some(&[k1, kk, ko]))
    .unwrap();
  // The recovery onto N, then the grant (the kit then revokes itself).
  let mut registry = Recoveries::default();
  let evidence = recover(&kit_shares, kk, account, kn, &mut registry);
  let registry = registry.with_roles(&[kn], &[ko]);
  let grant = sync::grant_recovery(
    &kit,
    &kit_anchor,
    own_pairs(&kit_shares),
    &evidence,
    &mut OsRng,
  )
  .unwrap();
  let grant = RecoveryGrant::from_bytes(&grant.to_bytes().unwrap()).unwrap();
  // N publishes epoch 2: the kit is no longer a member.
  let e2 = publish_with(
    &n,
    account,
    2,
    kit_anchor.head(),
    (&[kn, ko], &[kn], &[ko]),
    Some(&grant),
    b"after recovery",
  );
  // The server, before publishing: the same author rule plus its
  // registry, from the anchor it keeps for the account.
  let server_next = e1
    .anchor()
    .check_publish(
      kit_anchor.head(),
      &e2.header,
      &info_of(&e2),
      &e2.parts,
      &e2.wraps,
      &registry,
    )
    .unwrap();
  // The other kit, from its old anchor.
  let opened = old_anchor
    .extend(&between, None)
    .unwrap()
    .open(&other_kit, &e2.header, &info_of(&e2), &e2.parts, &e2.wraps)
    .unwrap();
  assert_eq!(opened.author, kn);
  assert_eq!(opened.body.state.as_slice(), b"after recovery");
  assert_eq!(opened.anchor.publishers(), &[kn]);
  // Server and reader end at the same anchor.
  assert_eq!(server_next, opened.anchor);
  // N publishes epoch 3 as an ordinary publisher.
  let e3 = publish(
    &n,
    account,
    3,
    &sync::head_of(&e2.header),
    &[kn, ko],
    &[kn],
    b"e3",
  );
  opened
    .anchor
    .open(&other_kit, &e3.header, &info_of(&e3), &e3.parts, &e3.wraps)
    .unwrap();

  let reader = old_anchor.extend(&between, None).unwrap();
  // Without a grant, N is not an author.
  let ungranted = publish(&n, account, 2, kit_anchor.head(), &[kn, ko], &[kn], b"x");
  assert!(matches!(
    reader.open(
      &other_kit,
      &ungranted.header,
      &info_of(&ungranted),
      &ungranted.parts,
      &ungranted.wraps
    ),
    Err(Error::Sync(
      "checkpoint author is not trusted by this device"
    ))
  ));
  // The kit kept as a member of the granted epoch is refused (it is
  // revoked once the recovery is done).
  assert!(
    try_publish(
      &n,
      account,
      2,
      kit_anchor.head(),
      (&[kn, kk, ko], &[kn], &[ko]),
      Some(&grant),
      b"x"
    )
    .is_err()
  );
  // A grant at another head is refused by the writer, and by a reader
  // whose anchor is elsewhere.
  let early_grant = sync::grant_recovery(
    &kit,
    &e1.anchor(),
    own_pairs(&kit_shares),
    &evidence,
    &mut OsRng,
  )
  .unwrap();
  assert!(
    try_publish(
      &n,
      account,
      2,
      kit_anchor.head(),
      (&[kn, ko], &[kn], &[ko]),
      Some(&early_grant),
      b"x"
    )
    .is_err()
  );
  let at_e1 = publish_with(
    &n,
    account,
    2,
    &after1,
    (&[kn, ko], &[kn], &[ko]),
    Some(&early_grant),
    b"x",
  );
  assert!(
    reader
      .open(
        &other_kit,
        &at_e1.header,
        &info_of(&at_e1),
        &at_e1.parts,
        &at_e1.wraps
      )
      .is_err()
  );
  // A grant for N does not make another key an author.
  let m = DeviceKey::generate(&mut OsRng);
  assert!(
    try_publish(
      &m,
      account,
      2,
      kit_anchor.head(),
      (&[m.public_key(), ko], &[m.public_key()], &[ko]),
      Some(&grant),
      b"x"
    )
    .is_err()
  );
}

/// The grant rests on a real, completed recovery from this kit: the kit
/// refuses evidence that is not its own recovery, and the server refuses a
/// grant its registry does not back (no enrollment, another enrollment,
/// only one pair active, the kit unable to recover at activation), while a
/// kit that revoked itself after activation still counts.
#[test]
#[allow(clippy::too_many_lines, reason = "one case per registry fact")]
fn a_grant_rests_on_a_completed_recovery() {
  let account = rand32();
  let kit = DeviceKey::generate(&mut OsRng);
  let n = DeviceKey::generate(&mut OsRng);
  let (kk, kn) = (kit.public_key(), n.public_key());
  let d1 = DeviceKey::generate(&mut OsRng);
  let e1 = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[d1.public_key(), kk], &[d1.public_key()], &[kk]),
    None,
    b"e1",
  );
  let anchor = e1.anchor();
  let shares = kit_pairs();
  let mut registry = Recoveries::default();
  let evidence = recover(&shares, kk, account, kn, &mut registry);
  let registry = registry.with_roles(&[kn], &[]);
  let grant =
    sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &evidence, &mut OsRng).unwrap();
  let candidate = publish_with(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn], &[kn], &[]),
    Some(&grant),
    b"e2",
  );
  let server = |registry: &Recoveries| {
    anchor.check_publish(
      anchor.head(),
      &candidate.header,
      &info_of(&candidate),
      &candidate.parts,
      &candidate.wraps,
      registry,
    )
  };
  server(&registry).unwrap();

  // The kit refuses: another kit's pairs as sources, another account, A and
  // B swapped or for two devices, one enrollment twice.
  let other = kit_pairs();
  assert!(sync::grant_recovery(&kit, &anchor, own_pairs(&other), &evidence, &mut OsRng).is_err());
  let mut wrong = evidence.clone();
  wrong.user.account = rand32();
  assert!(sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &wrong, &mut OsRng).is_err());
  let mut swapped = evidence.clone();
  std::mem::swap(&mut swapped.user, &mut swapped.signer);
  assert!(sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &swapped, &mut OsRng).is_err());
  let mut two_devices = evidence.clone();
  two_devices.signer.new_device_key = DeviceKey::generate(&mut OsRng).public_key();
  assert!(
    sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &two_devices, &mut OsRng).is_err()
  );
  let mut same_enrollment = evidence.clone();
  same_enrollment.signer.enrollment_id = same_enrollment.user.enrollment_id;
  assert!(
    sync::grant_recovery(
      &kit,
      &anchor,
      own_pairs(&shares),
      &same_enrollment,
      &mut OsRng
    )
    .is_err()
  );
  // Not a recoverer of the anchor, or granting itself.
  let stranger = DeviceKey::generate(&mut OsRng);
  assert!(
    sync::grant_recovery(
      &stranger,
      &anchor,
      own_pairs(&shares),
      &evidence,
      &mut OsRng
    )
    .is_err()
  );
  let mut to_itself = evidence.clone();
  to_itself.user.new_device_key = kk;
  to_itself.signer.new_device_key = kk;
  assert!(sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &to_itself, &mut OsRng).is_err());

  // The server refuses what its registry does not back.
  let refuse = |change: &dyn Fn(&mut Recoveries)| {
    let mut r = registry.clone();
    change(&mut r);
    server(&r).unwrap_err()
  };
  let user_id = evidence.user.enrollment_id;
  let signer_id = evidence.signer.enrollment_id;
  // No such enrollment.
  assert!(matches!(
    refuse(&|r| {
      r.0.remove(&user_id);
    }),
    Error::Sync("no such recovery enrollment")
  ));
  // Another enrollment's facts (another new device, source or pair).
  assert!(matches!(
    refuse(&|r| {
      r.0.get_mut(&signer_id).unwrap().new_device = kk;
    }),
    Error::Sync("the grant does not match the recovery")
  ));
  assert!(matches!(
    refuse(&|r| {
      r.0.get_mut(&user_id).unwrap().source_device = stranger.public_key();
    }),
    Error::Sync("the grant does not match the recovery")
  ));
  assert!(matches!(
    refuse(&|r| {
      r.0.get_mut(&user_id).unwrap().result_pair = PairId::from_bytes(rand32());
    }),
    Error::Sync("the grant does not match the recovery")
  ));
  // Only one of A and B active.
  assert!(matches!(
    refuse(&|r| {
      r.0.get_mut(&signer_id).unwrap().result_active = false;
    }),
    Error::Sync("the recovered pair is not active")
  ));
  // The kit could no longer recover when the pairs were activated (a grant
  // made after the kit's revocation took effect).
  assert!(matches!(
    refuse(&|r| {
      r.0
        .get_mut(&user_id)
        .unwrap()
        .source_could_recover_at_activation = false;
    }),
    Error::Sync("the kit could not recover at activation")
  ));
  // A kit replacing a kit is a reshare from a kit too: not a browser.
  assert!(matches!(
    refuse(&|r| {
      r.0.get_mut(&signer_id).unwrap().new_device_is_browser = false;
    }),
    Error::Sync("the recovered device is not a browser")
  ));
  // A changed grant does not verify (server and reader).
  let mut tampered = grant.to_bytes().unwrap().to_vec();
  let last = tampered.len() - 1;
  tampered[last] ^= 1;
  let tampered = RecoveryGrant::from_bytes(&tampered).unwrap();
  let forged = unchecked(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn], &[kn], &[]),
    &tampered,
  );
  assert!(
    anchor
      .check_publish(
        anchor.head(),
        &forged.header,
        &info_of(&forged),
        &forged.parts,
        &forged.wraps,
        &registry
      )
      .is_err()
  );
  assert!(
    anchor
      .follow(
        &forged.header,
        &info_of(&forged),
        &forged.parts,
        &forged.wraps
      )
      .is_err()
  );
  // The kit revoked itself after the activation (4.7): the facts are as
  // recorded at activation, and the grant still goes through.
  server(&registry).unwrap();
}

/// The recoverer list holds every kit that can recover, up to
/// `MAX_RECOVERERS`; one more is refused when the checkpoint is made, and
/// the full list survives the checkpoint and the anchor.
#[test]
fn every_kit_that_can_recover_fits() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let kits: Vec<PublicKey> = (0..=sync::MAX_RECOVERERS)
    .map(|_| DeviceKey::generate(&mut OsRng).public_key())
    .collect();
  let mut members = vec![d1.public_key()];
  members.extend_from_slice(&kits);
  let full = &kits[..sync::MAX_RECOVERERS];
  let e1 = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&members, &[d1.public_key()], full),
    None,
    b"e1",
  );
  let anchor = TrustAnchor::from_bytes(&e1.anchor().to_bytes().unwrap()).unwrap();
  assert_eq!(anchor.recoverers().len(), sync::MAX_RECOVERERS);
  // A reader that is one of the kits opens it with the full list.
  let reader = TrustAnchor::first(account, d1.public_key());
  reader
    .follow(&e1.header, &info_of(&e1), &e1.parts, &e1.wraps)
    .unwrap();
  // One kit more than the limit: the writer refuses.
  assert!(
    try_publish(
      &d1,
      account,
      1,
      &genesis(),
      (&members, &[d1.public_key()], &kits),
      None,
      b"e1"
    )
    .is_err()
  );
}

/// Re-review of PR #10, (A) 2: with records between two checkpoints, the
/// next checkpoint must be taken at the head the reader verified over
/// those records. A checkpoint on another history (same author, same
/// epoch, a later seq) is refused.
#[test]
fn a_checkpoint_on_another_history_is_refused() {
  let Devices {
    account,
    d1,
    d2,
    kit,
  } = devices();
  let (k1, k2, kk) = (d1.public_key(), d2.public_key(), kit.public_key());
  let members = [k1, k2, kk];
  let e1 = publish(&d1, account, 1, &genesis(), &members, &[k1, k2], b"e1");
  let a1 = e1.anchor();
  let h1 = sync::head_of(&e1.header);
  // History A: D1 revokes something at seq 2. History B: D1 writes another
  // record at seq 2 and one more at seq 3.
  let x2 = record(&d1, &e1.keys, &h1, b"revoke C");
  let y2 = record(&d1, &e1.keys, &h1, b"grant C");
  let y3 = record(&d1, &e1.keys, &sync::head_of(&y2.header), b"more");
  // D2 publishes epoch 2 on history B.
  let on_b = publish(
    &d2,
    account,
    2,
    &sync::head_of(&y3.header),
    &members,
    &[k1, k2],
    b"state of B",
  );
  // A reader that verified history A refuses it.
  let reader_a = a1
    .extend(std::slice::from_ref(&x2.header), Some(&members))
    .unwrap();
  assert!(matches!(
    reader_a.open(
      &kit,
      &on_b.header,
      &info_of(&on_b),
      &on_b.parts,
      &on_b.wraps
    ),
    Err(Error::Sync(
      "checkpoint does not continue this device's log"
    ))
  ));
  assert!(
    reader_a
      .follow(&on_b.header, &info_of(&on_b), &on_b.parts, &on_b.wraps)
      .is_err()
  );
  // History B's records do not continue history A.
  assert!(
    reader_a
      .extend(std::slice::from_ref(&y3.header), None)
      .is_err()
  );
  // Without the records in between, the checkpoint is not accepted either.
  assert!(
    a1.open(
      &kit,
      &on_b.header,
      &info_of(&on_b),
      &on_b.parts,
      &on_b.wraps
    )
    .is_err()
  );
  // Records of another epoch, account or a broken signature do not extend.
  let mut forged = y2.header.clone();
  forged.created_at += 1;
  assert!(a1.extend(&[forged], None).is_err());
  let e1_header = e1.header.clone();
  assert!(a1.extend(&[e1_header], None).is_err());
  let stranger = DeviceKey::generate(&mut OsRng);
  let by_stranger = record(&stranger, &e1.keys, &h1, b"x");
  assert!(
    a1.extend(std::slice::from_ref(&by_stranger.header), Some(&members))
      .is_err()
  );
  // The reader that verified history B opens it.
  let reader_b = a1
    .extend(&[y2.header.clone(), y3.header.clone()], Some(&members))
    .unwrap();
  let opened = reader_b
    .open(
      &kit,
      &on_b.header,
      &info_of(&on_b),
      &on_b.parts,
      &on_b.wraps,
    )
    .unwrap();
  assert_eq!(opened.body.state.as_slice(), b"state of B");
}

/// A candidate written without the writer's grant checks (a misbehaving
/// author), to show that readers and the server refuse it.
fn unchecked(
  author: &DeviceKey,
  account: [u8; 32],
  epoch: u64,
  after: &SyncHead,
  (members, publishers, recoverers): (&[PublicKey], &[PublicKey], &[PublicKey]),
  grant: &RecoveryGrant,
) -> SealedCheckpoint {
  sync::seal_checkpoint_unchecked_for_tests(
    author,
    EpochKeys::generate(account, epoch, &mut OsRng),
    &CheckpointDraft {
      member_version: epoch,
      members,
      publishers,
      recoverers,
      grant: Some(grant),
      base: after,
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 0,
      provisional: &[],
      state: b"x",
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap()
}

/// Re-review of PR #10 (9c888ab): the author rule is one function, and
/// the server's publish check and every reader refuse the same candidates:
/// a real grant on another author's candidate, a grant whose evidence names
/// one enrollment twice, an author that lists itself as a kit, and a
/// grantor kept as a recipient of the new epoch's keys (but off both
/// public lists).
#[test]
#[allow(clippy::too_many_lines, reason = "one case per condition")]
fn server_and_readers_refuse_the_same_grants() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let reader = DeviceKey::generate(&mut OsRng);
  let n = DeviceKey::generate(&mut OsRng);
  let m = DeviceKey::generate(&mut OsRng);
  let (kk, kr, kn, km) = (
    kit.public_key(),
    reader.public_key(),
    n.public_key(),
    m.public_key(),
  );
  // The reader is a second kit (a recoverer that only reads).
  let e1 = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[d1.public_key(), kk, kr], &[d1.public_key()], &[kk, kr]),
    None,
    b"e1",
  );
  let anchor = e1.anchor();
  let shares = kit_pairs();
  let mut registry = Recoveries::default();
  let evidence = recover(&shares, kk, account, kn, &mut registry);
  let registry = registry.with_roles(&[kn], &[kr]);
  let grant =
    sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &evidence, &mut OsRng).unwrap();
  let refused_everywhere = |c: &SealedCheckpoint, why: &str| {
    let info = info_of(c);
    let server = anchor.check_publish(
      anchor.head(),
      &c.header,
      &info,
      &c.parts,
      &c.wraps,
      &registry,
    );
    let follow = anchor.follow(&c.header, &info, &c.parts, &c.wraps);
    let open = anchor.open(&reader, &c.header, &info, &c.parts, &c.wraps);
    assert!(server.is_err(), "server accepted: {why}");
    assert!(follow.is_err(), "follow accepted: {why}");
    assert!(open.is_err(), "open accepted: {why}");
  };
  // The genuine candidate passes everywhere.
  let genuine = publish_with(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn, kr], &[kn], &[kr]),
    Some(&grant),
    b"ok",
  );
  let info = info_of(&genuine);
  anchor
    .check_publish(
      anchor.head(),
      &genuine.header,
      &info,
      &genuine.parts,
      &genuine.wraps,
      &registry,
    )
    .unwrap();
  anchor
    .follow(&genuine.header, &info, &genuine.parts, &genuine.wraps)
    .unwrap();
  anchor
    .open(
      &reader,
      &genuine.header,
      &info,
      &genuine.parts,
      &genuine.wraps,
    )
    .unwrap();

  // N's real grant on M's candidate (G3).
  let wrong_author = unchecked(
    &m,
    account,
    2,
    anchor.head(),
    (&[km, kr], &[km], &[kr]),
    &grant,
  );
  refused_everywhere(&wrong_author, "another author");
  // Evidence that names the same A enrollment twice (G2), signed by the kit.
  let mut twice = evidence.clone();
  twice.signer = twice.user.clone();
  twice.signer_pair = twice.user_pair;
  let twice = sync::grant_unchecked_for_tests(&kit, &anchor, &twice, &mut OsRng);
  let twice_c = unchecked(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn, kr], &[kn], &[kr]),
    &twice,
  );
  refused_everywhere(&twice_c, "one enrollment twice");
  // The author lists itself as a kit (a recoverer), not a publisher (G6).
  let as_kit = unchecked(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn, kr], &[kr], &[kn]),
    &grant,
  );
  refused_everywhere(&as_kit, "author as a kit");
  // The grantor is off both public lists but still gets a wrap (G8).
  let kept = unchecked(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn, kr, kk], &[kn], &[kr]),
    &grant,
  );
  refused_everywhere(&kept, "grantor still a recipient");
  // The grantor kept as a recoverer or publisher (G7).
  let kept_listed = unchecked(
    &n,
    account,
    2,
    anchor.head(),
    (&[kn, kr, kk], &[kn], &[kr, kk]),
    &grant,
  );
  refused_everywhere(&kept_listed, "grantor still a recoverer");
  // The writer refuses all of these itself.
  for (members, publishers, recoverers) in [
    (&[kn, kr, kk][..], &[kn][..], &[kr][..]),
    (&[kn, kr][..], &[kr][..], &[kn][..]),
  ] {
    assert!(
      try_publish(
        &n,
        account,
        2,
        anchor.head(),
        (members, publishers, recoverers),
        Some(&grant),
        b"x"
      )
      .is_err()
    );
  }
}

/// Re-review of PR #10 (8077e15), (A) 2: a reader that cannot open the
/// epoch checks the wraps it fetched against the root the author signed,
/// not only against the server's `CheckpointInfo`: a wrap set with the
/// grantor's wrap removed, with the count and the claimed root changed to
/// match, does not follow.
#[test]
fn follow_checks_the_wraps_against_the_signed_root() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let outsider = DeviceKey::generate(&mut OsRng).public_key();
  let (k1, k2) = (d1.public_key(), d2.public_key());
  let anchor = TrustAnchor::first(account, k1);
  let e1 = publish(
    &d1,
    account,
    1,
    &genesis(),
    &[k1, k2, outsider],
    &[k1, k2],
    b"e1",
  );
  let info = info_of(&e1);
  anchor
    .follow(&e1.header, &info, &e1.parts, &e1.wraps)
    .unwrap();
  // Drop one recipient's wrap; the server's claimed root and count follow.
  let fewer: Vec<SyncKeyWrap> = e1
    .wraps
    .iter()
    .filter(|w| w.recipient_key.to_bytes() != outsider.to_bytes())
    .cloned()
    .collect();
  let mut claimed = info.clone();
  claimed.wrap_count = 2;
  claimed.wraps_root = Hex32::from_bytes(&rime_api::wraps_root(&fewer));
  assert!(matches!(
    anchor.follow(&e1.header, &claimed, &e1.parts, &fewer),
    Err(Error::Sync("wraps differ from the author's"))
  ));
}

/// Re-review of PR #10 (8077e15), (A) 1: the server checks the new epoch's
/// role lists against its registry (M1–M3): a candidate whose recipients
/// are right but whose roles are swapped (a kit as a publisher, a browser
/// as a recoverer), one that drops a kit that can recover, and one with an
/// extra recipient are refused; the right lists pass.
#[test]
fn the_server_checks_the_roles_against_its_registry() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let kit2 = DeviceKey::generate(&mut OsRng);
  let (k1, k2, kk, kk2) = (
    d1.public_key(),
    d2.public_key(),
    kit.public_key(),
    kit2.public_key(),
  );
  let anchor = TrustAnchor::first(account, k1);
  let registry = Recoveries::default().with_roles(&[k1, k2], &[kk, kk2]);
  let check = |c: &SealedCheckpoint| {
    anchor.check_publish(
      &genesis(),
      &c.header,
      &info_of(c),
      &c.parts,
      &c.wraps,
      &registry,
    )
  };
  let members = [k1, k2, kk, kk2];
  let right = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&members, &[k1, k2], &[kk, kk2]),
    None,
    b"ok",
  );
  check(&right).unwrap();
  // A kit listed as a publisher (P1 would let it author the next epoch).
  let kit_publishes = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&members, &[k1, k2, kk], &[kk2]),
    None,
    b"x",
  );
  assert!(matches!(
    check(&kit_publishes),
    Err(Error::Sync("the publishers are not the active browsers"))
  ));
  // A browser listed as a recoverer instead of a publisher.
  let browser_recovers = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&members, &[k1], &[k2, kk, kk2]),
    None,
    b"x",
  );
  assert!(check(&browser_recovers).is_err());
  // A kit that can recover is left out of the recoverers.
  let kit_dropped = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&members, &[k1, k2], &[kk]),
    None,
    b"x",
  );
  assert!(matches!(
    check(&kit_dropped),
    Err(Error::Sync(
      "the recoverers are not the kits that can recover"
    ))
  ));
  // A recipient the registry does not know, or one it knows left out.
  let stranger = DeviceKey::generate(&mut OsRng).public_key();
  let extra = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[k1, k2, kk, kk2, stranger], &[k1, k2], &[kk, kk2]),
    None,
    b"x",
  );
  assert!(matches!(
    check(&extra),
    Err(Error::Sync("the recipients are not the members"))
  ));
  let missing = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[k1, k2, kk], &[k1, k2], &[kk]),
    None,
    b"x",
  );
  assert!(check(&missing).is_err());
}

/// A grant is never ignored: a previous publisher that attaches a grant
/// it does not satisfy is refused, by the server and by readers.
#[test]
fn an_extra_grant_is_not_ignored() {
  let account = rand32();
  let d1 = DeviceKey::generate(&mut OsRng);
  let kit = DeviceKey::generate(&mut OsRng);
  let n = DeviceKey::generate(&mut OsRng);
  let (k1, kk, kn) = (d1.public_key(), kit.public_key(), n.public_key());
  let e1 = publish_with(
    &d1,
    account,
    1,
    &genesis(),
    (&[k1, kk], &[k1], &[kk]),
    None,
    b"e1",
  );
  let anchor = e1.anchor();
  let shares = kit_pairs();
  let mut registry = Recoveries::default();
  let evidence = recover(&shares, kk, account, kn, &mut registry);
  let grant =
    sync::grant_recovery(&kit, &anchor, own_pairs(&shares), &evidence, &mut OsRng).unwrap();
  // D1 (a previous publisher) publishes with N's grant attached.
  let with_grant = unchecked(&d1, account, 2, anchor.head(), (&[k1], &[k1], &[]), &grant);
  let info = info_of(&with_grant);
  let registry = registry.with_roles(&[k1], &[]);
  assert!(
    anchor
      .check_publish(
        anchor.head(),
        &with_grant.header,
        &info,
        &with_grant.parts,
        &with_grant.wraps,
        &registry
      )
      .is_err()
  );
  assert!(
    anchor
      .follow(
        &with_grant.header,
        &info,
        &with_grant.parts,
        &with_grant.wraps
      )
      .is_err()
  );
  // Without the grant, the same author is an ordinary publisher.
  let plain = publish(&d1, account, 2, anchor.head(), &[k1], &[k1], b"e2");
  anchor
    .check_publish(
      anchor.head(),
      &plain.header,
      &info_of(&plain),
      &plain.parts,
      &plain.wraps,
      &registry,
    )
    .unwrap();
}

/// Re-review of PR #10 (8c0fffe): the account limits fit one checkpoint.
/// 128 active browsers and 16 kits publish, pass the server's role check
/// and survive the anchor; the 129th browser (and the 17th kit) is refused
/// by the admission rule, so the member version never reaches a set that
/// no checkpoint can list; a registry beyond the limits is refused too.
#[test]
fn the_account_limits_fit_one_checkpoint() {
  assert_eq!(sync::MAX_BROWSERS, sync::MAX_PUBLISHERS);
  assert_eq!(sync::MAX_MEMBERS, sync::MAX_BROWSERS + sync::MAX_RECOVERERS);
  // Admission (the transitions are in `the_last_slot_is_one_device_s`).
  let full_set: Vec<PublicKey> = (0..sync::MAX_BROWSERS)
    .map(|_| DeviceKey::generate(&mut OsRng).public_key())
    .collect();
  let newcomer = DeviceKey::generate(&mut OsRng).public_key();
  assert!(sync::admit(sync::SlotKind::Browser, &full_set, newcomer).is_err());

  let account = rand32();
  let author = DeviceKey::generate(&mut OsRng);
  let mut browsers = vec![author.public_key()];
  browsers.extend((1..sync::MAX_BROWSERS).map(|_| DeviceKey::generate(&mut OsRng).public_key()));
  let kits: Vec<PublicKey> = (0..sync::MAX_RECOVERERS)
    .map(|_| DeviceKey::generate(&mut OsRng).public_key())
    .collect();
  let mut members = browsers.clone();
  members.extend_from_slice(&kits);
  let registry = Recoveries::default().with_roles(&browsers, &kits);
  let anchor = TrustAnchor::first(account, author.public_key());
  let full = publish_with(
    &author,
    account,
    1,
    &genesis(),
    (&members, &browsers, &kits),
    None,
    b"full",
  );
  let next = anchor
    .check_publish(
      &genesis(),
      &full.header,
      &info_of(&full),
      &full.parts,
      &full.wraps,
      &registry,
    )
    .unwrap();
  assert_eq!(next.publishers().len(), sync::MAX_BROWSERS);
  let back = TrustAnchor::from_bytes(&next.to_bytes().unwrap()).unwrap();
  assert_eq!(back, next);
  anchor
    .follow(&full.header, &info_of(&full), &full.parts, &full.wraps)
    .unwrap();

  // One browser more cannot be listed (the writer refuses) ...
  let extra = DeviceKey::generate(&mut OsRng).public_key();
  let mut too_many = browsers.clone();
  too_many.push(extra);
  let mut too_many_members = too_many.clone();
  too_many_members.extend_from_slice(&kits);
  assert!(
    try_publish(
      &author,
      account,
      1,
      &genesis(),
      (&too_many_members, &too_many, &kits),
      None,
      b"x"
    )
    .is_err()
  );
  // ... and leaving it out does not pass the server (M2), nor does a
  // registry beyond the limit: hence the admission rule above.
  let over = Recoveries::default().with_roles(&too_many, &kits);
  assert!(matches!(
    anchor.check_publish(
      &genesis(),
      &full.header,
      &info_of(&full),
      &full.parts,
      &full.wraps,
      &over
    ),
    Err(Error::Sync("the registry exceeds the account limits"))
  ));
}

/// A small model of the server's slots (U3 keeps them in its database):
/// active and reserved device keys of one kind, with the admission rule of
/// `sync::admit` at each step.
struct Slots {
  kind: sync::SlotKind,
  active: Vec<PublicKey>,
  reserved: Vec<PublicKey>,
}

impl Slots {
  fn occupied(&self) -> Vec<PublicKey> {
    let mut v = self.active.clone();
    v.extend_from_slice(&self.reserved);
    v
  }

  /// The start of one enrollment (A or B) of `key`.
  fn start(&mut self, key: PublicKey) -> crate::Result<()> {
    sync::admit(self.kind, &self.occupied(), key)?;
    if !self.reserved.contains(&key) && !self.active.contains(&key) {
      self.reserved.push(key);
    }
    Ok(())
  }

  /// T2 of `key` (after both A and B passed their storage checks).
  fn activate(&mut self, key: PublicKey) -> crate::Result<()> {
    if !self.reserved.contains(&key) {
      return Err(Error::Sync("no reservation"));
    }
    sync::admit(self.kind, &self.occupied(), key)?;
    self.reserved.retain(|k| *k != key);
    self.active.push(key);
    Ok(())
  }
}

fn keys(n: usize) -> Vec<PublicKey> {
  (0..n)
    .map(|_| DeviceKey::generate(&mut OsRng).public_key())
    .collect()
}

/// Re-review of PR #10 (44b01d2): the last slot belongs to the device that
/// reserved it, through its A and B enrollments, their retries and T2; a
/// second device asking for it meanwhile is refused. For browsers 127 → 128
/// and kits 15 → 16; one more is refused.
#[test]
fn the_last_slot_is_one_device_s() {
  for kind in [sync::SlotKind::Browser, sync::SlotKind::Kit] {
    let limit = kind.limit();
    let mut slots = Slots {
      kind,
      active: keys(limit - 1),
      reserved: Vec::new(),
    };
    let (n, m) = (keys(1)[0], keys(1)[0]);
    // N's A enrollment takes the last slot.
    slots.start(n).unwrap();
    // M asks for it meanwhile: refused (A or B alike).
    assert!(slots.start(m).is_err());
    // N's B enrollment, and a retry of A, use N's own slot.
    slots.start(n).unwrap();
    slots.start(n).unwrap();
    // T2: N becomes active; the account is at the limit.
    slots.activate(n).unwrap();
    assert_eq!(slots.active.len(), limit);
    // A retry of T2 (lost answer) does not move anything; M is still refused.
    assert!(slots.activate(n).is_err());
    assert!(slots.start(m).is_err());
    assert!(slots.activate(m).is_err());
    // One device fewer (a revocation) frees a slot for M.
    slots.active.retain(|k| *k != n);
    slots.start(m).unwrap();
    slots.activate(m).unwrap();
    assert_eq!(slots.active.len(), limit);
  }
  // A set already over the limit admits nobody, not even its own members.
  let over = keys(sync::MAX_RECOVERERS + 1);
  assert!(sync::admit(sync::SlotKind::Kit, &over, over[0]).is_err());
}

/// The count check before fetching uses an epoch's real limit: 144 wraps
/// pass, 145 are refused (the API's format limit is 1024).
#[test]
fn the_wrap_count_is_bounded_by_the_members() {
  let r = rotate(1, b"s", &[], &[]);
  let mut info = info_of(&r.sealed);
  info.wrap_count = u32::try_from(sync::MAX_MEMBERS).unwrap();
  sync::check_checkpoint_info(&info).unwrap();
  info.wrap_count += 1;
  assert!(sync::check_checkpoint_info(&info).is_err());
}
