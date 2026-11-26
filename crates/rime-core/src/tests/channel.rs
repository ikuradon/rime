//! U1-d and the pairing path (4.5): boxes between device keys open only for
//! the right recipient, sender, pairing secret and enrollment; the new
//! device's session opens a bundle only after checking D1's context against
//! what it knows, and both bundles of one pairing must come from one sender
//! and one account.

use rand_core::OsRng;

use super::reshare::known_for;
use super::{dkg_pair, nip46, nostr_verify, note, rand32, registry, sign_with};
use crate::Error;
use crate::Zeroizing;
use crate::channel::{self, PairingSecret, PairingSession, SEALED_BOX_VERSION, SealedBox};
use crate::device_key::DeviceKey;
use crate::reshare::{self, EnrollmentContext, ServerEnrollment};
use crate::share::{KeyPurpose, PairShare, PublicKey};
use crate::sync::TrustAnchor;
use crate::wire::Wire;

#[test]
fn a_box_opens_only_for_its_recipient_secret_and_enrollment() {
  let d1 = DeviceKey::generate(&mut OsRng);
  let d2 = DeviceKey::generate(&mut OsRng);
  let secret = PairingSecret::generate(&mut OsRng);
  let enrollment = rand32();
  let sealed = channel::seal(
    &d1,
    d2.public_key(),
    &secret,
    &enrollment,
    b"for d2",
    &mut OsRng,
  )
  .unwrap();
  assert_eq!(sealed.sender(), d1.public_key());
  assert_eq!(
    channel::open(&d2, &sealed, &secret, &enrollment)
      .unwrap()
      .as_slice(),
    b"for d2"
  );

  let fails = |r: crate::Result<Zeroizing<Vec<u8>>>| matches!(r, Err(Error::Channel(_)));
  // Another pairing secret, enrollment, recipient.
  let other_secret = PairingSecret::generate(&mut OsRng);
  assert!(fails(channel::open(
    &d2,
    &sealed,
    &other_secret,
    &enrollment
  )));
  assert!(fails(channel::open(&d2, &sealed, &secret, &rand32())));
  let d3 = DeviceKey::generate(&mut OsRng);
  assert!(fails(channel::open(&d3, &sealed, &secret, &enrollment)));
  // The sender cannot open its own box either (the direction is in the key).
  assert!(channel::open(&d1, &sealed, &secret, &enrollment).is_err());
  // Re-labelled with another sender (the server swaps the field).
  let relabelled = SealedBox::from_parts(
    SEALED_BOX_VERSION,
    d3.public_key().to_bytes(),
    sealed.ciphertext().to_vec(),
  )
  .unwrap();
  assert!(fails(channel::open(&d2, &relabelled, &secret, &enrollment)));
  // Any changed byte.
  for i in [0, 4, 5, 6, 40, sealed.ciphertext().len() - 1] {
    let mut bytes = sealed.ciphertext().to_vec();
    bytes[i] ^= 1;
    let tampered =
      SealedBox::from_parts(SEALED_BOX_VERSION, d1.public_key().to_bytes(), bytes).unwrap();
    assert!(
      fails(channel::open(&d2, &tampered, &secret, &enrollment)),
      "{i}"
    );
  }
  // Version, size, empty plaintext, a box to oneself.
  assert!(SealedBox::from_parts(2, d1.public_key().to_bytes(), vec![1]).is_err());
  assert!(
    SealedBox::from_parts(
      SEALED_BOX_VERSION,
      d1.public_key().to_bytes(),
      vec![0; channel::MAX_SEALED_LEN + 1]
    )
    .is_err()
  );
  assert!(channel::seal(&d1, d2.public_key(), &secret, &enrollment, b"", &mut OsRng).is_err());
  assert!(channel::seal(&d1, d1.public_key(), &secret, &enrollment, b"x", &mut OsRng).is_err());
  let max = vec![7; channel::MAX_SEALED_PLAINTEXT];
  let big = channel::seal(&d1, d2.public_key(), &secret, &enrollment, &max, &mut OsRng).unwrap();
  assert!(big.ciphertext().len() <= channel::MAX_SEALED_LEN);
  let too_big = vec![7; channel::MAX_SEALED_PLAINTEXT + 1];
  assert!(
    channel::seal(
      &d1,
      d2.public_key(),
      &secret,
      &enrollment,
      &too_big,
      &mut OsRng
    )
    .is_err()
  );
}

/// D1's side of one reshare for D2, up to the bundle the server stores:
/// returns (sealed `ForNewDevice`, `ServerToNewDevice` bytes, the server's
/// pending record, the context).
struct Bundle {
  sealed: SealedBox,
  from_server: Zeroizing<Vec<u8>>,
  enrollment: ServerEnrollment,
  ctx: EnrollmentContext,
}

fn bundle(
  account: [u8; 32],
  d1_key: &DeviceKey,
  (d1, s1): (&PairShare, &PairShare),
  d2_key: PublicKey,
  secret: &PairingSecret,
) -> Bundle {
  let known = known_for(d1, &[]);
  let ctx = EnrollmentContext {
    account,
    purpose: d1.purpose(),
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: rand32(),
    new_device_key: d2_key,
    known_shares: reshare::known_shares_digest(&known).unwrap(),
  };
  bundle_for(ctx, d1_key, (d1, s1), secret)
}

/// A bundle for a given context (a fresh run: new contributions).
fn bundle_for(
  ctx: EnrollmentContext,
  d1_key: &DeviceKey,
  pair: (&PairShare, &PairShare),
  secret: &PairingSecret,
) -> Bundle {
  let anchor = TrustAnchor::first(ctx.account, d1_key.public_key());
  bundle_anchored(ctx, d1_key, pair, secret, &anchor)
}

/// [`bundle_for`] with a given trust anchor in the box.
fn bundle_anchored(
  ctx: EnrollmentContext,
  d1_key: &DeviceKey,
  (d1, s1): (&PairShare, &PairShare),
  secret: &PairingSecret,
  anchor: &TrustAnchor,
) -> Bundle {
  let known = known_for(d1, &[]);
  let d2_key = ctx.new_device_key;
  let (state, commitment) = reshare::server_commit(s1, &ctx, &known, &mut OsRng).unwrap();
  let (for_new, for_server) =
    reshare::device_start(d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let sealed = channel::seal_bundle(d1_key, d2_key, secret, &for_new, anchor, &mut OsRng).unwrap();
  let (enrollment, to_new) = reshare::server_respond(s1, state, for_server).unwrap();
  Bundle {
    sealed,
    from_server: to_new.to_bytes().unwrap(),
    enrollment,
    ctx,
  }
}

/// The whole pairing: D2 shows its key and secret, D1 seals A and B, D2's
/// session opens both, stores them, and the pairs activate and sign.
#[test]
fn a_new_device_pairs_for_both_keys() {
  let account = rand32();
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let mut session = PairingSession::new(&k2, &mut OsRng);
  // The QR code carries the secret to D1.
  let scanned = PairingSecret::from_bytes(session.pairing_secret().to_bytes());

  let mut a = bundle(account, &k1, (&a_dev, &a_srv), k2.public_key(), &scanned);
  let mut b = bundle(account, &k1, (&b_dev, &b_srv), k2.public_key(), &scanned);

  let opened_a = session
    .open_bundle(
      &k2,
      a.ctx.enrollment_id,
      KeyPurpose::User,
      &a.sealed,
      &a.from_server,
    )
    .unwrap();
  // A retry of the same bundle gives the same pair.
  let again = session
    .open_bundle(
      &k2,
      a.ctx.enrollment_id,
      KeyPurpose::User,
      &a.sealed,
      &a.from_server,
    )
    .unwrap();
  assert_eq!(again.share.pair_id(), opened_a.share.pair_id());
  let opened_b = session
    .open_bundle(
      &k2,
      b.ctx.enrollment_id,
      KeyPurpose::Signer,
      &b.sealed,
      &b.from_server,
    )
    .unwrap();
  assert_eq!(opened_a.sender, k1.public_key());
  assert_eq!(opened_b.sender, k1.public_key());
  assert_eq!(opened_a.context.account, account);
  // D1's trust anchor for the permission log came in the same box.
  assert_eq!(
    opened_a.anchor,
    TrustAnchor::first(account, k1.public_key())
  );
  assert_eq!(opened_b.anchor, opened_a.anchor);
  assert_eq!(opened_a.share.public_key(), a_dev.public_key());

  let a_new = super::activate_and_store(
    &mut a.enrollment,
    &opened_a.share,
    &opened_a.binding,
    &registry(),
  )
  .unwrap();
  let b_new = super::activate_and_store(
    &mut b.enrollment,
    &opened_b.share,
    &opened_b.binding,
    &registry(),
  )
  .unwrap();
  assert!(nostr_verify(
    &sign_with(&opened_a.share, &a_new, &note(a_dev.public_key(), "paired")).unwrap()
  ));
  assert!(nostr_verify(
    &sign_with(&opened_b.share, &b_new, &nip46(b_dev.public_key())).unwrap()
  ));
}

#[test]
#[allow(clippy::too_many_lines, reason = "one scenario, step by step")]
fn the_session_checks_d1s_context_before_finishing() {
  let account = rand32();
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let mut session = PairingSession::new(&k2, &mut OsRng);
  let secret = PairingSecret::from_bytes(session.pairing_secret().to_bytes());
  let a = bundle(account, &k1, (&a_dev, &a_srv), k2.public_key(), &secret);

  let open = |s: &mut PairingSession, key: &DeviceKey, id: [u8; 32], purpose, b: &Bundle| {
    s.open_bundle(key, id, purpose, &b.sealed, &b.from_server)
  };
  // Another enrollment id than the listing gave, or the other purpose.
  assert!(open(&mut session, &k2, rand32(), KeyPurpose::User, &a).is_err());
  assert!(matches!(
    open(
      &mut session,
      &k2,
      a.ctx.enrollment_id,
      KeyPurpose::Signer,
      &a
    ),
    Err(Error::Channel("bundle is for the other key"))
  ));
  // Another device key than the session's.
  let k3 = DeviceKey::generate(&mut OsRng);
  assert!(matches!(
    open(&mut session, &k3, a.ctx.enrollment_id, KeyPurpose::User, &a),
    Err(Error::Channel("not this session's device key"))
  ));
  // A box sealed with another pairing secret (someone who did not scan the
  // code), even for this device key.
  let stranger = bundle(
    account,
    &k1,
    (&a_dev, &a_srv),
    k2.public_key(),
    &PairingSecret::generate(&mut OsRng),
  );
  assert!(
    open(
      &mut session,
      &k2,
      stranger.ctx.enrollment_id,
      KeyPurpose::User,
      &stranger
    )
    .is_err()
  );
  // A bundle D1 built for another device, sealed to this one.
  let k4 = DeviceKey::generate(&mut OsRng);
  let misdirected = {
    let mut b = bundle(account, &k1, (&a_dev, &a_srv), k4.public_key(), &secret);
    // D1 seals the (k4) context to k2 instead.
    let known = known_for(&a_dev, &[]);
    let (state, commitment) = reshare::server_commit(&a_srv, &b.ctx, &known, &mut OsRng).unwrap();
    let (for_new, _for_server) =
      reshare::device_start(&a_dev, &b.ctx, commitment, &known, &mut OsRng).unwrap();
    drop(state);
    b.sealed = channel::seal_bundle(
      &k1,
      k2.public_key(),
      &secret,
      &for_new,
      &TrustAnchor::first(account, k1.public_key()),
      &mut OsRng,
    )
    .unwrap();
    b
  };
  assert!(matches!(
    open(
      &mut session,
      &k2,
      misdirected.ctx.enrollment_id,
      KeyPurpose::User,
      &misdirected
    ),
    Err(Error::Channel("bundle is for another device"))
  ));
  // Nothing was accepted so far: the genuine A opens.
  open(&mut session, &k2, a.ctx.enrollment_id, KeyPurpose::User, &a).unwrap();
  // B from another sender (someone else who learned the secret), or for
  // another account, is refused after A.
  let k5 = DeviceKey::generate(&mut OsRng);
  let other_sender = bundle(account, &k5, (&b_dev, &b_srv), k2.public_key(), &secret);
  assert!(matches!(
    open(
      &mut session,
      &k2,
      other_sender.ctx.enrollment_id,
      KeyPurpose::Signer,
      &other_sender
    ),
    Err(Error::Channel(_))
  ));
  let other_account = bundle(rand32(), &k1, (&b_dev, &b_srv), k2.public_key(), &secret);
  assert!(matches!(
    open(
      &mut session,
      &k2,
      other_account.ctx.enrollment_id,
      KeyPurpose::Signer,
      &other_account
    ),
    Err(Error::Channel(_))
  ));
  // A second, different enrollment for A is refused.
  let second_a = bundle(account, &k1, (&a_dev, &a_srv), k2.public_key(), &secret);
  assert!(matches!(
    open(
      &mut session,
      &k2,
      second_a.ctx.enrollment_id,
      KeyPurpose::User,
      &second_a
    ),
    Err(Error::Channel("one enrollment per key in a pairing"))
  ));
  // The genuine B still opens.
  let b = bundle(account, &k1, (&b_dev, &b_srv), k2.public_key(), &secret);
  open(
    &mut session,
    &k2,
    b.ctx.enrollment_id,
    KeyPurpose::Signer,
    &b,
  )
  .unwrap();
  // Debug never shows the secret.
  let shown = format!("{session:?} {:?}", session.pairing_secret());
  assert!(!shown.contains(&hex::encode(*session.pairing_secret().to_bytes())));
}

/// Review of PR #9, (A) 3: a retry of an accepted enrollment must give the
/// same pair. A second, consistent bundle for the same enrollment (D1 and
/// the server ran it again with new contributions) is refused.
#[test]
fn a_retry_must_give_the_same_pair() {
  let account = rand32();
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let mut session = PairingSession::new(&k2, &mut OsRng);
  let secret = PairingSecret::from_bytes(session.pairing_secret().to_bytes());
  let first = bundle(account, &k1, (&a_dev, &a_srv), k2.public_key(), &secret);
  let rerun = bundle_for(first.ctx.clone(), &k1, (&a_dev, &a_srv), &secret);
  let id = first.ctx.enrollment_id;
  let opened = session
    .open_bundle(&k2, id, KeyPurpose::User, &first.sealed, &first.from_server)
    .unwrap();
  assert!(matches!(
    session.open_bundle(&k2, id, KeyPurpose::User, &rerun.sealed, &rerun.from_server),
    Err(Error::Channel(
      "another result for an enrollment already accepted"
    ))
  ));
  // The accepted bundle itself still opens to the same pair.
  let again = session
    .open_bundle(&k2, id, KeyPurpose::User, &first.sealed, &first.from_server)
    .unwrap();
  assert_eq!(again.share.pair_id(), opened.share.pair_id());
}

/// Re-review of PR #10, (A) 3: the anchor a pairing keeps never moves back
/// (a late box with an older anchor does not replace a newer one), and two
/// different anchors at the same place are refused.
#[test]
fn the_pairing_anchor_never_moves_back() {
  let account = rand32();
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let old = TrustAnchor::first(account, k1.public_key());
  let newer = crate::sync::seal_checkpoint(
    &k1,
    crate::sync::EpochKeys::generate(account, 1, &mut OsRng),
    &crate::sync::CheckpointDraft {
      member_version: 1,
      members: &[k1.public_key(), k2.public_key()],
      publishers: &[k1.public_key(), k2.public_key()],
      recoverers: &[],
      grant: None,
      base: old.head(),
      candidate: [1; 32],
      created_at: 0,
      provisional: &[],
      state: b"s",
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap()
  .anchor();
  let ctx_of = |d: &PairShare| EnrollmentContext {
    account,
    purpose: d.purpose(),
    group_key: d.public_key(),
    source_pair: d.pair_id(),
    enrollment_id: rand32(),
    new_device_key: k2.public_key(),
    known_shares: reshare::known_shares_digest(&known_for(d, &[])).unwrap(),
  };
  let mut session = PairingSession::new(&k2, &mut OsRng);
  let secret = PairingSecret::from_bytes(session.pairing_secret().to_bytes());
  let a = bundle_anchored(ctx_of(&a_dev), &k1, (&a_dev, &a_srv), &secret, &newer);
  let b = bundle_anchored(ctx_of(&b_dev), &k1, (&b_dev, &b_srv), &secret, &old);
  let opened_a = session
    .open_bundle(
      &k2,
      a.ctx.enrollment_id,
      KeyPurpose::User,
      &a.sealed,
      &a.from_server,
    )
    .unwrap();
  assert_eq!(opened_a.anchor, newer);
  // B arrives with the older anchor: the newer one stays.
  let opened_b = session
    .open_bundle(
      &k2,
      b.ctx.enrollment_id,
      KeyPurpose::Signer,
      &b.sealed,
      &b.from_server,
    )
    .unwrap();
  assert_eq!(opened_b.anchor, newer);
  assert_eq!(session.anchor(), Some(&newer));
  // Another anchor at the same place as the kept one is refused.
  let mut other = PairingSession::new(&k2, &mut OsRng);
  let secret2 = PairingSecret::from_bytes(other.pairing_secret().to_bytes());
  let elsewhere = TrustAnchor::first(account, DeviceKey::generate(&mut OsRng).public_key());
  let a2 = bundle_anchored(ctx_of(&a_dev), &k1, (&a_dev, &a_srv), &secret2, &old);
  let b2 = bundle_anchored(ctx_of(&b_dev), &k1, (&b_dev, &b_srv), &secret2, &elsewhere);
  other
    .open_bundle(
      &k2,
      a2.ctx.enrollment_id,
      KeyPurpose::User,
      &a2.sealed,
      &a2.from_server,
    )
    .unwrap();
  assert!(matches!(
    other.open_bundle(
      &k2,
      b2.ctx.enrollment_id,
      KeyPurpose::Signer,
      &b2.sealed,
      &b2.from_server
    ),
    Err(Error::Channel(
      "the anchors of one pairing are not of one history"
    ))
  ));
}

/// Re-review of PR #10 (19e56ef), minor: an anchor of a later epoch with
/// an earlier head is not of the same history as the kept one; refused.
#[test]
fn pairing_anchors_must_agree_on_epoch_and_head() {
  let account = rand32();
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  let k1 = DeviceKey::generate(&mut OsRng);
  let k2 = DeviceKey::generate(&mut OsRng);
  let start = TrustAnchor::first(account, k1.public_key());
  // Epoch 0 moved over two records (seq 2).
  let keys0 = crate::sync::EpochKeys::generate(account, 0, &mut OsRng);
  let seal = |after: &rime_api::SyncHead| {
    crate::sync::seal_record(
      &k1,
      &keys0,
      &crate::sync::RecordDraft {
        after,
        created_at: 0,
        unique_tags: vec![],
        plaintext: b"r",
      },
      &mut OsRng,
    )
    .unwrap()
  };
  let r1 = seal(start.head());
  let r2 = seal(&crate::sync::head_of(&r1.header));
  let further = start.extend(&[r1.header, r2.header], None).unwrap();
  // Epoch 1 at seq 1, taken before those records (another history).
  let elsewhere = crate::sync::seal_checkpoint(
    &k1,
    crate::sync::EpochKeys::generate(account, 1, &mut OsRng),
    &crate::sync::CheckpointDraft {
      member_version: 1,
      members: &[k1.public_key(), k2.public_key()],
      publishers: &[k1.public_key()],
      recoverers: &[],
      grant: None,
      base: start.head(),
      candidate: [1; 32],
      created_at: 0,
      provisional: &[],
      state: b"s",
      carried_tags: &[],
    },
    &mut OsRng,
  )
  .unwrap()
  .anchor();
  let ctx_of = |d: &PairShare| EnrollmentContext {
    account,
    purpose: d.purpose(),
    group_key: d.public_key(),
    source_pair: d.pair_id(),
    enrollment_id: rand32(),
    new_device_key: k2.public_key(),
    known_shares: reshare::known_shares_digest(&known_for(d, &[])).unwrap(),
  };
  let mut session = PairingSession::new(&k2, &mut OsRng);
  let secret = PairingSecret::from_bytes(session.pairing_secret().to_bytes());
  let a = bundle_anchored(ctx_of(&a_dev), &k1, (&a_dev, &a_srv), &secret, &further);
  let b = bundle_anchored(ctx_of(&b_dev), &k1, (&b_dev, &b_srv), &secret, &elsewhere);
  session
    .open_bundle(
      &k2,
      a.ctx.enrollment_id,
      KeyPurpose::User,
      &a.sealed,
      &a.from_server,
    )
    .unwrap();
  assert!(matches!(
    session.open_bundle(
      &k2,
      b.ctx.enrollment_id,
      KeyPurpose::Signer,
      &b.sealed,
      &b.from_server
    ),
    Err(Error::Channel(
      "the anchors of one pairing are not of one history"
    ))
  ));
  assert_eq!(session.anchor(), Some(&further));
}
