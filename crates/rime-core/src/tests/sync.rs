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
use crate::device_key::{self, DeviceKey};
use crate::share::PublicKey;
use crate::sync::{
  self, CheckpointDraft, EpochKeys, OpenedCheckpoint, Provisional, RecordDraft, SealedCheckpoint,
};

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
    account,
    7,
    &CheckpointDraft {
      member_version: 12,
      members: &keys,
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
  sync::open_checkpoint(reader, &r.account, &r.sealed.header, info, parts, wraps)
}

#[test]
fn every_member_opens_the_checkpoint_from_the_read_api() {
  let tags: Vec<[u8; 32]> = (0..300).map(|_| rand32()).collect();
  let state = vec![0x5a; 3 * MAX_EPOCH_PART_BYTES + 17];
  let provisional = [Provisional {
    origin_seq: 40,
    job_id: [9; 32],
    content: b"connect provisional".to_vec(),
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
      &s.wraps
    )
    .is_err()
  );
  // Another account.
  assert!(sync::open_checkpoint(reader, &rand32(), &s.header, &info, &s.parts, &s.wraps).is_err());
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
    rand32(),
    2,
    &CheckpointDraft {
      member_version: 1,
      members: &[other],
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
          content: client.as_bytes().to_vec(),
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
      let client = String::from_utf8(p.content.clone()).unwrap();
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
    account,
    2,
    &CheckpointDraft {
      member_version: 2,
      members: &[d1.public_key(), d3.public_key()],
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
  let opened = sync::open_checkpoint(
    &d3,
    &account,
    &sealed.header,
    &info,
    &sealed.parts,
    &sealed.wraps,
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
