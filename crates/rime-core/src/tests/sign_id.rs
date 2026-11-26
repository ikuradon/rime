//! U1-g and U1-f: A's signature when the server sees only the event id.
//! The device builds the id from the whole event and checks A's policy; the
//! server signs the id only with A's server share and a nonce opened for
//! that job; a fixed signature is reused only if it is over this event's
//! id and verifies under A.

use rand_core::OsRng;

use super::{dkg_pair, nip46, nostr_verify, note, rand32};
use crate::event::{UnsignedEvent, verify_signature};
use crate::persist::{PersistedSignNonce, SignNonceBinding, commit_for_job};
use crate::share::{KeyPurpose, PairShare};
use crate::sign::{self, Commitment};
use crate::{Error, SignedEvent};

struct Job {
  account: [u8; 32],
  id: [u8; 32],
  fence: u64,
}

impl Job {
  fn new() -> Self {
    Self {
      account: rand32(),
      id: rand32(),
      fence: 1,
    }
  }

  fn binding(&self, share: &PairShare) -> SignNonceBinding {
    SignNonceBinding {
      account: self.account,
      pair: share.pair_id(),
      purpose: share.purpose(),
      job_id: self.id,
      fence: self.fence,
    }
  }
}

/// The whole `sign_user_event` step: claim (server nonce in the table, its
/// commitment to the device), the device's share over the event, T1 on the
/// server (open the nonce), `sign_event_id`, `aggregate_id`.
fn sign_user_event(dev: &PairShare, srv: &PairShare, event: &UnsignedEvent) -> SignedEvent {
  let job = Job::new();
  let (stored, server_commitment) =
    commit_for_job(srv, job.account, job.id, job.fence, &mut OsRng).unwrap();
  // Device: whole event, policy, its share; sends only the id.
  let (dn, dc) = sign::commit(dev, &mut OsRng);
  let device_share = sign::sign_event(dev, dn, event, &dc, &server_commitment).unwrap();
  let event_id = event.id();
  // Server: T1, then the id.
  let nonce = PersistedSignNonce::open(stored.as_bytes(), &job.binding(srv)).unwrap();
  let server_share = sign::sign_event_id(srv, nonce, &event_id, &dc, &server_commitment).unwrap();
  let sig = sign::aggregate_id(
    srv,
    &event_id,
    &dc,
    &server_commitment,
    &device_share,
    &server_share,
  )
  .unwrap();
  // Device: the returned `UserSignature` checked against its own event.
  verify_signature(event, dev.public_key(), event_id, sig).unwrap()
}

#[test]
fn a_signs_a_user_event_from_its_id_on_the_server() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let signed = sign_user_event(&dev, &srv, &note(dev.public_key(), "only the id"));
  assert!(nostr_verify(&signed));
  signed.verify(dev.public_key()).unwrap();
}

#[test]
fn the_server_signs_an_id_only_with_a_and_its_job_nonce() {
  let (a_dev, a_srv) = dkg_pair(KeyPurpose::User);
  let (_, b_srv) = dkg_pair(KeyPurpose::Signer);
  let (_, other_srv) = dkg_pair(KeyPurpose::User);
  let event = note(a_dev.public_key(), "x");
  let id = event.id();
  let job = Job::new();
  let (_, dc) = sign::commit(&a_dev, &mut OsRng);

  // B's server share: refused, B signs whole events only.
  let (b_nonce, b_commitment) = commit_for_job(&b_srv, job.account, job.id, 1, &mut OsRng).unwrap();
  let b_nonce = PersistedSignNonce::open(b_nonce.as_bytes(), &job.binding(&b_srv)).unwrap();
  assert!(matches!(
    sign::sign_event_id(&b_srv, b_nonce, &id, &dc, &b_commitment),
    Err(Error::PurposeMismatch)
  ));
  // A's device share: refused.
  let (a_nonce, a_commitment) = commit_for_job(&a_srv, job.account, job.id, 1, &mut OsRng).unwrap();
  let opened = PersistedSignNonce::open(a_nonce.as_bytes(), &job.binding(&a_srv)).unwrap();
  assert!(matches!(
    sign::sign_event_id(&a_dev, opened, &id, &dc, &a_commitment),
    Err(Error::WrongRole(_))
  ));
  // A nonce of another A pair (another device's lease): refused.
  let (o_nonce, o_commitment) =
    commit_for_job(&other_srv, job.account, job.id, 1, &mut OsRng).unwrap();
  let o_nonce = PersistedSignNonce::open(o_nonce.as_bytes(), &job.binding(&other_srv)).unwrap();
  assert!(sign::sign_event_id(&a_srv, o_nonce, &id, &dc, &o_commitment).is_err());
  // A B nonce cannot become an A nonce; an A nonce cannot go to sign_event.
  let (b2, _) = commit_for_job(&b_srv, job.account, job.id, 2, &mut OsRng).unwrap();
  let b2 = PersistedSignNonce::open(
    b2.as_bytes(),
    &SignNonceBinding {
      fence: 2,
      ..job.binding(&b_srv)
    },
  )
  .unwrap();
  assert!(sign::sign_event_id(&a_srv, b2, &id, &dc, &a_commitment).is_err());
  let (a2, _) = commit_for_job(&a_srv, job.account, job.id, 2, &mut OsRng).unwrap();
  let a2 = PersistedSignNonce::open(
    a2.as_bytes(),
    &SignNonceBinding {
      fence: 2,
      ..job.binding(&a_srv)
    },
  )
  .unwrap();
  assert!(matches!(
    a2.into_signer_nonce(),
    Err(Error::PurposeMismatch)
  ));
  // `aggregate_id` is for A only (checked before anything else).
  let (dn, dc) = sign::commit(&a_dev, &mut OsRng);
  let ds = sign::sign_event(&a_dev, dn, &event, &dc, &a_commitment).unwrap();
  assert!(matches!(
    sign::aggregate_id(&b_srv, &id, &dc, &b_commitment, &ds, &ds),
    Err(Error::PurposeMismatch)
  ));
}

/// The device's share and the server's must be over the same id: a server
/// that signs another id (or a device that sends another one) gets no
/// signature.
#[test]
fn the_shares_must_cover_one_id() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "agreed");
  let other = note(dev.public_key(), "not agreed");
  let job = Job::new();
  let (stored, sc) = commit_for_job(&srv, job.account, job.id, 1, &mut OsRng).unwrap();
  let (dn, dc) = sign::commit(&dev, &mut OsRng);
  let ds = sign::sign_event(&dev, dn, &event, &dc, &sc).unwrap();
  let nonce = PersistedSignNonce::open(stored.as_bytes(), &job.binding(&srv)).unwrap();
  let ss = sign::sign_event_id(&srv, nonce, &other.id(), &dc, &sc).unwrap();
  assert!(sign::aggregate_id(&srv, &other.id(), &dc, &sc, &ds, &ss).is_err());
  assert!(sign::aggregate_id(&srv, &event.id(), &dc, &sc, &ds, &ss).is_err());
}

/// The device never signs kind 24133 with A, nor someone else's event; it
/// has no id-only entry (the id always comes from the event).
#[test]
fn the_device_checks_a_s_policy_on_the_whole_event() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let job = Job::new();
  let (_stored, sc) = commit_for_job(&srv, job.account, job.id, 1, &mut OsRng).unwrap();
  let (dn, dc): (_, Commitment) = sign::commit(&dev, &mut OsRng);
  assert!(matches!(
    sign::sign_event(&dev, dn, &nip46(dev.public_key()), &dc, &sc),
    Err(Error::Policy(_))
  ));
  let (dn, dc) = sign::commit(&dev, &mut OsRng);
  let stranger = super::rime_pk(&nostr::prelude::Keys::generate().public_key());
  assert!(matches!(
    sign::sign_event(&dev, dn, &note(stranger, "not mine"), &dc, &sc),
    Err(Error::Policy(_))
  ));
}

/// U1-f: a signature fixed by an earlier lease is used only if it is over
/// this event's id and verifies under A.
#[test]
fn a_fixed_signature_is_checked_against_the_device_s_own_event() {
  let (dev, srv) = dkg_pair(KeyPurpose::User);
  let event = note(dev.public_key(), "the request's event");
  let signed = sign_user_event(&dev, &srv, &event);
  // Another event A really signed: its id and signature are genuine, but not
  // this event's.
  let earlier = sign_user_event(&dev, &srv, &note(dev.public_key(), "an earlier event"));
  assert!(matches!(
    verify_signature(&event, dev.public_key(), earlier.id, earlier.sig),
    Err(Error::InvalidSignature)
  ));
  // This id with another signature, a flipped bit, another key.
  assert!(verify_signature(&event, dev.public_key(), signed.id, earlier.sig).is_err());
  let mut flipped = signed.sig;
  flipped[63] ^= 1;
  assert!(verify_signature(&event, dev.public_key(), signed.id, flipped).is_err());
  let (b_dev, _) = dkg_pair(KeyPurpose::Signer);
  assert!(matches!(
    verify_signature(&event, b_dev.public_key(), signed.id, signed.sig),
    Err(Error::Policy(_))
  ));
  // A `SignedEvent` whose content was changed after signing.
  let mut changed = signed.clone();
  changed.event.content.push('!');
  assert!(changed.verify(dev.public_key()).is_err());
  // A single-key BIP-340 signature (k256's own signer) verifies too.
  let key = k256::schnorr::SigningKey::random(&mut OsRng);
  let pk = crate::PublicKey::from_bytes(key.verifying_key().to_bytes().into()).unwrap();
  let single = note(pk, "single key");
  let sig = key.sign_raw(&single.id(), &[0; 32]).unwrap().to_bytes();
  verify_signature(&single, pk, single.id(), sig).unwrap();
}
