//! Epoch publishing: the largest allowed requests fit the body limit, and
//! the part / wrap digests are fixed by shared vectors
//! (`packages/api-types/vectors/epoch-digests.json`, recomputed on its own by
//! `packages/api-types/test/epoch.test.ts`).
//!
//! Regenerate: `cargo test -p rime-api --test epoch -- --ignored write_epoch_vectors`.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "test")]

use std::fs;
use std::path::PathBuf;

use rime_api::{
  B64, CheckpointError, CheckpointInfo, EpochPart, EpochWraps, Hex, Hex32, Hex64, MAX_BODY_BYTES,
  MAX_EPOCH_PART_BYTES, MAX_EPOCH_PART_TAGS, MAX_EPOCH_WRAPS_PER_REQUEST, MAX_WRAP_SEALED_BYTES,
  PublishEpoch, SyncEntry, SyncHead, SyncKeyWrap, SyncRecord, SyncRecordHeader, SyncRecords,
  part_digest, parts_root, verify_checkpoint, wrap_digest, wraps_root,
};
use serde_json::{Value, json};

fn path() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    .join("../../packages/api-types/vectors/epoch-digests.json")
}

fn hex(bytes: &[u8]) -> String {
  use std::fmt::Write as _;
  bytes.iter().fold(String::new(), |mut s, b| {
    let _ = write!(s, "{b:02x}");
    s
  })
}

/// Canonical unpadded base64url of `n` zero bytes.
fn zeros_b64(n: usize) -> B64 {
  B64::try_from("A".repeat(n.div_ceil(3) * 4 - (3 - n % 3) % 3)).unwrap()
}

fn h32(b: u8) -> Hex32 {
  Hex::from_bytes(&[b; 32])
}

fn base() -> SyncHead {
  SyncHead {
    seq: u64::MAX,
    hash: h32(0xff),
  }
}

fn max_part() -> EpochPart {
  EpochPart {
    epoch: u64::MAX,
    member_version: u64::MAX,
    base: base(),
    candidate: h32(0xff),
    index: u32::MAX,
    total: u32::MAX,
    data: zeros_b64(MAX_EPOCH_PART_BYTES),
    unique_tags: vec![h32(0xff); MAX_EPOCH_PART_TAGS],
  }
}

fn max_wrap(i: u8) -> SyncKeyWrap {
  SyncKeyWrap {
    epoch: u64::MAX,
    recipient_key: h32(i),
    sender_key: h32(0xff),
    sealed: zeros_b64(MAX_WRAP_SEALED_BYTES),
  }
}

fn header() -> SyncRecordHeader {
  SyncRecordHeader {
    account_id: h32(0xff),
    seq: u64::MAX,
    prev_hash: h32(0xff),
    author_key: h32(0xff),
    created_at: u64::MAX,
    epoch: u64::MAX,
    unique_tags: vec![],
    ciphertext_hash: h32(0xff),
    rules_id: None,
    sig: Hex64::from_bytes(&[0xff; 64]),
  }
}

/// The largest part, wrap batch and publish request, as compact JSON, fit
/// the body limit (the limit applies to the bytes on the wire).
#[test]
fn the_largest_requests_fit_the_body_limit() {
  let part = serde_json::to_vec(&max_part()).unwrap();
  let wraps = serde_json::to_vec(&EpochWraps {
    epoch: u64::MAX,
    member_version: u64::MAX,
    base: base(),
    candidate: h32(0xff),
    wraps: (0..u8::try_from(MAX_EPOCH_WRAPS_PER_REQUEST).unwrap())
      .map(max_wrap)
      .collect(),
  })
  .unwrap();
  let publish = serde_json::to_vec(&PublishEpoch {
    op_id: h32(0xff),
    epoch: u64::MAX,
    member_version: u64::MAX,
    base: base(),
    candidate: h32(0xff),
    part_count: u32::MAX,
    parts_root: h32(0xff),
    wrap_count: u32::MAX,
    wraps_root: h32(0xff),
    checkpoint: header(),
  })
  .unwrap();
  for (name, len) in [
    ("part", part.len()),
    ("wraps", wraps.len()),
    ("publish", publish.len()),
  ] {
    assert!(len <= MAX_BODY_BYTES, "{name}: {len} bytes");
  }
  // The publish request does not grow with the number of parts or wraps.
  assert!(publish.len() < 2048);
}

/// A part with the same data but other tags is another part.
#[test]
fn tags_are_part_of_the_digest() {
  let a = vector_parts()[0].clone();
  let mut b = a.clone();
  b.unique_tags.push(h32(9));
  assert_ne!(part_digest(&a), part_digest(&b));
}

fn vector_parts() -> Vec<EpochPart> {
  let mut parts = Vec::new();
  for (index, tags) in [(0u32, vec![h32(1), h32(2)]), (1, vec![])] {
    parts.push(EpochPart {
      epoch: 3,
      member_version: 7,
      base: SyncHead {
        seq: 18,
        hash: h32(0x44),
      },
      candidate: h32(0x55),
      index,
      total: 2,
      data: B64::try_from(["AQID", "BAUG"][index as usize].to_owned()).unwrap(),
      unique_tags: tags,
    });
  }
  parts
}

fn vector_wraps() -> Vec<SyncKeyWrap> {
  // Deliberately not in recipient order.
  [0x33u8, 0x11]
    .into_iter()
    .map(|r| SyncKeyWrap {
      epoch: 3,
      recipient_key: h32(r),
      sender_key: h32(0x22),
      sealed: B64::try_from("AQID".to_owned()).unwrap(),
    })
    .collect()
}

fn error_name(e: CheckpointError) -> &'static str {
  match e {
    CheckpointError::Header => "header",
    CheckpointError::PartCount => "part_count",
    CheckpointError::PartContext => "part_context",
    CheckpointError::Root => "root",
  }
}

/// What a device that did not publish reads back: a log page with an
/// ordinary record and the checkpoint, the checkpoint's info, its parts and
/// wraps as fetched.
fn read_back() -> (SyncRecords, SyncRecordHeader, CheckpointInfo) {
  let parts = vector_parts();
  let digests: Vec<[u8; 32]> = parts.iter().map(part_digest).collect();
  let base = parts[0].base.clone();
  let mut record_header = header();
  record_header.seq = base.seq;
  record_header.epoch = 2;
  let ordinary = SyncRecord {
    header: record_header,
    ciphertext: B64::try_from("AQID".to_owned()).unwrap(),
  };
  let checkpoint_header = SyncRecordHeader {
    account_id: h32(0x66),
    seq: base.seq + 1,
    prev_hash: base.hash.clone(),
    author_key: h32(0x22),
    created_at: 1_790_000_000,
    epoch: 3,
    unique_tags: vec![],
    ciphertext_hash: Hex::from_bytes(&parts_root(&digests)),
    rules_id: None,
    sig: Hex64::from_bytes(&[0x77; 64]),
  };
  let info = CheckpointInfo {
    epoch: 3,
    member_version: 7,
    base: base.clone(),
    candidate: h32(0x55),
    part_count: 2,
    wrap_count: 2,
    wraps_root: Hex::from_bytes(&wraps_root(&vector_wraps())),
  };
  let page = SyncRecords {
    records: vec![
      SyncEntry::Record { record: ordinary },
      SyncEntry::Checkpoint {
        header: checkpoint_header.clone(),
        checkpoint: info.clone(),
      },
    ],
    head: SyncHead {
      seq: base.seq + 1,
      hash: h32(0x88),
    },
  };
  (page, checkpoint_header, info)
}

/// Fetched parts that a reader must refuse, and why.
fn bad_reads() -> Vec<(&'static str, Vec<EpochPart>)> {
  let good = vector_parts();
  let mut tag_changed = good.clone();
  tag_changed[0].unique_tags[1] = h32(9);
  let mut data_changed = good.clone();
  data_changed[1].data = B64::try_from("BAUH".to_owned()).unwrap();
  let mut wrong_index = good.clone();
  wrong_index[1].index = 5;
  let mut other_candidate = good.clone();
  other_candidate[1].candidate = h32(0x56);
  vec![
    ("a part missing", good[..1].to_vec()),
    ("reordered", vec![good[1].clone(), good[0].clone()]),
    ("tag changed", tag_changed),
    ("data changed", data_changed),
    ("index out of range", wrong_index),
    ("part of another candidate", other_candidate),
  ]
}

fn build() -> Value {
  let parts = vector_parts();
  let digests: Vec<[u8; 32]> = parts.iter().map(part_digest).collect();
  let wraps = vector_wraps();
  let (page, header, info) = read_back();
  let bad: Vec<Value> = bad_reads()
    .into_iter()
    .map(|(name, parts)| {
      let error = verify_checkpoint(&header, &info, &parts).unwrap_err();
      json!({ "name": name, "parts": parts, "error": error_name(error) })
    })
    .collect();
  json!({
    "read": {
      "page": page,
      "parts": parts,
      "wraps": wraps,
      "bad": bad,
    },
    "parts": parts.iter().zip(&digests).map(|(p, d)| json!({ "part": p, "digest": hex(d) })).collect::<Vec<_>>(),
    "parts_root": hex(&parts_root(&digests)),
    "wraps": wraps.iter().map(|w| json!({ "wrap": w, "digest": hex(&wrap_digest(w)) })).collect::<Vec<_>>(),
    "wraps_root": hex(&wraps_root(&wraps)),
    "limits": {
      "max_body_bytes": MAX_BODY_BYTES,
      "max_epoch_part_bytes": MAX_EPOCH_PART_BYTES,
      "max_epoch_part_tags": MAX_EPOCH_PART_TAGS,
      "max_epoch_wraps_per_request": MAX_EPOCH_WRAPS_PER_REQUEST,
      "max_wrap_sealed_bytes": MAX_WRAP_SEALED_BYTES,
    },
  })
}

#[test]
#[ignore = "writes the vector file"]
fn write_epoch_vectors() {
  let text = serde_json::to_string_pretty(&build()).unwrap();
  fs::write(path(), format!("{text}\n")).unwrap();
}

#[test]
fn vectors_match() {
  let file: Value = serde_json::from_str(&fs::read_to_string(path()).unwrap()).unwrap();
  assert_eq!(
    file,
    build(),
    "regenerate with write_epoch_vectors and review the diff"
  );
}

/// A device that did not publish verifies the checkpoint from the read
/// responses alone, and refuses every altered set of parts.
#[test]
fn a_reader_verifies_a_published_checkpoint() {
  let file: Value = serde_json::from_str(&fs::read_to_string(path()).unwrap()).unwrap();
  let page: SyncRecords = serde_json::from_value(file["read"]["page"].clone()).unwrap();
  let parts: Vec<EpochPart> = serde_json::from_value(file["read"]["parts"].clone()).unwrap();
  let wraps: Vec<SyncKeyWrap> = serde_json::from_value(file["read"]["wraps"].clone()).unwrap();
  let SyncEntry::Checkpoint { header, checkpoint } = &page.records[1] else {
    panic!("second entry is the checkpoint");
  };
  assert_eq!(verify_checkpoint(header, checkpoint, &parts), Ok(()));
  assert_eq!(wraps_root(&wraps), checkpoint.wraps_root.to_bytes());
  for bad in file["read"]["bad"].as_array().unwrap() {
    let parts: Vec<EpochPart> = serde_json::from_value(bad["parts"].clone()).unwrap();
    let error = verify_checkpoint(header, checkpoint, &parts).unwrap_err();
    assert_eq!(
      error_name(error),
      bad["error"].as_str().unwrap(),
      "{}",
      bad["name"]
    );
  }
  // The ordinary record's hash is over its ciphertext, not a parts root.
  let SyncEntry::Record { record } = &page.records[0] else {
    panic!("first entry is a record");
  };
  assert_ne!(record.header.ciphertext_hash, header.ciphertext_hash);
}
