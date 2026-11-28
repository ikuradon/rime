use super::*;
use crate::channel::PairingPinData;
use crate::wire::Wire as _;
use rand_core::OsRng;

struct Fixture {
  sas: Vector,
  boxes: Vector,
  sender: DeviceKey,
  recipient: DeviceKey,
}

impl Fixture {
  fn load() -> Self {
    let sas = Vector::load();
    Self {
      sender: DeviceKey::generate(&mut sas.rng(&["device1"])),
      recipient: DeviceKey::generate(&mut sas.rng(&["device2"])),
      sas,
      boxes: Vector::load_pairing_b(),
    }
  }

  fn id(&self, field: &str) -> [u8; 32] {
    self.boxes.bytes(field).try_into().unwrap()
  }

  fn sealed(&self, field: &str) -> SealedBox {
    SealedBox::from_parts(
      channel::SEALED_BOX_VERSION,
      self.sender.public_key().to_bytes(),
      self.boxes.bytes(field),
    )
    .unwrap()
  }

  fn pin_data(&self) -> PairingPinData {
    PairingPinData {
      sender: self.sender.public_key(),
      account: self.sas.account(),
      user_enrollment_id: self.id("userEnrollment"),
      user_pair_id: PairId::from_bytes(self.id("retainedA")),
      user_group_key: PublicKey::from_bytes(self.id("userGroup")).unwrap(),
      signer_group_key: PublicKey::from_bytes(self.id("signerGroup")).unwrap(),
    }
  }

  fn verify_pin(&self, data: PairingPinData, user: &crate::PairShare) -> Result<PairingPin> {
    let pin = self.pin_data();
    PairingPin::verify(
      data,
      self.recipient.public_key(),
      user,
      Some((pin.user_enrollment_id, pin.user_pair_id)),
    )
  }

  fn ordinary(&self) -> (SasSource, SasRecipient) {
    let (d1, d2) = self.sas.confirmed();
    let SasPairing::Source(source) = d1.finish().unwrap() else {
      panic!("expected source");
    };
    let SasPairing::Recipient(recipient) = d2.finish().unwrap() else {
      panic!("expected recipient");
    };
    (source, recipient)
  }

  fn open_user(&self, recipient: &mut SasRecipient) -> OpenedBundle {
    recipient
      .open_bundle(
        &self.recipient,
        self.id("userEnrollment"),
        KeyPurpose::User,
        &self.sealed("userBox"),
        &self.boxes.bytes("userFromServer"),
      )
      .unwrap()
  }

  fn open_signer(&self, recipient: &mut SasRecipient, sealed: &SealedBox) -> Result<OpenedBundle> {
    recipient.open_bundle(
      &self.recipient,
      self.id("signerEnrollment"),
      KeyPurpose::Signer,
      sealed,
      &self.boxes.bytes("signerFromServer"),
    )
  }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ordinary_and_pinned_modes_match_independent_vectors_and_reject_each_others_boxes() {
  let f = Fixture::load();
  let (source, mut ordinary) = f.ordinary();
  let user = f.open_user(&mut ordinary);
  assert_eq!(user.share.pair_id().to_bytes(), f.id("retainedA"));
  let (_, d2) = f.sas.confirmed();
  let pin = f.verify_pin(f.pin_data(), &user.share).unwrap();
  let mut pinned = d2.finish_with_pin(pin).unwrap();
  let signer = ForNewDevice::from_bytes(&f.boxes.bytes("signerFromSource")).unwrap();
  let b_only = source
    .seal_bundle_b(
      &f.sender,
      &signer,
      &user.anchor,
      user.share.pair_id(),
      &mut f.boxes.rng(&["signerOnlyNonce"]),
    )
    .unwrap();
  assert_eq!(b_only, f.sealed("signerOnlyBox"));
  assert_eq!(
    channel::open(
      &f.recipient,
      &b_only,
      &source.secret,
      &f.id("signerEnrollment")
    )
    .unwrap()
    .as_slice(),
    f.boxes.bytes("signerOnlyPlaintext")
  );
  let b_regular = source
    .seal_bundle(
      &f.sender,
      &signer,
      &user.anchor,
      &mut f.boxes.rng(&["signerNonce"]),
    )
    .unwrap();
  assert_eq!(b_regular, f.sealed("signerBox"));
  assert!(matches!(
    f.open_signer(&mut ordinary, &b_only),
    Err(Error::Encoding("another kind of message"))
  ));
  assert!(matches!(
    f.open_signer(&mut pinned, &b_regular),
    Err(Error::Encoding("another kind of message"))
  ));
  for (recipient, sealed) in [(&mut ordinary, &b_regular), (&mut pinned, &b_only)] {
    let opened = f.open_signer(recipient, sealed).unwrap();
    assert_eq!(opened.share.pair_id().to_bytes(), f.id("resultB"));
    assert_eq!(
      f.open_signer(recipient, sealed).unwrap().share.pair_id(),
      opened.share.pair_id()
    );
  }
  let user_bundle = ForNewDevice::from_bytes(&f.boxes.bytes("userFromSource")).unwrap();
  assert_eq!(
    source
      .seal_bundle(
        &f.sender,
        &user_bundle,
        &user.anchor,
        &mut f.boxes.rng(&["userNonce"])
      )
      .unwrap(),
    f.sealed("userBox")
  );
  assert!(matches!(
    source.seal_bundle_b(
      &f.sender,
      &user_bundle,
      &user.anchor,
      user.share.pair_id(),
      &mut f.boxes.rng(&[])
    ),
    Err(Error::Channel("B-only envelope requires signer purpose"))
  ));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn requires_current_active_a_and_matching_read_back_share() {
  let f = Fixture::load();
  let (_, mut ordinary) = f.ordinary();
  let user = f.open_user(&mut ordinary);
  let signer = f
    .open_signer(&mut ordinary, &f.sealed("signerBox"))
    .unwrap();
  let pin = f.pin_data();
  let recipient = f.recipient.public_key();
  let other_id = PairId::from_bytes([0xdf; 32]);
  for active in [
    None, // Revoked, expired, closed, or unconfirmed.
    Some(([0; 32], pin.user_pair_id)),
    Some((pin.user_enrollment_id, other_id)),
  ] {
    assert!(matches!(
      PairingPin::verify(pin, recipient, &user.share, active),
      Err(Error::Channel("active A does not match the pin"))
    ));
  }
  for (data, share) in [
    (pin, &signer.share),
    (
      PairingPinData {
        user_group_key: pin.signer_group_key,
        ..pin
      },
      &user.share,
    ),
    (
      PairingPinData {
        user_pair_id: other_id,
        ..pin
      },
      &user.share,
    ),
  ] {
    assert!(matches!(
      PairingPin::verify(
        data,
        recipient,
        share,
        Some((data.user_enrollment_id, data.user_pair_id))
      ),
      Err(Error::Channel("stored A does not match the pin"))
    ));
  }
  for data in [
    PairingPinData {
      sender: recipient,
      ..pin
    },
    PairingPinData {
      account: [0; 32],
      ..pin
    },
  ] {
    let (_, d2) = f.sas.confirmed();
    assert!(matches!(
      d2.finish_with_pin(f.verify_pin(data, &user.share).unwrap()),
      Err(Error::Channel(
        "pin differs from the verified source or account"
      ))
    ));
  }
  let (d1, d2) = f.sas.compare();
  for attempt in [d1, d2] {
    assert!(
      attempt
        .finish_with_pin(f.verify_pin(pin, &user.share).unwrap())
        .is_err()
    );
  }
  assert!(
    PairingSession::new_with_pin(
      &f.sender,
      f.verify_pin(pin, &user.share).unwrap(),
      &mut f.boxes.rng(&[])
    )
    .is_err()
  );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pinned_qr_checks_authenticated_envelope_before_reshare_and_never_falls_back() {
  let f = Fixture::load();
  let (_, mut ordinary) = f.ordinary();
  let user = f.open_user(&mut ordinary);
  let pin = f.pin_data();
  // Supply the same key to a fresh QR pinned recipient as an independent run.
  let mut pinned = PairingSession::new_with_pin(
    &f.recipient,
    f.verify_pin(pin, &user.share).unwrap(),
    &mut f.sas.rng(&["p"]),
  )
  .unwrap();
  let id = f.id("signerEnrollment");
  let plain = f.boxes.bytes("signerOnlyPlaintext");
  let wrong_sender = DeviceKey::generate(&mut f.sas.rng(&["ephemeral1"]));
  let make_box = |from: &DeviceKey, content: &[u8]| {
    channel::seal(
      from,
      f.recipient.public_key(),
      pinned.pairing_secret(),
      &id,
      content,
      &mut OsRng,
    )
    .unwrap()
  };
  let mut trailing = plain.clone();
  trailing.push(0);
  let mutate = |offset: usize, replacement: &[u8]| {
    let mut changed = plain.clone();
    changed[offset..offset + replacement.len()].copy_from_slice(replacement);
    changed
  };
  // The ForNewDevice wire message follows the header, pair ID and blob length.
  let ctx = crate::wire::HEADER_LEN + 32 + 2 + crate::wire::HEADER_LEN;
  let examples = [
    (
      make_box(&wrong_sender, &plain),
      Error::Channel("not the verified sender"),
    ),
    (
      make_box(&f.sender, &mutate(4, &[0xff])),
      Error::Encoding("another kind of message"),
    ),
    (
      make_box(&f.sender, &mutate(6, &[0xdf; 32])),
      Error::Channel("retained A pair differs from the pin"),
    ),
    (
      make_box(&f.sender, &mutate(ctx, &[0; 32])),
      Error::Channel("not the verified account"),
    ),
    (
      make_box(&f.sender, &mutate(ctx + 32, &[1])),
      Error::Channel("bundle is for the other key"),
    ),
    (
      make_box(&f.sender, &mutate(ctx + 33, &pin.user_group_key.to_bytes())),
      Error::Channel("B group key differs from the pin"),
    ),
    (
      make_box(&f.sender, &trailing),
      Error::Encoding("trailing bytes"),
    ),
  ];
  for (sealed, expected) in examples {
    let err = pinned
      .open_bundle(&f.recipient, id, KeyPurpose::Signer, &sealed, &[])
      .unwrap_err();
    assert_eq!(err.to_string(), expected.to_string());
  }
  for (id, purpose) in [
    (pin.user_enrollment_id, KeyPurpose::Signer),
    (id, KeyPurpose::User),
  ] {
    assert!(matches!(
      pinned.open_bundle(&f.recipient, id, purpose, &f.sealed("signerOnlyBox"), &[]),
      Err(Error::Channel("expected a new B enrollment for the pin"))
    ));
  }
  assert_eq!(
    pinned
      .open_bundle(
        &f.recipient,
        id,
        KeyPurpose::Signer,
        &f.sealed("signerOnlyBox"),
        &f.boxes.bytes("signerFromServer")
      )
      .unwrap()
      .share
      .pair_id()
      .to_bytes(),
    f.id("resultB")
  );
}
