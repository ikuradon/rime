//! The whole flow on wasm32 (browser crypto RNG through getrandom's `js`
//! backend), through the public API only. Run with
//! `wasm-pack test --node crates/rime-core`. Signatures are checked with k256's
//! BIP-340 verifier, which is independent of FROST's code path.
#![cfg(target_arch = "wasm32")]
#![allow(
  clippy::unwrap_used,
  reason = "test helpers; clippy only exempts #[test] fns"
)]

use k256::elliptic_curve::Field;
use k256::elliptic_curve::point::AffineCoordinates;
use k256::{ProjectivePoint, Scalar};
use rime_core::{
  KeyPurpose, OsRng, PairShare, PublicKey, Role, SignedEvent, UnsignedEvent, dkg, ecdh, import,
  nip04, nip44, reshare, sign, storage_check,
};
use wasm_bindgen_test::wasm_bindgen_test;

fn dkg_pair(purpose: KeyPurpose) -> (PairShare, PairShare) {
  let mut rng = OsRng;
  let ctx = dkg::DkgContext {
    account: [1; 32],
    enrollment_id: [2; 32],
    purpose,
  };
  let (d1, dr1) = dkg::part1(&ctx, Role::Device, &mut rng).unwrap();
  let (s1, sr1) = dkg::part1(&ctx, Role::Server, &mut rng).unwrap();
  let (d2, dr2) = dkg::part2(d1, &sr1).unwrap();
  let (s2, sr2) = dkg::part2(s1, &dr1).unwrap();
  let device = dkg::part3(d2, &sr2).unwrap();
  let mut enrollment = dkg::server_part3(s2, &dr2).unwrap();
  let server = check_and_activate(&mut enrollment, &device.share, &device.binding);
  (device.share, server)
}

fn sign_with(
  dev: &PairShare,
  srv: &PairShare,
  event: &UnsignedEvent,
) -> rime_core::Result<SignedEvent> {
  let (dn, dc) = sign::commit(dev, &mut OsRng);
  let (sn, sc) = sign::commit(srv, &mut OsRng);
  let ds = sign::sign_event(dev, dn, event, &dc, &sc)?;
  let ss = sign::sign_event(srv, sn, event, &dc, &sc)?;
  sign::aggregate(dev, event, &dc, &sc, &ds, &ss)
}

fn bip340_ok(signed: &SignedEvent) -> bool {
  let key = k256::schnorr::VerifyingKey::from_bytes(&signed.event.pubkey.to_bytes()).unwrap();
  let sig = k256::schnorr::Signature::try_from(signed.sig.as_slice()).unwrap();
  key.verify_raw(&signed.id, &sig).is_ok()
}

/// A registry with nothing cancelled or revoked.
struct NoRecords;

impl reshare::EnrollmentRegistry for NoRecords {
  fn status(
    &self,
    _: &reshare::EnrollmentInfo,
  ) -> Result<reshare::RegistryStatus, reshare::LookupError> {
    Ok(reshare::RegistryStatus::default())
  }
}

/// In-memory share slots keyed by pair id (`IndexedDB` in the WebApp).
struct Slots(Vec<(rime_core::PairId, rime_core::Zeroizing<Vec<u8>>)>);

impl storage_check::ShareStore for Slots {
  fn write(
    &mut self,
    pair: rime_core::PairId,
    bytes: &[u8],
  ) -> Result<(), storage_check::StoreError> {
    self.0.retain(|(p, _)| *p != pair);
    self
      .0
      .push((pair, rime_core::Zeroizing::new(bytes.to_vec())));
    Ok(())
  }
  fn read(
    &self,
    pair: rime_core::PairId,
  ) -> Result<Option<rime_core::Zeroizing<Vec<u8>>>, storage_check::StoreError> {
    Ok(
      self
        .0
        .iter()
        .find(|(p, _)| *p == pair)
        .map(|(_, b)| b.clone()),
    )
  }
}

/// Store, read back, answer the storage challenge, activate and commit.
fn check_and_activate(
  enrollment: &mut reshare::ServerEnrollment,
  device: &PairShare,
  binding: &storage_check::EnrollmentBinding,
) -> PairShare {
  let reshare::Challenge::Check(challenge) = enrollment
    .storage_challenge(&NoRecords, &mut OsRng)
    .unwrap()
  else {
    panic!("expected a pending record");
  };
  let mut store = Slots(Vec::new());
  let check =
    storage_check::store_and_respond(device, &mut store, binding, &challenge, &mut OsRng).unwrap();
  let reshare::Activation::Prepared(prepared) = enrollment.activate(&check, &NoRecords).unwrap()
  else {
    panic!("expected a pending record");
  };
  enrollment.mark_stored(*prepared).unwrap()
}

fn note(pubkey: PublicKey) -> UnsignedEvent {
  UnsignedEvent {
    pubkey,
    created_at: 1_764_000_000,
    kind: 1,
    tags: vec![],
    content: "wasm".into(),
  }
}

#[wasm_bindgen_test]
fn generate_sign_reshare_revoke() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  assert!(bip340_ok(
    &sign_with(&d1, &s1, &note(d1.public_key())).unwrap()
  ));

  let known = [d1.verifying_share(Role::Device).unwrap()];
  let mut ctx = reshare::EnrollmentContext {
    account: [1; 32],
    purpose: KeyPurpose::User,
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: [2; 32],
    new_device_key: d1.public_key(),
    known_shares: [0; 32],
  };
  ctx.known_shares = reshare::known_shares_digest(&known).unwrap();
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();

  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (mut enrollment, to_new_from_srv) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, to_new_from_srv).unwrap();
  let s2 = check_and_activate(&mut enrollment, &d2, &ctx.binding());
  assert_eq!(d2.public_key(), d1.public_key());
  assert!(bip340_ok(
    &sign_with(&d2, &s2, &note(d1.public_key())).unwrap()
  ));

  drop(s1);
  assert!(sign_with(&d1, &s2, &note(d1.public_key())).is_err());

  let kit = d2.export_secret().unwrap();
  let restored = PairShare::import_secret(&kit, KeyPurpose::User, d1.public_key()).unwrap();
  assert!(bip340_ok(
    &sign_with(&restored, &s2, &note(d1.public_key())).unwrap()
  ));
}

#[wasm_bindgen_test]
fn signer_key_signs_nip46_only() {
  let (dev, srv) = dkg_pair(KeyPurpose::Signer);
  let mut event = note(dev.public_key());
  assert!(sign_with(&dev, &srv, &event).is_err());
  event.kind = rime_core::KIND_NIP46;
  assert!(bip340_ok(&sign_with(&dev, &srv, &event).unwrap()));
}

#[wasm_bindgen_test]
fn cooperative_ecdh_and_encryption() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let peer_secret = Scalar::random(&mut OsRng);
  let peer_point = ProjectivePoint::GENERATOR * peer_secret;
  let peer = PublicKey::from_bytes(peer_point.to_affine().x().into()).unwrap();

  let partial = ecdh::server_partial(&srv, peer, &mut OsRng).unwrap();
  let partial = ecdh::Partial::from_bytes(peer, &partial.to_bytes().unwrap()).unwrap();
  let shared = ecdh::device_complete(&dev, peer, &partial).unwrap();

  // The peer's single-key ECDH against A.
  let a = k256::PublicKey::from_sec1_bytes(&[&[2u8][..], &dev.public_key().to_bytes()].concat())
    .unwrap()
    .to_projective();
  let expected: [u8; 32] = (a * peer_secret).to_affine().x().into();
  assert_eq!(shared.x_coordinate(), &expected);

  let key = nip44::ConversationKey::derive(&shared);
  let ct = nip44::encrypt_rpc(&key, "こんにちは", &mut OsRng).unwrap();
  assert_eq!(nip44::decrypt_rpc(&key, &ct).unwrap(), "こんにちは");
  let ct = nip04::encrypt(&shared, "hi", &mut OsRng).unwrap();
  assert_eq!(nip04::decrypt(&shared, &ct).unwrap(), "hi");
}

#[wasm_bindgen_test]
fn import_an_nsec_and_add_a_device() {
  // A throwaway key, odd or even y.
  let secret = Scalar::random(&mut OsRng);
  let original = ProjectivePoint::GENERATOR * secret;
  let npub: [u8; 32] = original.to_affine().x().into();
  let mut nsec = String::new();
  bech32::encode_lower_to_fmt::<bech32::Bech32, _>(
    &mut nsec,
    bech32::Hrp::parse("nsec").unwrap(),
    &secret.to_bytes(),
  )
  .unwrap();

  let imported = import::import_nsec(
    rime_core::Zeroizing::new(nsec),
    [1; 32],
    [3; 32],
    "https://rime.example",
    1_790_000_000,
    &mut OsRng,
  )
  .unwrap();
  assert_eq!(imported.device.public_key().to_bytes(), npub);
  let mut enrollment =
    import::server_accept_import(&[1; 32], &[3; 32], imported.for_server).unwrap();
  let s1 = check_and_activate(
    &mut enrollment,
    &imported.device,
    &imported.context.binding(),
  );
  let d1 = imported.device;
  assert!(bip340_ok(
    &sign_with(&d1, &s1, &note(d1.public_key())).unwrap()
  ));

  // The imported pair adds a device like any other.
  let known = [d1.verifying_share(Role::Device).unwrap()];
  let ctx = reshare::EnrollmentContext {
    account: [1; 32],
    purpose: KeyPurpose::User,
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: [4; 32],
    new_device_key: d1.public_key(),
    known_shares: reshare::known_shares_digest(&known).unwrap(),
  };
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (to_new, to_srv) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let (mut enrollment, from_srv) = reshare::server_respond(&s1, state, to_srv).unwrap();
  let d2 = reshare::new_device_finish(&ctx, to_new, from_srv).unwrap();
  let s2 = check_and_activate(&mut enrollment, &d2, &ctx.binding());
  assert!(bip340_ok(
    &sign_with(&d2, &s2, &note(d1.public_key())).unwrap()
  ));
}

#[wasm_bindgen_test]
fn device_keys_boxes_and_persisted_nonces() {
  use rime_core::wire::Wire;
  use rime_core::{channel, device_key, persist};

  // Request signature and its check.
  let key = device_key::DeviceKey::generate(&mut OsRng);
  let hex_key = device_key::key_hex(key.public_key());
  let nonce = device_key::request_nonce(&mut OsRng);
  let req = rime_api::auth::RequestToSign {
    origin: "https://rime.example",
    method: "GET",
    target: "/v1/devices",
    body: b"",
    key: &hex_key,
    ts: 1_790_000_000,
    nonce: &nonce,
  };
  let auth = key.sign_request(&req, &mut OsRng).unwrap();
  let who =
    device_key::verify_request(&auth, "https://rime.example", "GET", "/v1/devices", b"").unwrap();
  assert_eq!(who, key.public_key());
  let stored = key.export_secret();
  let back = device_key::DeviceKey::import_secret(&stored).unwrap();
  assert_eq!(back.public_key(), key.public_key());

  // A box between two device keys.
  let other = device_key::DeviceKey::generate(&mut OsRng);
  let secret = channel::PairingSecret::generate(&mut OsRng);
  let sealed = channel::seal(
    &key,
    other.public_key(),
    &secret,
    &[9; 32],
    b"hi",
    &mut OsRng,
  )
  .unwrap();
  assert_eq!(
    channel::open(&other, &sealed, &secret, &[9; 32])
      .unwrap()
      .as_slice(),
    b"hi"
  );

  // A DKG whose server record is persisted without its nonce.
  let ctx = dkg::DkgContext {
    account: [5; 32],
    enrollment_id: [6; 32],
    purpose: KeyPurpose::User,
  };
  let (d1, dr1) = dkg::part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let (s1, sr1) = dkg::part1(&ctx, Role::Server, &mut OsRng).unwrap();
  let (d2, dr2) = dkg::part2(
    d1,
    &dkg::Round1Package::from_bytes(&sr1.to_bytes().unwrap()).unwrap(),
  )
  .unwrap();
  let (s2, sr2) = dkg::part2(s1, &dr1).unwrap();
  let device = dkg::part3(d2, &sr2).unwrap();
  let mut record = dkg::server_part3(s2, &dr2).unwrap();
  let reshare::IssuedChallenge::Check { challenge, nonce } = record
    .issue_storage_challenge(&NoRecords, [7; 32], &mut OsRng)
    .unwrap()
  else {
    panic!("pending");
  };
  let mut record = reshare::ServerEnrollment::from_bytes(&record.to_bytes().unwrap()).unwrap();
  let mut store = Slots(Vec::new());
  let check = storage_check::store_and_respond(
    &device.share,
    &mut store,
    &device.binding,
    &challenge,
    &mut OsRng,
  )
  .unwrap();
  let consumed = persist::PersistedCheckNonce::open(nonce.as_bytes(), &[6; 32], &[7; 32]).unwrap();
  let reshare::Activation::Prepared(prepared) =
    record.activate_with(&check, consumed, &NoRecords).unwrap()
  else {
    panic!("pending");
  };
  let server = record.mark_stored(*prepared).unwrap();

  // A's signature from the id only, checked by the device.
  let event = note(device.share.public_key());
  let (stored, sc) = persist::commit_for_job(&server, [5; 32], [8; 32], 1, &mut OsRng).unwrap();
  let (dn, dc) = sign::commit(&device.share, &mut OsRng);
  let ds = sign::sign_event(&device.share, dn, &event, &dc, &sc).unwrap();
  let binding = persist::SignNonceBinding {
    account: [5; 32],
    pair: server.pair_id(),
    purpose: KeyPurpose::User,
    job_id: [8; 32],
    fence: 1,
  };
  let opened = persist::PersistedSignNonce::open(stored.as_bytes(), &binding).unwrap();
  let ss = sign::sign_event_id(&server, opened, &event.id(), &dc, &sc).unwrap();
  let sig = sign::aggregate_id(&server, &event.id(), &dc, &sc, &ds, &ss).unwrap();
  let signed =
    rime_core::verify_signature(&event, device.share.public_key(), event.id(), sig).unwrap();
  assert!(bip340_ok(&signed));
}

#[wasm_bindgen_test]
#[allow(clippy::too_many_lines, reason = "one flow, step by step")]
fn permission_log_and_takeover_proof() {
  use rime_core::wire::Wire;
  use rime_core::{device_key::DeviceKey, sync};

  let account = [4; 32];
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let base = rime_api::SyncHead {
    seq: 0,
    hash: rime_api::Hex32::from_bytes(&[0; 32]),
  };
  let keys = sync::EpochKeys::generate(account, 1, &mut OsRng);
  // The window's tags, made with the new epoch's keys.
  let tags = [
    keys.request_tag(d1.public_key(), "r1"),
    keys.secret_tag(b"s"),
  ];
  let sealed = sync::seal_checkpoint(
    &d1,
    keys,
    &sync::CheckpointDraft {
      member_version: 1,
      members: &[d1.public_key(), d2.public_key()],
      publishers: &[d1.public_key(), d2.public_key()],
      recoverers: &[],
      grant: None,
      base: &base,
      candidate: sync::new_candidate(&mut OsRng),
      created_at: 0,
      provisional: &[],
      state: b"state",
      carried_tags: &tags,
    },
    &mut OsRng,
  )
  .unwrap();
  let publish = sealed.publish([5; 32]);
  let info = rime_api::CheckpointInfo {
    epoch: publish.epoch,
    member_version: publish.member_version,
    base: publish.base,
    candidate: publish.candidate,
    part_count: publish.part_count,
    wrap_count: publish.wrap_count,
    wraps_root: publish.wraps_root,
  };
  let opened = sync::open_checkpoint(
    &d2,
    &account,
    &sealed.header,
    &info,
    &sealed.parts,
    &sealed.wraps,
    &sync::CheckpointTrust {
      authors: &[d1.public_key()],
      recoverers: &[],
      known_head: Some(&base),
    },
  )
  .unwrap();
  assert_eq!(opened.body.state.as_slice(), b"state");
  // The reader makes the same tags from the same inputs with its keys.
  assert_eq!(
    opened.carried_tags,
    [
      opened.keys.request_tag(d1.public_key(), "r1"),
      opened.keys.secret_tag(b"s")
    ]
  );
  let record = sync::seal_record(
    &d2,
    &opened.keys,
    &sync::RecordDraft {
      after: &opened.head,
      created_at: 1,
      unique_tags: vec![opened.keys.request_tag(d1.public_key(), "r")],
      plaintext: b"logout C",
    },
    &mut OsRng,
  )
  .unwrap();
  sync::verify_header(&record.header).unwrap();
  let read = sync::open_record(&sealed.keys, &opened.head, &opened.body.members, &record).unwrap();
  assert_eq!(read.plaintext.as_slice(), b"logout C");

  // The takeover proof.
  let secret = Scalar::random(&mut OsRng);
  let mut nsec = String::new();
  bech32::encode_lower_to_fmt::<bech32::Bech32, _>(
    &mut nsec,
    bech32::Hrp::parse("nsec").unwrap(),
    &secret.to_bytes(),
  )
  .unwrap();
  let imported = import::import_nsec(
    rime_core::Zeroizing::new(nsec),
    [1; 32],
    [3; 32],
    "https://rime.example",
    100,
    &mut OsRng,
  )
  .unwrap();
  let proof = import::TakeoverProof::from_bytes(&imported.takeover.to_bytes().unwrap()).unwrap();
  proof
    .verify("https://rime.example", &imported.context, 100, 99)
    .unwrap();
  assert!(
    proof
      .verify("https://rime.example", &imported.context, 100, 101)
      .is_err()
  );
}
