#![allow(clippy::unwrap_used, reason = "test setup and assertions")]

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use js_sys::{Array, Function, JsString, Reflect, Uint8Array};
use rand_core::OsRng;
use rime_api::{Hex32, NewDeviceBundle, auth};
use rime_core::{PairShare, Role, UnsignedEvent, device, server, wire::Wire};
use serde_json::{Value, json};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use wasm_bindgen_test::wasm_bindgen_test;

use super::enrollment::{Binding, DeviceShare, DkgSession, import_nsec, store_and_respond};
use super::jobs::{self, SigningRound};
use super::pairing::{self, DeviceKey, PairingResult, PairingSession};
use super::sync;
use super::{Purpose, decode, encode, json_in, json_out, key, parse_hex};

const ORIGIN: &str = "https://rime.example";
const EXPIRES: u64 = 1_790_000_900;

fn hex(data: &[u8; 32]) -> String {
  Hex32::from_bytes(data).into()
}

fn data(bytes: &[u8]) -> Uint8Array {
  Uint8Array::from(bytes)
}

struct EmptyRegistry;

impl server::EnrollmentRegistry for EmptyRegistry {
  fn status(
    &self,
    _: &server::EnrollmentInfo,
  ) -> Result<server::RegistryStatus, server::LookupError> {
    Ok(server::RegistryStatus::default())
  }
}

async fn activate(
  mut pending: server::ServerEnrollment,
  share: &DeviceShare,
  binding: &Binding,
) -> PairShare {
  let server::Challenge::Check(challenge) = pending
    .storage_challenge(&EmptyRegistry, &mut OsRng)
    .unwrap()
  else {
    panic!("challenge unavailable");
  };
  let challenge = encode(&*challenge).unwrap();
  let wrong_store =
    Function::new_no_args("return { async write() {}, async read() { return null; } };")
      .call0(&JsValue::UNDEFINED)
      .unwrap();
  assert!(
    JsFuture::from(store_and_respond(
      share,
      wrong_store.unchecked_into(),
      binding,
      &challenge,
    ))
    .await
    .is_err()
  );

  let store = Function::new_no_args(
    r"
    const slots = new Map();
    return {
      async write(id, bytes) { slots.set(id, bytes.slice()); },
      async read(id) { return slots.get(id)?.slice() ?? null; },
    };
  ",
  )
  .call0(&JsValue::UNDEFINED)
  .unwrap();
  let answer = JsFuture::from(store_and_respond(
    share,
    store.unchecked_into(),
    binding,
    &challenge,
  ))
  .await
  .unwrap();
  let answer = decode(&answer.unchecked_into()).unwrap();
  let server::Activation::Prepared(prepared) = pending.activate(&answer, &EmptyRegistry).unwrap()
  else {
    panic!("activation was not prepared")
  };
  pending.mark_stored(*prepared).unwrap()
}

fn pending_dkg(purpose: Purpose) -> (DeviceShare, Binding, server::ServerEnrollment) {
  let context = device::DkgContext {
    account: [1; 32],
    enrollment_id: [2; 32],
    purpose: purpose.core().unwrap(),
  };
  let mut dkg = DkgSession::start(
    purpose,
    &hex(&context.account),
    &hex(&context.enrollment_id),
  )
  .unwrap();
  let (s1, sr1) = server::dkg_part1(&context, Role::Server, &mut OsRng).unwrap();
  let dr1 = decode(&dkg.round1().unwrap()).unwrap();
  let dr2 = decode(&dkg.round2(&encode(&sr1).unwrap()).unwrap()).unwrap();
  assert!(dkg.round2(&encode(&sr1).unwrap()).is_err());
  let (s2, sr2) = server::dkg_part2(s1, &dr1).unwrap();
  let dev = dkg.finish(&encode(&sr2).unwrap()).unwrap();
  let srv = server::dkg_part3(s2, &dr2).unwrap();
  let share = dev.share();
  assert_eq!(
    DeviceShare::open(&share.export().unwrap(), purpose, &share.public_key())
      .unwrap()
      .pair_id(),
    share.pair_id(),
  );
  (share, dev.binding(), srv)
}

async fn dkg(purpose: Purpose) -> (DeviceShare, PairShare) {
  let (share, binding, pending) = pending_dkg(purpose);
  let server = activate(pending, &share, &binding).await;
  (share, server)
}

#[wasm_bindgen_test]
async fn malformed_share_stores_reject() {
  let (share, binding, mut pending) = pending_dkg(Purpose::User);
  let server::Challenge::Check(challenge) = pending
    .storage_challenge(&EmptyRegistry, &mut OsRng)
    .unwrap()
  else {
    panic!("challenge unavailable");
  };
  let challenge = encode(&*challenge).unwrap();
  let outcome = Function::new_with_args(
    "answer",
    r"return new Promise(resolve => {
      const timer = setTimeout(() => resolve('timed out'), 1000);
      answer.then(
        () => { clearTimeout(timer); resolve('fulfilled'); },
        () => { clearTimeout(timer); resolve('rejected'); },
      );
    });",
  );

  for (phase, cases) in [
    (
      "read",
      &[
        "return null;",
        "throw new Error();",
        "return Promise.reject(new Error());",
        "return Promise.resolve(undefined);",
        "return Promise.resolve('bytes');",
        "return Promise.resolve(new Uint8Array(4097));",
        "return { get then() { throw new Error(); } };",
      ][..],
    ),
    (
      "write",
      &[
        "",
        "return 1;",
        "throw new Error();",
        "return Promise.reject(new Error());",
        "return Promise.resolve(1);",
        "const p = Promise.resolve(); Object.defineProperty(p, 'constructor', { get() { throw new Error(); } }); return p;",
      ][..],
    ),
  ] {
    for code in cases {
      let store = Function::new_with_args(
        "phase, method",
        r"return { read: async () => null, write: async () => {}, [phase]: method };",
      )
      .call2(
        &JsValue::UNDEFINED,
        &JsValue::from_str(phase),
        &Function::new_no_args(code),
      )
      .unwrap();
      let answer = store_and_respond(&share, store.unchecked_into(), &binding, &challenge);
      let result = outcome.call1(&JsValue::UNDEFINED, &answer).unwrap();
      let result = JsFuture::from(result.unchecked_into::<js_sys::Promise>())
        .await
        .unwrap()
        .as_string()
        .unwrap();
      assert_eq!(result, "rejected", "{phase}: {code}");
    }
  }
}

#[wasm_bindgen_test]
async fn dkg_storage_sign_and_ecdh() {
  let (share, server) = dkg(Purpose::User).await;
  let round = &mut SigningRound::commit(&share);
  let (server_nonce, server_commitment) = rime_core::sign::commit(&server, &mut OsRng);
  let server_bytes = encode(&server_commitment).unwrap();
  let commitment = decode(&round.commitment().unwrap()).unwrap();
  let pubkey = share.public_key();
  let event_json = json!({
    "pubkey": pubkey, "created_at": 42, "kind": 1, "tags": [], "content": "rime"
  });
  let event = json_out(&event_json).unwrap();
  let core_event = UnsignedEvent {
    pubkey: key(&pubkey).unwrap(),
    created_at: 42,
    kind: 1,
    tags: vec![],
    content: "rime".into(),
  };
  let device_sig = round.sign_event(&event, &server_bytes).unwrap();
  assert!(round.sign_event(&event, &server_bytes).is_err());
  let server_sig = server::sign_event(
    &server,
    server_nonce,
    &core_event,
    &commitment,
    &server_commitment,
  )
  .unwrap();
  let signed = round
    .aggregate_event(
      &event,
      &server_bytes,
      &device_sig,
      &encode(&server_sig).unwrap(),
    )
    .unwrap();
  let signed: rime_api::NostrEvent = json_in(signed.as_ref()).unwrap();
  assert!(jobs::verify_signature(&event, &pubkey, signed.id.as_str(), signed.sig.as_str()).is_ok());

  let peer = DeviceKey::generate();
  let peer_key = key(&peer.public_key()).unwrap();
  let partial = server::ecdh_partial(&server, peer_key, &mut OsRng).unwrap();
  let wire = data(&partial.to_bytes().unwrap());
  let handle = jobs::ecdh_complete(&share, &peer.public_key(), &wire).unwrap();
  let handle: &JsValue = handle.as_ref();
  Reflect::get(handle, &"free".into())
    .unwrap()
    .unchecked_into::<Function>()
    .call0(handle)
    .unwrap();
  assert!(jobs::ecdh_complete(&share, &pubkey, &wire).is_err());

  let shared = device::ecdh_complete(&share.0, peer_key, &partial).unwrap();
  let nip44 = rime_core::nip44::ConversationKey::derive(&shared);
  let key = jobs::UserConversationKey { shared, nip44 };
  let ciphertext = jobs::nip44_encrypt_rpc(&key, "rime".into()).unwrap();
  assert_eq!(jobs::nip44_decrypt_rpc(&key, ciphertext).unwrap(), "rime");
  let ciphertext = jobs::nip04_encrypt(&key, "rime".into()).unwrap();
  assert_eq!(jobs::nip04_decrypt(&key, ciphertext).unwrap(), "rime");

  let (share, server) = dkg(Purpose::Signer).await;
  let partial = server::ecdh_partial(&server, peer_key, &mut OsRng).unwrap();
  let shared = device::ecdh_complete(&share.0, peer_key, &partial).unwrap();
  let handle = jobs::SignerConversationKey {
    nip44: rime_core::nip44::ConversationKey::derive(&shared),
  };
  let message = r#"{"id":"r","method":"ping","params":[]}"#;
  let bound = handle
    .response_binding(
      &"01".repeat(32),
      &share.public_key(),
      &peer.public_key(),
      message.into(),
    )
    .unwrap();
  let bound: Value = json_in(&bound).unwrap();
  for field in ["request_key", "request_digest"] {
    assert_eq!(bound[field].as_str().unwrap().len(), 64);
  }
  assert_ne!(bound["request_key"], bound["request_digest"]);
  let ciphertext = jobs::nip44_encrypt_nip46(&handle, message.into()).unwrap();
  assert_eq!(
    jobs::nip44_decrypt_nip46(&handle, ciphertext).unwrap(),
    message
  );
}

fn make_bundle(
  share: &DeviceShare,
  server: &PairShare,
  sender: &DeviceKey,
  to: &DeviceKey,
  secret: &Uint8Array,
  account: &str,
  enrollment: &str,
) -> (pairing::JsBundle, server::ServerEnrollment) {
  let known = share.verifying_share().unwrap();
  let list = Array::of1(&JsString::from(known.as_str())).unchecked_into();
  let ctx = pairing::reshare_context(share, account, enrollment, &to.public_key(), &list).unwrap();
  let (state, commitment) = server::reshare_commit(
    server,
    &decode(&ctx).unwrap(),
    &[parse_hex(&known).unwrap()],
    &mut OsRng,
  )
  .unwrap();
  let reshare = pairing::reshare_start(share, &ctx, &encode(&commitment).unwrap(), &list).unwrap();
  let for_server = reshare.for_server().unwrap();
  assert_eq!(for_server.to_vec(), reshare.for_server().unwrap().to_vec());
  let (pending, from_server) =
    server::reshare_respond(server, state, decode(&for_server).unwrap()).unwrap();
  let anchor = sync::TrustAnchor::first(account, &sender.public_key())
    .unwrap()
    .to_bytes()
    .unwrap();
  let sealed = pairing::seal_bundle(
    sender,
    &to.public_key(),
    secret,
    &reshare.for_new_device().unwrap(),
    &anchor,
  )
  .unwrap();
  let bundle = NewDeviceBundle {
    enrollment_id: Hex32::try_from(enrollment.to_owned()).unwrap(),
    sealed_from_source: json_in(sealed.as_ref()).unwrap(),
    from_server: URL_SAFE_NO_PAD
      .encode(from_server.to_bytes().unwrap())
      .try_into()
      .unwrap(),
  };
  (json_out(&bundle).unwrap(), pending)
}

#[wasm_bindgen_test]
async fn pairing_checks_sender_account_purpose_and_stores_new_share() {
  let a = hex(&[1; 32]);
  let a2 = hex(&[3; 32]);
  let enrollment = hex(&[4; 32]);
  let enrollment_b = hex(&[5; 32]);
  let (old_user, server_user) = dkg(Purpose::User).await;
  let (old_signer, server_signer) = dkg(Purpose::Signer).await;
  let sender = DeviceKey::generate();
  let other_sender = DeviceKey::generate();
  let to = DeviceKey::generate();
  let mut session = PairingSession::create(&to);
  let uri = session.invite(ORIGIN).unwrap().as_string().unwrap();
  let invite: rime_api::PairingInvite = serde_json::from_slice(
    &URL_SAFE_NO_PAD
      .decode(uri.strip_prefix(rime_api::PAIRING_URI_PREFIX).unwrap())
      .unwrap(),
  )
  .unwrap();
  assert_eq!(invite.device_key.as_str(), to.public_key());
  let secret = data(
    &URL_SAFE_NO_PAD
      .decode(invite.pairing_secret.as_str())
      .unwrap(),
  );
  let sealed = pairing::seal(
    &sender,
    &to.public_key(),
    &secret,
    &enrollment,
    &data(b"hello"),
  )
  .unwrap();
  assert_eq!(
    pairing::open(&to, &sealed, &secret, &enrollment)
      .unwrap()
      .to_vec(),
    b"hello"
  );
  assert!(pairing::open(&to, &sealed, &secret, &enrollment_b).is_err());
  let bundle = |account: &str, from: &DeviceKey| {
    make_bundle(
      &old_signer,
      &server_signer,
      from,
      &to,
      &secret,
      account,
      &enrollment_b,
    )
  };
  let (user, pending) = make_bundle(
    &old_user,
    &server_user,
    &sender,
    &to,
    &secret,
    &a,
    &enrollment,
  );
  assert!(
    session
      .open_bundle(&enrollment, Purpose::Signer, &user)
      .is_err()
  );
  let opened: PairingResult = session
    .open_bundle(&enrollment, Purpose::User, &user)
    .unwrap();
  assert_eq!(opened.account_id(), a);
  assert_eq!(opened.group_key(), old_user.public_key());
  assert_eq!(opened.sender_key(), sender.public_key());
  assert!(sync::TrustAnchor::from_bytes(&opened.anchor().unwrap()).is_ok());
  assert_eq!(
    session
      .open_bundle(&enrollment, Purpose::User, &user)
      .unwrap()
      .share()
      .pair_id(),
    opened.share().pair_id()
  );
  activate(pending, &opened.share(), &opened.binding()).await;

  let (other, _) = bundle(&a, &other_sender);
  assert!(
    session
      .open_bundle(&enrollment_b, Purpose::Signer, &other)
      .is_err()
  );
  let (other, _) = bundle(&a2, &sender);
  assert!(
    session
      .open_bundle(&enrollment_b, Purpose::Signer, &other)
      .is_err()
  );
  let (signer, pending) = bundle(&a, &sender);
  let signer = session
    .open_bundle(&enrollment_b, Purpose::Signer, &signer)
    .unwrap();
  activate(pending, &signer.share(), &signer.binding()).await;
}

fn nsec(secret: &str) -> String {
  let mut nsec = String::new();
  bech32::encode_lower_to_fmt::<bech32::Bech32, _>(
    &mut nsec,
    bech32::Hrp::parse("nsec").unwrap(),
    &parse_hex::<32>(secret).unwrap(),
  )
  .unwrap();
  nsec
}

#[wasm_bindgen_test]
async fn import_takeover_and_nip44_vector() {
  let vectors: Value = serde_json::from_str(include_str!(
    "../../../rime-core/tests/vectors/nip44.vectors.json"
  ))
  .unwrap();
  let case = &vectors["v2"]["valid"]["encrypt_decrypt"][0];
  let secret = |name: &str| case[name].as_str().unwrap();
  let account = [1; 32];
  let enrollment = [2; 32];
  let imported = import_nsec(
    nsec(secret("sec1")),
    &hex(&account),
    &hex(&enrollment),
    ORIGIN,
    EXPIRES,
  )
  .unwrap();
  let share = imported.share();
  let context = device::ImportContext {
    account,
    enrollment_id: enrollment,
    group_key: key(&share.public_key()).unwrap(),
  };
  let proof: device::TakeoverProof = decode(&imported.takeover().unwrap()).unwrap();
  proof.verify(ORIGIN, &context, EXPIRES, EXPIRES).unwrap();
  assert!(
    proof
      .verify(ORIGIN, &context, EXPIRES + 1, EXPIRES)
      .is_err()
  );
  let pending = server::accept_import(
    &account,
    &enrollment,
    decode(&imported.for_server().unwrap()).unwrap(),
  )
  .unwrap();
  let server = activate(pending, &share, &imported.binding()).await;
  let peer =
    k256::schnorr::SigningKey::from_bytes(&parse_hex::<32>(secret("sec2")).unwrap()).unwrap();
  let peer = rime_core::PublicKey::from_bytes(peer.verifying_key().to_bytes().into()).unwrap();
  let partial = server::ecdh_partial(&server, peer, &mut OsRng).unwrap();
  let shared = device::ecdh_complete(&share.0, peer, &partial).unwrap();
  let nip44 = rime_core::nip44::ConversationKey::derive(&shared);
  let key = jobs::UserConversationKey { shared, nip44 };
  assert_eq!(
    jobs::nip44_decrypt_rpc(&key, secret("payload").into()).unwrap(),
    secret("plaintext")
  );
}

struct ZeroRng;

impl rand_core::RngCore for ZeroRng {
  fn next_u32(&mut self) -> u32 {
    0
  }
  fn next_u64(&mut self) -> u64 {
    0
  }
  fn fill_bytes(&mut self, dest: &mut [u8]) {
    dest.fill(0);
  }
  fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rand_core::Error> {
    self.fill_bytes(dest);
    Ok(())
  }
}

impl rand_core::CryptoRng for ZeroRng {}

#[wasm_bindgen_test]
fn request_signature_and_digest_vectors() {
  let fixture: Value = serde_json::from_str(include_str!(
    "../../../../packages/api-types/vectors/request-auth.json"
  ))
  .unwrap();
  let cases = fixture["valid"].as_array().unwrap();
  assert_ne!(cases.as_slice(), &[] as &[Value]);
  for case in cases {
    let str_field = |name: &str| case[name].as_str().unwrap();
    let raw = parse_hex::<32>(str_field("secret_key")).unwrap();
    let signer = k256::schnorr::SigningKey::from_bytes(&raw).unwrap();
    // Use the same canonical persisted key encoding as DeviceKey.export.
    let mut stored = device::DeviceKey::generate(&mut OsRng).export_secret();
    stored[6..].copy_from_slice(&signer.to_bytes());
    let key = DeviceKey::open(&data(&stored)).unwrap();
    let request = Function::new_with_args(
      "fields,body",
      "return {...fields, body, ts: BigInt(fields.ts)};",
    )
    .call2(
      &JsValue::UNDEFINED,
      &json_out::<_, JsValue>(case).unwrap(),
      &data(str_field("body").as_bytes()),
    )
    .unwrap()
    .unchecked_into();
    assert_eq!(
      key.sign_with(&request, &mut ZeroRng).unwrap(),
      str_field("header")
    );
    let digest =
      DeviceKey::with_request(&request, |req| Ok(auth::signing_digest(req).unwrap())).unwrap();
    assert_eq!(hex(&digest), str_field("digest"));

    let signature = key.sign_request(&request).unwrap();
    let parsed = auth::RequestAuth::parse(&signature).unwrap();
    let verified = server::verify_request(
      &parsed,
      str_field("origin"),
      str_field("method"),
      str_field("target"),
      str_field("body").as_bytes(),
    )
    .unwrap();
    assert_eq!(verified.to_hex(), str_field("key"));
  }
}

#[wasm_bindgen_test]
fn permission_log_round_trip() {
  let author = DeviceKey::generate();
  let reader = DeviceKey::generate();
  let account = hex(&[42; 32]);
  let members = vec![author.public_key(), reader.public_key()];
  let anchor = sync::TrustAnchor::first(&account, &author.public_key()).unwrap();
  let base: Value = json_in(anchor.head().unwrap().as_ref()).unwrap();
  let keys = sync::EpochKeys::generate(&account, 1).unwrap();
  let tag = keys
    .request_tag(&author.public_key(), "request".into())
    .unwrap();
  let wrap = sync::wrap_keys(&author, &reader.public_key(), &keys).unwrap();
  let reader_keys = sync::open_wrap(&reader, &account, &wrap).unwrap();
  assert_eq!(
    tag,
    reader_keys
      .request_tag(&author.public_key(), "request".into())
      .unwrap()
  );
  assert!(sync::open_wrap(&author, &account, &wrap).is_err());

  let draft = json_out(&json!({
    "member_version": 1, "members": members, "publishers": members, "recoverers": [],
    "base": base, "candidate": sync::new_candidate(), "created_at": 42, "carried_tags": [tag],
  }))
  .unwrap();
  let sealed = sync::seal_checkpoint(&author, keys, &draft, &data(b"state"), vec![], None).unwrap();
  let publish: rime_api::PublishEpoch =
    json_in(sealed.publish(&hex(&[5; 32])).unwrap().as_ref()).unwrap();
  let info = rime_api::CheckpointInfo {
    epoch: publish.epoch,
    member_version: publish.member_version,
    base: publish.base,
    candidate: publish.candidate,
    part_count: publish.part_count,
    wrap_count: publish.wrap_count,
    wraps_root: publish.wraps_root,
  };
  sync::check_checkpoint_info(&json_out(&info).unwrap()).unwrap();
  let parts: Vec<rime_api::EpochPart> = json_in(sealed.parts().unwrap().as_ref()).unwrap();
  let wraps: Vec<rime_api::SyncKeyWrap> = json_in(sealed.wraps().unwrap().as_ref()).unwrap();
  let checkpoint = json_out(&json!({
    "header": publish.checkpoint, "info": info, "parts": parts, "wraps": wraps,
  }))
  .unwrap();
  let opened = anchor.open(&reader, &checkpoint).unwrap();
  let trusted = json_out(&json!({
    "authors": [author.public_key()], "recoverers": [], "known_head": base,
  }))
  .unwrap();
  assert_eq!(
    sync::open_checkpoint(&reader, &account, &checkpoint, &trusted)
      .unwrap()
      .state()
      .to_vec(),
    b"state",
  );
  assert_eq!(opened.state().to_vec(), b"state");
  assert_eq!(opened.carried_tags(), [tag]);
  let followed = anchor
    .follow(&checkpoint)
    .unwrap()
    .to_bytes()
    .unwrap()
    .to_vec();
  assert_eq!(followed, opened.anchor().to_bytes().unwrap().to_vec());
  let head = opened.anchor().head().unwrap();
  let reader_keys = opened.take_keys();
  let author_keys = sealed.take_keys();
  let after: Value = json_in(head.as_ref()).unwrap();
  let draft = json_out(&json!({"after": after, "created_at": 43, "unique_tags": []})).unwrap();
  let record = sync::seal_record(&author, &author_keys, &draft, &data(b"record")).unwrap();
  let opened = sync::open_record(&reader_keys, &head, members, &record).unwrap();
  assert_eq!(opened.plaintext().to_vec(), b"record");
  assert!(
    sync::open_record(
      &reader_keys,
      &opened.head().unwrap(),
      vec![author.public_key()],
      &record
    )
    .is_err()
  );
}

#[wasm_bindgen_test]
fn epoch_digest_vectors() {
  let vectors: Value = serde_json::from_str(include_str!(
    "../../../../packages/api-types/vectors/epoch-digests.json"
  ))
  .unwrap();
  let parts = vectors["parts"].as_array().unwrap();
  let part_digests: Vec<_> = parts
    .iter()
    .map(|entry| {
      let value: JsValue = json_out(&entry["part"]).unwrap();
      let part = json_in(&value).unwrap();
      let digest = rime_api::part_digest(&part);
      assert_eq!(hex(&digest), entry["digest"].as_str().unwrap());
      digest
    })
    .collect();
  assert_eq!(
    hex(&rime_api::parts_root(&part_digests)),
    vectors["parts_root"].as_str().unwrap()
  );
  let wraps: Vec<_> = vectors["wraps"]
    .as_array()
    .unwrap()
    .iter()
    .map(|entry| {
      let value: JsValue = json_out(&entry["wrap"]).unwrap();
      let wrap = json_in(&value).unwrap();
      assert_eq!(
        hex(&rime_api::wrap_digest(&wrap)),
        entry["digest"].as_str().unwrap()
      );
      wrap
    })
    .collect();
  assert_eq!(
    hex(&rime_api::wraps_root(&wraps)),
    vectors["wraps_root"].as_str().unwrap()
  );
}

#[wasm_bindgen_test]
fn oversized_js_inputs_are_rejected() {
  let limit = u32::try_from(rime_api::MAX_BODY_BYTES).unwrap();
  let oversized = Uint8Array::new_with_length(limit + 1);
  let keys = sync::EpochKeys::generate(&hex(&[41; 32]), 1).unwrap();
  assert!(keys.secret_tag(&Uint8Array::new_with_length(limit)).is_ok());
  assert!(keys.secret_tag(&oversized).is_err());
  let parts = Array::of1(&Uint8Array::new_with_length(limit)).unchecked_into();
  assert!(keys.unique_tag("", &parts).is_ok());
  assert!(keys.unique_tag("label", &parts).is_err());
  let sparse = Array::new_with_length(129).unchecked_into();
  assert!(keys.unique_tag("", &sparse).is_err());

  let count = u32::try_from(rime_core::reshare::MAX_KNOWN_SHARES).unwrap() + 1;
  let sparse = Array::new_with_length(count).unchecked_into();
  assert!(pairing::known_shares_digest(&sparse).is_err());

  let request = Function::new_with_args(
    "body",
    r"return {
      body, origin: 'https://rime.example', method: 'GET', target: '/v1/info',
      key: '01'.repeat(32), ts: 1n, nonce: '02'.repeat(16),
    };",
  )
  .call1(&JsValue::UNDEFINED, &oversized)
  .unwrap()
  .unchecked_into();
  let result = DeviceKey::with_request(&request, |_| Ok(()));
  assert!(result.is_err());
}
