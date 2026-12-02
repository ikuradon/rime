//! Fixed native-generated vectors consumed by the web client's WASM test.
//! All keys and nonces here are deliberately public test data.

use super::*;
use rime_api::SyncEntry;
use serde_json::{Value, json};

const ACCOUNT: [u8; 32] = [0x31; 32];
const SECRET: [u8; 32] = [0x42; 32];
const PATH: &str = concat!(
  env!("CARGO_MANIFEST_DIR"),
  "/src/tests/sync-open-vector.json"
);

/// Each fill uses distinct blocks, reproducible for the fixed vector only.
struct VectorRng(u64);

impl RngCore for VectorRng {
  fn next_u32(&mut self) -> u32 {
    rand_core::impls::next_u32_via_fill(self)
  }

  fn next_u64(&mut self) -> u64 {
    rand_core::impls::next_u64_via_fill(self)
  }

  fn fill_bytes(&mut self, dest: &mut [u8]) {
    for block in dest.chunks_mut(32) {
      let digest = Sha256::digest(self.0.to_be_bytes());
      block.copy_from_slice(&digest[..block.len()]);
      self.0 += 1;
    }
  }

  fn try_fill_bytes(&mut self, dest: &mut [u8]) -> std::result::Result<(), rand_core::Error> {
    self.fill_bytes(dest);
    Ok(())
  }
}

impl CryptoRng for VectorRng {}

#[derive(serde::Deserialize)]
struct Pieces {
  header: SyncRecordHeader,
  info: CheckpointInfo,
  parts: Vec<EpochPart>,
  wraps: Vec<SyncKeyWrap>,
}

impl Pieces {
  fn from_sealed(sealed: &SealedCheckpoint) -> Self {
    let publish = sealed.publish([0x56; 32]);
    Self {
      info: CheckpointInfo {
        epoch: publish.epoch,
        member_version: publish.member_version,
        base: publish.base,
        candidate: publish.candidate,
        part_count: publish.part_count,
        wrap_count: publish.wrap_count,
        wraps_root: publish.wraps_root,
      },
      header: publish.checkpoint,
      parts: sealed.parts.clone(),
      wraps: sealed.wraps.clone(),
    }
  }

  fn wire(&self) -> Value {
    json!({
      "page": {
        "head": head_of(&self.header),
        "records": [SyncEntry::Checkpoint {
          header: self.header.clone(),
          checkpoint: self.info.clone(),
        }],
      },
      "parts": self.parts,
      "wraps": self.wraps,
    })
  }

  fn open(&self, anchor: &TrustAnchor, author: &DeviceKey) -> Result<OpenedCheckpoint> {
    anchor.open(author, &self.header, &self.info, &self.parts, &self.wraps)
  }

  fn follow(&self, anchor: &TrustAnchor) -> Result<TrustAnchor> {
    anchor.follow(&self.header, &self.info, &self.parts, &self.wraps)
  }
}

fn checkpoint(
  author: &DeviceKey,
  base: &TrustAnchor,
  epoch: u64,
  state: &[u8],
  rng: &mut VectorRng,
) -> Result<SealedCheckpoint> {
  let author_key = author.public_key();
  seal_checkpoint(
    author,
    EpochKeys::generate(ACCOUNT, epoch, rng),
    &CheckpointDraft {
      member_version: epoch,
      members: &[author_key],
      publishers: &[author_key],
      recoverers: &[],
      base: base.head(),
      candidate: new_candidate(rng),
      created_at: epoch,
      carried_tags: &[],
      provisional: &[],
      state,
      grant: None,
    },
    rng,
  )
}

fn replace_body(
  writer: &DeviceKey,
  original: &SealedCheckpoint,
  edit: impl FnOnce(&mut CheckpointBody),
  rng: &mut VectorRng,
) -> Result<Pieces> {
  let mut pieces = Pieces::from_sealed(original);
  assert_eq!(pieces.parts.len(), 1);
  let data = from_b64(&pieces.parts[0].data, MAX_EPOCH_PART_BYTES)?;
  let mut public = Reader::open(&data, Kind::CheckpointData, max_checkpoint_ciphertext())?;
  read_public(&mut public, &ACCOUNT, &pieces.info)?;
  let sealed_at = data.len() - public.remaining();
  let key = original.keys.derived(
    b"rime/sync/v1/checkpoint",
    &[&checkpoint_place(
      writer.public_key(),
      pieces.header.seq,
      &pieces.info.candidate.to_bytes(),
    )],
  )?;

  let plaintext = nip44::open_raw(&key, &data[sealed_at..])?;
  let mut body = read_body(&plaintext)?;
  edit(&mut body);
  // Keep the original public wraps root and fetched wraps. Authenticate the
  // edited private body, then sign the newly computed root of the parts.
  let len = body_len(body.members.len(), &body.provisional, body.state.len(), 0)?;
  let mut encoded = Writer::new(Kind::CheckpointBody, len);
  write_body(
    &mut encoded,
    &body.wraps_root,
    body.member_version,
    &body.members,
    &body.provisional,
    &body.state,
    0,
  )?;
  let nonce = new_candidate(rng);
  let ciphertext = nip44::seal_raw(&key, &encoded.finish(), &nonce)?;
  let mut complete = data[..sealed_at].to_vec();
  complete.extend_from_slice(&ciphertext);
  pieces.parts[0].data = to_b64(&complete)?;
  pieces.header.ciphertext_hash = Hex32::from_bytes(&parts_root(&[part_digest(&pieces.parts[0])]));
  sign_header(writer, &mut pieces.header, rng)?;
  Ok(pieces)
}

#[test]
fn encrypted_checkpoint_mismatch_vector_reaches_the_body_check() {
  let rng = &mut VectorRng(0);
  let author = DeviceKey::generate(rng);
  let stranger = DeviceKey::generate(rng).public_key();
  let start = TrustAnchor::first(ACCOUNT, author.public_key());
  let client = stranger.to_hex();
  let first_state = json!({
    "version": 2,
    "clients": [[client, {
      "connected": true,
      "connectionSeq": 0,
      "blocked": false,
      "blockSeq": 0,
      "permissionSeq": 0,
      "permissions": { "methods": ["sign_event"], "kinds": [{ "from": 1, "to": 1 }] },
    }]],
    "requests": [],
    "secrets": [hex::encode(SECRET)],
  });
  let first = checkpoint(
    &author,
    &start,
    1,
    &serde_json::to_vec(&first_state).unwrap(),
    rng,
  )
  .unwrap();
  let anchor = first.anchor();
  let next_state = json!({ "version": 2, "clients": [], "requests": [], "secrets": [] });
  let next = checkpoint(
    &author,
    &anchor,
    2,
    &serde_json::to_vec(&next_state).unwrap(),
    rng,
  )
  .unwrap();
  let bad_root = replace_body(&author, &next, |body| body.wraps_root = [0x99; 32], rng).unwrap();
  let bad_members = replace_body(
    &author,
    &next,
    |body| {
      body.members.push(stranger);
      body.members.sort_by_key(|key| key.to_bytes());
    },
    rng,
  )
  .unwrap();
  for pieces in [&bad_root, &bad_members] {
    // Public wraps root, parts root, authority and signature all pass, but
    // the reader who can actually decrypt stops at the body comparison.
    assert_eq!(
      pieces.follow(&anchor).unwrap().head(),
      &head_of(&pieces.header)
    );
    assert!(matches!(
      pieces.open(&anchor, &author),
      Err(Error::Sync(
        "the author's members differ from the fetched wraps"
      ))
    ));
  }
  let good = Pieces::from_sealed(&next);
  assert!(good.open(&anchor, &author).is_ok());
  let vector = json!({
    "deviceKey": hex::encode(author.export_secret().as_slice()),
    "accountId": hex::encode(ACCOUNT),
    "anchor": hex::encode(start.to_bytes().unwrap().as_slice()),
    "initialSecret": hex::encode(SECRET),
    "client": client,
    "initial": Pieces::from_sealed(&first).wire(),
    "valid": good.wire(),
    "badRoot": bad_root.wire(),
    "badMembers": bad_members.wire(),
  });
  // To regenerate, set RIME_UPDATE_SYNC_OPEN_VECTOR=1 and run this test.
  if std::env::var_os("RIME_UPDATE_SYNC_OPEN_VECTOR").is_some() {
    std::fs::write(PATH, serde_json::to_string_pretty(&vector).unwrap() + "\n").unwrap();
  } else {
    let saved: Value = serde_json::from_str(include_str!("sync-open-vector.json")).unwrap();
    assert_eq!(saved, vector);
  }
}

#[path = "sync_repair_vector.rs"]
mod repair_vector;
