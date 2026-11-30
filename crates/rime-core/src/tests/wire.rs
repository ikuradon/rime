//! U1-a: every message survives its encoding in a real run, and the
//! decoders accept exactly one form (header, length bound, canonical
//! points and scalars, list counts, no trailing bytes).

use k256::elliptic_curve::Field;
use k256::{ProjectivePoint, Scalar};
use rand_core::OsRng;

use super::reshare::known_for;
use super::{MemoryStore, dkg_context, dkg_pair, note, rand32, registry};
use crate::dkg::{self, Round1Package, Round2Package};
use crate::ecdh::{self, Partial};
use crate::import::{self, ForServerImport, ImportContext};
use crate::point;
use crate::reshare::{
  self, Activation, Challenge, EnrollmentContext, ForNewDevice, ForServer, MAX_KNOWN_SHARES,
  ServerCommitment, ServerToNewDevice,
};
use crate::share::{KeyPurpose, PublicKey, Role};
use crate::sign::{self, Commitment, SignatureShare};
use crate::storage_check::{self, StorageChallenge, StorageCheck};
use crate::wire::{HEADER_LEN, Wire};
use crate::{Error, Zeroizing};

fn round_trip<T: Wire>(value: &T) -> T {
  let bytes = value.to_bytes().unwrap();
  assert!(
    bytes.len() <= T::MAX_LEN,
    "{} > {}",
    bytes.len(),
    T::MAX_LEN
  );
  let back = T::from_bytes(&bytes).unwrap();
  assert_eq!(*back.to_bytes().unwrap(), *bytes, "re-encodes the same");
  // Framing: trailing bytes, a cut, another kind, another version, more
  // than the bound.
  let mut longer = bytes.to_vec();
  longer.push(0);
  assert!(T::from_bytes(&longer).is_err());
  assert!(T::from_bytes(&bytes[..bytes.len() - 1]).is_err());
  let mut kind = bytes.to_vec();
  kind[4] ^= 0x7f;
  assert!(T::from_bytes(&kind).is_err());
  let mut version = bytes.to_vec();
  version[5] = 2;
  assert!(T::from_bytes(&version).is_err());
  let mut magic = bytes.to_vec();
  magic[0] = b'R';
  assert!(T::from_bytes(&magic).is_err());
  assert!(T::from_bytes(&vec![0; T::MAX_LEN + 1]).is_err());
  back
}

fn random_point() -> ProjectivePoint {
  ProjectivePoint::GENERATOR * Scalar::random(&mut OsRng)
}

/// A DKG run where every package crosses as bytes, then the storage check
/// as bytes, and a signature whose commitments and shares cross as bytes.
#[test]
fn a_dkg_and_a_signature_run_over_the_wire() {
  let ctx = dkg_context(KeyPurpose::User);
  let (d1, dr1) = dkg::part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let (s1, sr1) = dkg::part1(&ctx, Role::Server, &mut OsRng).unwrap();
  let dr1 = round_trip(&dr1);
  let sr1 = round_trip(&sr1);
  let (d2, dr2) = dkg::part2(d1, &sr1).unwrap();
  let (s2, sr2) = dkg::part2(s1, &dr1).unwrap();
  let dr2: Round2Package = round_trip(&dr2);
  let sr2: Round2Package = round_trip(&sr2);
  let device = dkg::part3(d2, &sr2).unwrap();
  let mut enrollment = dkg::server_part3(s2, &dr2).unwrap();

  let Challenge::Check(challenge) = enrollment
    .storage_challenge(&registry(), &mut OsRng)
    .unwrap()
  else {
    panic!("pending");
  };
  let challenge: StorageChallenge = round_trip(&*challenge);
  let check = storage_check::store_and_respond(
    &device.share,
    &mut MemoryStore::default(),
    &device.binding,
    &challenge,
    &mut OsRng,
  )
  .unwrap();
  let check: StorageCheck = round_trip(&check);
  let Activation::Prepared(prepared) = enrollment.activate(&check, &registry()).unwrap() else {
    panic!("pending");
  };
  let server = enrollment.mark_stored(*prepared).unwrap();

  let event = note(device.share.public_key(), "over the wire");
  let (dn, dc) = sign::commit(&device.share, &mut OsRng);
  let (sn, sc) = sign::commit(&server, &mut OsRng);
  let dc: Commitment = round_trip(&dc);
  let sc: Commitment = round_trip(&sc);
  let ds = sign::sign_event(&device.share, dn, &event, &dc, &sc).unwrap();
  let ss = sign::sign_event(&server, sn, &event, &dc, &sc).unwrap();
  let ds: SignatureShare = round_trip(&ds);
  let ss: SignatureShare = round_trip(&ss);
  let signed = sign::aggregate(&device.share, &event, &dc, &sc, &ds, &ss).unwrap();
  assert!(super::nostr_verify(&signed));
}

/// A reshare where D1's and the server's messages cross as bytes, and D2
/// reads the context out of `ForNewDevice` (the accessor D2's pairing
/// session uses).
#[test]
fn a_reshare_runs_over_the_wire() {
  let (d1, s1) = dkg_pair(KeyPurpose::Signer);
  let known = known_for(&d1, &[]);
  let ctx = EnrollmentContext {
    account: rand32(),
    purpose: KeyPurpose::Signer,
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: rand32(),
    new_device_key: PublicKey::from_bytes(point::x_only(&random_point())).unwrap(),
    known_shares: reshare::known_shares_digest(&known).unwrap(),
  };
  let ctx = round_trip(&ctx);
  let (state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let commitment: ServerCommitment = round_trip(&commitment);
  let (for_new, for_server) =
    reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let for_new: ForNewDevice = round_trip(&for_new);
  assert_eq!(for_new.context(), &ctx);
  let for_server: ForServer = round_trip(&for_server);
  let (_enrollment, to_new) = reshare::server_respond(&s1, state, for_server).unwrap();
  let to_new: ServerToNewDevice = round_trip(&to_new);
  let d2 = reshare::new_device_finish(&ctx, for_new, to_new).unwrap();
  assert_eq!(d2.public_key(), d1.public_key());
}

#[test]
fn an_import_and_an_ecdh_partial_run_over_the_wire() {
  let keys = nostr::prelude::Keys::generate();
  let nsec = nostr::prelude::ToBech32::to_bech32(keys.secret_key()).unwrap();
  let (account, enrollment_id) = (rand32(), rand32());
  let imported = import::import_nsec(
    Zeroizing::new(nsec),
    account,
    enrollment_id,
    super::ORIGIN,
    super::EXPIRES,
    &mut OsRng,
  )
  .unwrap();
  let context: ImportContext = round_trip(&imported.context);
  assert_eq!(context, imported.context);
  let for_server: ForServerImport = round_trip(&imported.for_server);
  let mut enrollment = import::server_accept_import(&account, &enrollment_id, for_server).unwrap();
  let server = super::activate_and_store(
    &mut enrollment,
    &imported.device,
    &context.binding(),
    &registry(),
  )
  .unwrap();

  let peer = PublicKey::from_bytes(point::x_only(&random_point())).unwrap();
  let partial = ecdh::server_partial(&server, peer, &mut OsRng).unwrap();
  let bytes = partial.to_bytes().unwrap();
  assert_eq!(bytes.len(), Partial::MAX_LEN);
  let again = Partial::from_bytes(peer, &bytes).unwrap();
  ecdh::device_complete(&imported.device, peer, &again).unwrap();
  let mut longer = bytes.clone();
  longer.push(0);
  assert!(Partial::from_bytes(peer, &longer).is_err());
  let mut other_kind = bytes;
  other_kind[4] = crate::wire::Kind::Commitment as u8;
  assert!(Partial::from_bytes(peer, &other_kind).is_err());
}

/// Points must be canonical compressed SEC1: no `0x04`/`0x05`/other tags,
/// no identity, no x off the curve.
#[test]
fn points_and_scalars_have_one_encoding() {
  let s = ServerToNewDevice {
    ctx_digest: [3; 32],
    epsilon: Zeroizing::new(Scalar::from(5u64)),
    server_share: random_point(),
  };
  let bytes = s.to_bytes().unwrap();
  let point_at = HEADER_LEN + 64;
  for tag in [0x00, 0x04, 0x05, 0x06, 0x07] {
    let mut bad = bytes.to_vec();
    bad[point_at] = tag;
    assert!(ServerToNewDevice::from_bytes(&bad).is_err(), "tag {tag}");
  }
  // An x with no curve point (x = 5 is not on secp256k1... find one).
  let mut off_curve = bytes.to_vec();
  let mut x = [0u8; 32];
  for candidate in 0u8..=255 {
    x[31] = candidate;
    if point::lift_x(&x).is_err() {
      break;
    }
  }
  off_curve[point_at + 1..point_at + 33].copy_from_slice(&x);
  assert!(ServerToNewDevice::from_bytes(&off_curve).is_err());
  // A scalar at or above the group order.
  let mut big = bytes.to_vec();
  big[HEADER_LEN + 32..HEADER_LEN + 64].copy_from_slice(&[0xff; 32]);
  assert!(ServerToNewDevice::from_bytes(&big).is_err());
  // The group order itself.
  let n = hex::decode("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141").unwrap();
  big[HEADER_LEN + 32..HEADER_LEN + 64].copy_from_slice(&n);
  assert!(ServerToNewDevice::from_bytes(&big).is_err());
}

/// The known-share list is bounded before anything is allocated, and its
/// count must match the bytes.
#[test]
fn the_known_share_list_is_bounded_and_counted() {
  let (d1, s1) = dkg_pair(KeyPurpose::User);
  let known = known_for(&d1, &[]);
  let ctx = EnrollmentContext {
    account: rand32(),
    purpose: KeyPurpose::User,
    group_key: d1.public_key(),
    source_pair: d1.pair_id(),
    enrollment_id: rand32(),
    new_device_key: PublicKey::from_bytes(point::x_only(&random_point())).unwrap(),
    known_shares: reshare::known_shares_digest(&known).unwrap(),
  };
  let (_state, commitment) = reshare::server_commit(&s1, &ctx, &known, &mut OsRng).unwrap();
  let (for_new, _) = reshare::device_start(&d1, &ctx, commitment, &known, &mut OsRng).unwrap();
  let bytes = for_new.to_bytes().unwrap();
  let count_at = bytes.len() - 33 - 2;
  assert_eq!(&bytes[count_at..count_at + 2], &[0, 1]);

  // Count says 2, one entry follows.
  let mut short = bytes.to_vec();
  short[count_at + 1] = 2;
  assert!(ForNewDevice::from_bytes(&short).is_err());
  // Count above the limit (refused before reading entries).
  let mut over = bytes.to_vec();
  let too_many = u16::try_from(MAX_KNOWN_SHARES + 1).unwrap().to_be_bytes();
  over[count_at..count_at + 2].copy_from_slice(&too_many);
  assert!(matches!(
    ForNewDevice::from_bytes(&over),
    Err(Error::Encoding("too many known shares"))
  ));
  // An entry that is not a point.
  let mut bad_entry = bytes.to_vec();
  let last = bad_entry.len() - 33;
  bad_entry[last] = 0x05;
  assert!(ForNewDevice::from_bytes(&bad_entry).is_err());
  // The full list fits the bound.
  let full: Vec<[u8; 33]> = (0..MAX_KNOWN_SHARES)
    .map(|_| point::encode_point(&random_point()).unwrap())
    .collect();
  let mut max = for_new;
  max.known_device_shares = full;
  let encoded = max.to_bytes().unwrap();
  assert_eq!(encoded.len(), ForNewDevice::MAX_LEN);
  // Review of PR #9, (A) 4: written into a buffer sized for the largest
  // encoding, so it never grew (no copy of the secret left behind).
  assert_eq!(encoded.capacity(), ForNewDevice::MAX_LEN);
  ForNewDevice::from_bytes(&encoded).unwrap();
}

/// FROST's DKG blobs must re-encode identically, and round 1 must commit to
/// exactly two coefficients.
#[test]
fn dkg_packages_are_canonical() {
  let ctx = dkg_context(KeyPurpose::User);
  let (_state, r1) = dkg::part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let bytes = r1.to_bytes().unwrap();
  // A blob length that does not match.
  let mut bad_len = bytes.to_vec();
  bad_len[HEADER_LEN + 1] ^= 1;
  assert!(Round1Package::from_bytes(&bad_len).is_err());
  // Exact lengths: FROST's encodings of a 2-of-2 package.
  assert_eq!(r1.serialize().unwrap().len(), crate::wire::ROUND1_BLOB_LEN);
  // A 3-of-3 participant's package (three coefficients) is refused before
  // FROST decodes it (its length is not a 2-of-2 package's).
  let (_, wide) =
    frost_secp256k1_tr::keys::dkg::part1(Role::Device.identifier(), 3, 3, OsRng).unwrap();
  let wide = wide.to_bytes().unwrap();
  assert!(matches!(
    Round1Package::from_bytes(&wide),
    Err(Error::Encoding(_))
  ));
}

/// Issue #125: round 1's coefficient count (postcard varint right after
/// FROST's 5-byte header) is checked before FROST decodes the blob, so an
/// input of the right length whose count is not 2 never reaches FROST.
#[test]
fn round1_count_is_checked_before_frost_decodes() {
  let ctx = dkg_context(KeyPurpose::User);
  let (_state, r1) = dkg::part1(&ctx, Role::Device, &mut OsRng).unwrap();
  let bytes = r1.to_bytes().unwrap();
  // Message header, the blob's u16 length, then FROST's header.
  let count_at = HEADER_LEN + 2 + crate::wire::ROUND1_COUNT_AT;
  assert_eq!(bytes[count_at], 2, "the count FROST writes for 2-of-2");
  // 0 and 1: too few; 3: too many; 0x7f: large; 0x80 / 0xff: a varint that
  // continues (a large or overlong count); 0x82: a continuation byte whose
  // low 7 bits are 2 (a first byte with the continue bit set is refused).
  for count in [0u8, 1, 3, 0x7f, 0x80, 0x82, 0xff] {
    let mut bad = bytes.to_vec();
    bad[count_at] = count;
    assert_eq!(bad.len(), bytes.len());
    assert!(
      matches!(
        Round1Package::from_bytes(&bad),
        Err(Error::Encoding("round 1 coefficient count is not 2"))
      ),
      "count byte {count:#04x}"
    );
  }
  // The untouched package still decodes.
  Round1Package::from_bytes(&bytes).unwrap();
}

#[test]
fn commitments_refuse_bad_roles_and_points() {
  let (dev, _) = dkg_pair(KeyPurpose::User);
  let (_n, c) = sign::commit(&dev, &mut OsRng);
  let bytes = c.to_bytes().unwrap();
  let mut role = bytes.to_vec();
  role[HEADER_LEN] = 3;
  assert!(Commitment::from_bytes(&role).is_err());
  let mut point = bytes.to_vec();
  point[HEADER_LEN + 1] = 0x04;
  assert!(Commitment::from_bytes(&point).is_err());
}

/// A writer that must grow moves into a new buffer (the old one is a
/// wiped `Zeroizing`), and the bytes are unchanged.
#[test]
fn a_writer_grows_into_a_new_buffer() {
  let mut w = crate::wire::Writer::new(crate::wire::Kind::ForServer, 8);
  let before = w.capacity();
  w.bytes(&[7; 100]);
  assert!(w.capacity() > before);
  let bytes = w.finish();
  assert_eq!(&bytes[HEADER_LEN..], &[7; 100][..]);
}
