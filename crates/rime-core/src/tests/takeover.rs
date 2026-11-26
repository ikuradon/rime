//! The takeover proof (4.2): made by `import_nsec` while the key is on the
//! device, bound to origin, account, enrollment, context and expiry, and
//! not something the cooperative signing of an existing pair of A can
//! produce (it is not a BIP-340 signature).

use nostr::prelude::{Keys, ToBech32};
use rand_core::OsRng;

use super::{EXPIRES, ORIGIN, dkg_pair, rand32};
use crate::import::{self, ImportContext, TakeoverProof};
use crate::persist::{PersistedSignNonce, SignNonceBinding, commit_for_job};
use crate::share::KeyPurpose;
use crate::wire::{HEADER_LEN, Kind, Wire};
use crate::{Error, Zeroizing, sign};

fn imported() -> (import::NsecImport, Keys) {
  let keys = Keys::generate();
  let nsec = keys.secret_key().to_bech32().unwrap();
  let import = import::import_nsec(
    Zeroizing::new(nsec),
    rand32(),
    rand32(),
    ORIGIN,
    EXPIRES,
    &mut OsRng,
  )
  .unwrap();
  (import, keys)
}

#[test]
fn the_proof_verifies_for_exactly_its_terms() {
  let (import, _) = imported();
  let ctx = &import.context;
  let proof = TakeoverProof::from_bytes(&import.takeover.to_bytes().unwrap()).unwrap();
  proof.verify(ORIGIN, ctx, EXPIRES, EXPIRES).unwrap();
  proof.verify(ORIGIN, ctx, EXPIRES, 0).unwrap();
  // Expired.
  assert!(matches!(
    proof.verify(ORIGIN, ctx, EXPIRES, EXPIRES + 1),
    Err(Error::Takeover("expired"))
  ));
  // Another expiry, origin, account, enrollment, key.
  assert!(proof.verify(ORIGIN, ctx, EXPIRES + 1, 0).is_err());
  assert!(
    proof
      .verify("https://other.example", ctx, EXPIRES, 0)
      .is_err()
  );
  assert!(
    proof
      .verify("https://rime.example/", ctx, EXPIRES, 0)
      .is_err()
  );
  let other_account = ImportContext {
    account: rand32(),
    ..ctx.clone()
  };
  assert!(proof.verify(ORIGIN, &other_account, EXPIRES, 0).is_err());
  let other_enrollment = ImportContext {
    enrollment_id: rand32(),
    ..ctx.clone()
  };
  assert!(proof.verify(ORIGIN, &other_enrollment, EXPIRES, 0).is_err());
  let (someone_else, _) = imported();
  let other_key = ImportContext {
    group_key: someone_else.context.group_key,
    ..ctx.clone()
  };
  assert!(proof.verify(ORIGIN, &other_key, EXPIRES, 0).is_err());
  // Another import's proof.
  assert!(
    someone_else
      .takeover
      .verify(ORIGIN, ctx, EXPIRES, 0)
      .is_err()
  );
  // A non-canonical origin is refused at import time too.
  let keys = Keys::generate();
  let bad = import::import_nsec(
    Zeroizing::new(keys.secret_key().to_bech32().unwrap()),
    rand32(),
    rand32(),
    "https://Rime.example",
    EXPIRES,
    &mut OsRng,
  );
  assert!(matches!(bad, Err(Error::Takeover(_))));
}

/// Whoever controls the server and a device pair of A can make BIP-340
/// signatures under A over any 32 bytes (`sign_event_id`), but none of them
/// is a takeover proof: a bare signature does not decode, and one wrapped
/// in the proof's header does not verify.
#[test]
fn a_cooperative_bip340_signature_is_not_a_takeover_proof() {
  // A pair of A from the DKG, and an import context naming A.
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let ctx = ImportContext {
    account: rand32(),
    enrollment_id: rand32(),
    group_key: dev.public_key(),
  };
  let (account, job) = (rand32(), rand32());
  // Sign a few chosen 32-byte messages with the pair.
  for message in [[0u8; 32], [7; 32], rand32()] {
    let (stored, sc) = commit_for_job(&srv, account, job, 1, &mut OsRng).unwrap();
    let (dn, dc) = sign::commit(&dev, &mut OsRng);
    // The server's share through its real entry, the device's from a
    // compromised device that signs whatever it is asked to.
    let nonce = PersistedSignNonce::open(
      stored.as_bytes(),
      &SignNonceBinding {
        account,
        pair: srv.pair_id(),
        purpose: KeyPurpose::User,
        job_id: job,
        fence: 1,
      },
    )
    .unwrap();
    let ss = sign::sign_event_id(&srv, nonce, &message, &dc, &sc).unwrap();
    let ds = sign::testing::sign_bytes(&dev, dn, &message, &dc, &sc);
    let sig = sign::aggregate_id(&srv, &message, &dc, &sc, &ds, &ss).unwrap();
    // A bare 64-byte signature is not a proof's encoding.
    assert!(TakeoverProof::from_bytes(&sig).is_err());
    // With the proof's header it decodes (64 bytes) but does not verify.
    let mut framed = b"rime".to_vec();
    framed.push(Kind::TakeoverProof as u8);
    framed.push(1);
    framed.extend_from_slice(&sig);
    assert_eq!(framed.len(), HEADER_LEN + 64);
    if let Ok(proof) = TakeoverProof::from_bytes(&framed) {
      assert!(proof.verify(ORIGIN, &ctx, EXPIRES, 0).is_err());
    }
  }
}

#[test]
fn the_proof_has_one_encoding() {
  let (import, _) = imported();
  let bytes = import.takeover.to_bytes().unwrap();
  assert_eq!(bytes.len(), TakeoverProof::MAX_LEN);
  let mut longer = bytes.to_vec();
  longer.push(0);
  assert!(TakeoverProof::from_bytes(&longer).is_err());
  let mut kind = bytes.to_vec();
  kind[4] = Kind::StorageCheck as u8;
  assert!(TakeoverProof::from_bytes(&kind).is_err());
  // A scalar at or above the order.
  let mut big = bytes.to_vec();
  big[HEADER_LEN + 32..].fill(0xff);
  assert!(TakeoverProof::from_bytes(&big).is_err());
  // A changed bit does not verify.
  let mut flipped = bytes.to_vec();
  flipped[HEADER_LEN + 3] ^= 1;
  if let Ok(proof) = TakeoverProof::from_bytes(&flipped) {
    assert!(proof.verify(ORIGIN, &import.context, EXPIRES, 0).is_err());
  }
}
