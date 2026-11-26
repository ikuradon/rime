//! Importing an existing `nsec` as the first pair of A: the key is the
//! original one (checked with the nostr crate), invalid input is refused
//! without echoing it, and the pair behaves like any other (storage check,
//! reshare, revocation, recovery kit).

use bech32::primitives::iter::{ByteIterExt, Fe32IterExt};
use bech32::{Bech32, Bech32m, Fe32, Hrp};
use k256::elliptic_curve::point::AffineCoordinates;
use k256::{ProjectivePoint, Scalar};
use nostr::prelude::{Keys, ToBech32};
use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;

use super::reshare::enroll;
use super::{activate_and_store, dkg_pair, nip46, nostr_verify, note, registry, sign_with};
use crate::import::{self, NsecImport};
use crate::point;
use crate::reshare::ServerEnrollment;
use crate::share::{KeyPurpose, PairShare, Role};
use crate::{Error, Result};

const ACCOUNT: [u8; 32] = [7; 32];

fn ids() -> [u8; 32] {
  let mut id = [0u8; 32];
  OsRng.fill_bytes(&mut id);
  id
}

fn import(nsec: &str, enrollment_id: [u8; 32]) -> Result<NsecImport> {
  import::import_nsec(
    Zeroizing::new(nsec.to_owned()),
    ACCOUNT,
    enrollment_id,
    super::ORIGIN,
    super::EXPIRES,
    &mut OsRng,
  )
}

/// Import, server acceptance and storage check: the device and server
/// shares of the active first pair.
pub(super) fn import_and_activate(nsec: &str) -> (PairShare, PairShare, ServerEnrollment) {
  let id = ids();
  let NsecImport {
    context,
    device,
    for_server,
    ..
  } = import(nsec, id).unwrap();
  let mut enrollment = import::server_accept_import(&ACCOUNT, &id, for_server).unwrap();
  assert!(!enrollment.is_active());
  let server =
    activate_and_store(&mut enrollment, &device, &context.binding(), &registry()).unwrap();
  assert!(enrollment.is_active());
  (device, server, enrollment)
}

/// Encodes arbitrary data with any prefix and checksum (for bad inputs).
fn encode<Ck: bech32::Checksum>(hrp: &str, data: &[u8]) -> String {
  let hrp = Hrp::parse(hrp).unwrap();
  let mut out = String::new();
  bech32::encode_lower_to_fmt::<Ck, _>(&mut out, hrp, data).unwrap();
  out
}

/// A fresh key with the requested parity of `x·G`'s y.
pub(super) fn keys_with_odd_y(odd: bool) -> Keys {
  loop {
    let keys = Keys::generate();
    let x = point::scalar_from_be(&keys.secret_key().secret_bytes()).unwrap();
    let y_odd = bool::from((ProjectivePoint::GENERATOR * *x).to_affine().y_is_odd());
    if y_odd == odd {
      return keys;
    }
  }
}

/// A is the original key (x-only, untweaked) for both parities of y; events
/// signed by the imported pair verify under the original npub with the
/// nostr crate; the two shares interpolate to the original secret (negated
/// for an odd y).
#[test]
fn imported_pair_signs_under_the_original_npub() {
  for odd in [false, true] {
    let keys = keys_with_odd_y(odd);
    let nsec = keys.secret_key().to_bech32().unwrap();
    let npub = keys.public_key().to_bech32().unwrap();
    let (device, server, enrollment) = import_and_activate(&nsec);

    assert_eq!(device.public_key().to_bytes(), keys.public_key().to_bytes());
    assert_eq!(server.public_key(), device.public_key());
    assert_eq!(device.purpose(), KeyPurpose::User);
    assert_eq!(enrollment.info().source_pair, None);
    assert_eq!(enrollment.info().result_pair, device.pair_id());

    let signed = sign_with(&device, &server, &note(device.public_key(), "imported")).unwrap();
    assert!(nostr_verify(&signed));
    let parsed = nostr::prelude::Event::from_json(signed.to_json()).unwrap();
    assert_eq!(parsed.pubkey.to_bech32().unwrap(), npub);
    assert_eq!(parsed.pubkey, keys.public_key());

    let x = *point::scalar_from_be(&keys.secret_key().secret_bytes()).unwrap();
    let interpolated =
      Scalar::from(2u64) * *device.secret_scalar().unwrap() - *server.secret_scalar().unwrap();
    assert_eq!(interpolated, if odd { -x } else { x }, "odd y: {odd}");
  }
}

/// Bech32 allows an all-upper-case string.
#[test]
fn upper_case_nsec_is_accepted() {
  let keys = Keys::generate();
  let nsec = keys.secret_key().to_bech32().unwrap().to_uppercase();
  let imported = import(&nsec, ids()).unwrap();
  assert_eq!(
    imported.device.public_key().to_bytes(),
    keys.public_key().to_bytes()
  );
}

/// Zero, the curve order and above, a wrong prefix, a bad checksum, Bech32m,
/// mixed case, wrong lengths, non-zero padding, whitespace and garbage are
/// refused with [`Error::Nsec`].
#[test]
fn invalid_nsecs_are_refused() {
  let order: [u8; 32] =
    hex::decode("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141")
      .unwrap()
      .try_into()
      .unwrap();
  let mut order_plus_one = order;
  order_plus_one[31] += 1;
  let valid = Keys::generate().secret_key().to_bech32().unwrap();
  let secret = Keys::generate().secret_key().secret_bytes();

  let mut bad_checksum = valid.clone().into_bytes();
  let last = bad_checksum.len() - 1;
  bad_checksum[last] = if bad_checksum[last] == b'q' {
    b'p'
  } else {
    b'q'
  };
  let bad_checksum = String::from_utf8(bad_checksum).unwrap();

  let mut mixed_case = valid.clone();
  mixed_case.replace_range(0..1, "N");

  // 32 bytes of data, but the 4 padding bits are not zero.
  let hrp = Hrp::parse("nsec").unwrap();
  let mut fes: Vec<Fe32> = secret.iter().copied().bytes_to_fes().collect();
  let tail = fes.pop().unwrap();
  fes.push(Fe32::try_from(tail.to_u8() | 1).unwrap());
  let bad_padding: String = fes
    .into_iter()
    .with_checksum::<Bech32>(&hrp)
    .chars()
    .collect();

  let cases = [
    ("zero", encode::<Bech32>("nsec", &[0; 32])),
    ("curve order", encode::<Bech32>("nsec", &order)),
    ("curve order + 1", encode::<Bech32>("nsec", &order_plus_one)),
    ("all ones", encode::<Bech32>("nsec", &[0xff; 32])),
    ("npub prefix", encode::<Bech32>("npub", &secret)),
    ("nsec1 lookalike prefix", encode::<Bech32>("nsecx", &secret)),
    ("bech32m", encode::<Bech32m>("nsec", &secret)),
    ("31 bytes", encode::<Bech32>("nsec", &secret[..31])),
    (
      "33 bytes",
      encode::<Bech32>("nsec", &[secret.as_slice(), &[1]].concat()),
    ),
    ("bad checksum", bad_checksum),
    ("mixed case", mixed_case),
    ("bad padding", bad_padding),
    ("leading space", format!(" {valid}")),
    ("trailing newline", format!("{valid}\n")),
    ("hex", hex::encode(secret)),
    ("empty", String::new()),
    ("prefix only", "nsec1".into()),
    ("too long", encode::<Bech32>("nsec", &[1; 50])),
  ];
  for (name, input) in &cases {
    let result = import(input, ids());
    assert!(
      matches!(result, Err(Error::Nsec(_))),
      "{name}: {:?}",
      result.map(|_| ())
    );
  }
}

/// Neither errors nor `Debug` output contain the input or a secret.
#[test]
fn errors_and_debug_show_no_secrets() {
  let keys = Keys::generate();
  let nsec = keys.secret_key().to_bech32().unwrap();
  let secret_hex = keys.secret_key().to_secret_hex();
  let data_part = &nsec[5..];

  let mut broken = nsec.clone().into_bytes();
  let i = broken.len() - 1;
  broken[i] = if broken[i] == b'q' { b'p' } else { b'q' };
  let broken = String::from_utf8(broken).unwrap();
  let err = import(&broken, ids()).map(|_| ()).unwrap_err();
  for text in [format!("{err}"), format!("{err:?}")] {
    assert!(
      !text.contains(&broken[5..]) && !text.contains(data_part),
      "{text}"
    );
  }

  let imported = import(&nsec, ids()).unwrap();
  let device_hex = hex::encode(imported.device.secret_scalar().unwrap().to_bytes());
  let server_hex = hex::encode(imported.for_server.secret_for_tests().to_bytes());
  let debug = format!("{imported:?}");
  for secret in [data_part, &secret_hex, &device_hex, &server_hex] {
    assert!(!debug.contains(secret), "{debug}");
  }
}

/// The server accepts the import only for the account and enrollment id it
/// issued, and only with consistent parts.
#[test]
fn server_checks_the_import() {
  let nsec = Keys::generate().secret_key().to_bech32().unwrap();
  let id = ids();

  let imported = import(&nsec, id).unwrap();
  assert!(import::server_accept_import(&[8; 32], &id, imported.for_server).is_err());
  let imported = import(&nsec, id).unwrap();
  assert!(import::server_accept_import(&ACCOUNT, &ids(), imported.for_server).is_err());

  let mut imported = import(&nsec, id).unwrap();
  imported.for_server.mismatch_secret_for_tests();
  assert!(import::server_accept_import(&ACCOUNT, &id, imported.for_server).is_err());
  let mut imported = import(&nsec, id).unwrap();
  imported.for_server.tamper_secret_for_tests();
  assert!(import::server_accept_import(&ACCOUNT, &id, imported.for_server).is_err());

  // Every import of the same key is a different pair of the same key.
  let first = import(&nsec, id).unwrap();
  let second = import(&nsec, id).unwrap();
  assert_eq!(first.device.public_key(), second.device.public_key());
  assert_ne!(first.device.pair_id(), second.device.pair_id());
}

/// The imported pair is an ordinary pair: it adds a device with the
/// existing reshare, is revoked on its own, and recovery kits are made from
/// and restored to it.
#[test]
fn imported_pair_takes_part_in_reshare_revocation_and_recovery() {
  let nsec = Keys::generate().secret_key().to_bech32().unwrap();
  let (d1, s1, _) = import_and_activate(&nsec);
  let key = d1.public_key();

  // Add a device.
  let (d2, s2) = enroll(&d1, &s1, &[]).unwrap();
  assert_eq!(d2.public_key(), key);
  assert!(nostr_verify(
    &sign_with(&d2, &s2, &note(key, "D2 of an imported key")).unwrap()
  ));

  // Recovery kit, from D2, with both earlier device shares in the list.
  let d1_share = d1.verifying_share(Role::Device).unwrap();
  let (kit_share, s_kit) = enroll(&d2, &s2, &[d1_share]).unwrap();
  let kit = kit_share.export_secret().unwrap();
  drop(kit_share);

  // Revoke the imported pair: the server drops s1. D1's share no longer
  // signs with any other pair's server share; D2 still signs.
  drop(s1);
  assert!(sign_with(&d1, &s2, &note(key, "revoked")).is_err());
  assert!(sign_with(&d1, &s_kit, &note(key, "revoked")).is_err());
  assert!(nostr_verify(
    &sign_with(&d2, &s2, &note(key, "after revocation")).unwrap()
  ));

  // Restore from the kit and add a device from it.
  let restored = PairShare::import_secret(&kit, KeyPurpose::User, key).unwrap();
  assert!(nostr_verify(
    &sign_with(&restored, &s_kit, &note(key, "restored")).unwrap()
  ));
  let known = [d1_share, d2.verifying_share(Role::Device).unwrap()];
  let (d3, s3) = enroll(&restored, &s_kit, &known).unwrap();
  assert!(nostr_verify(
    &sign_with(&d3, &s3, &note(key, "D3")).unwrap()
  ));
}

/// The import makes A only; B still comes from its own DKG, and the usual
/// per-key policy applies to the imported A.
#[test]
fn b_comes_from_its_own_dkg() {
  let nsec = Keys::generate().secret_key().to_bech32().unwrap();
  let (a_dev, a_srv, _) = import_and_activate(&nsec);
  let (b_dev, b_srv) = dkg_pair(KeyPurpose::Signer);
  assert_ne!(a_dev.public_key(), b_dev.public_key());
  assert!(nostr_verify(
    &sign_with(&b_dev, &b_srv, &nip46(b_dev.public_key())).unwrap()
  ));
  assert!(matches!(
    sign_with(&a_dev, &a_srv, &nip46(a_dev.public_key())),
    Err(Error::Policy(_))
  ));
}
