//! Sealed boxes between devices, and the new device's side of pairing
//! (`docs/architecture.md` 4.5, U1-d).
//!
//! D2 shows a QR code with its device key `K2` and a fresh 32-byte
//! [`PairingSecret`]; D1 scans it. For each enrollment (A and B) D1 seals
//! its `ForNewDevice` to `K2` with [`seal`], the server relays the box, and
//! D2 opens it in a [`PairingSession`], which checks what D1 sent against
//! what D2 itself knows before it finishes the reshare.
//!
//! **REVIEW: own construction (small), from standard parts.**
//!
//! - Key: `HKDF-SHA256(salt = pairing_secret, ikm = x(k1·K2), info =
//!   "rime/pair/v1" ‖ enrollment_id ‖ sender key ‖ recipient key)`, 32
//!   bytes. Only whoever holds `k1` or `k2` **and** the pairing secret (the
//!   QR code, never sent to the server) gets the key; the enrollment id and
//!   both keys in `info` bind it to one enrollment and one direction.
//! - Encryption: the NIP-44 v2 construction on bytes (`ChaCha20`, HMAC-SHA256
//!   over nonce and ciphertext, NIP-44 padding, random 32-byte nonce) with
//!   that key as the conversation key (`nip44::seal_raw`). The key type is
//!   private to this module, so it cannot be used with A's or B's NIP-44
//!   functions, nor theirs here.
//! - Framing: `"rime" ‖ kind ‖ version ‖ nonce ‖ ciphertext ‖ mac`. The
//!   sender key travels next to it ([`SealedBox::sender`]) and is in the key
//!   derivation: a box re-labelled with another sender does not open.
//!
//! What the box proves to D2: whoever sealed it knew the pairing secret and
//! the secret of the sender key it names. It does not say which device that
//! is; [`PairingSession`] requires both of D2's boxes (A and B) to name the
//! same sender and account, and the WebApp shows them to the user.

use hkdf::Hkdf;
use rand_core::{CryptoRng, RngCore};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::device_key::DeviceKey;
use crate::error::{Error, Result};
use crate::nip44;
use crate::reshare::{EnrollmentContext, ForNewDevice, ServerToNewDevice, new_device_finish};
use crate::share::{KeyPurpose, PairId, PairShare, PublicKey, Role};
use crate::storage_check::EnrollmentBinding;
use crate::sync::TrustAnchor;
use crate::wire::{HEADER_LEN, Kind, Reader, Wire, Writer};

/// Most plaintext bytes in one box (a `ForNewDevice` with the full list of
/// known shares is about 34 KiB). Keeps the base64 of a box well under the
/// API's body limit.
pub const MAX_SEALED_PLAINTEXT: usize = 40 * 1024;

/// Longest box ciphertext: header, nonce, padded plaintext (NIP-44 pads
/// 40 KiB to itself plus the 2-byte prefix), MAC.
pub const MAX_SEALED_LEN: usize = HEADER_LEN + 32 + 2 + MAX_SEALED_PLAINTEXT + 32;

/// Version of [`SealedBox`] (as `rime_api::SealedBox::v`).
pub const SEALED_BOX_VERSION: u8 = 1;

/// The pairing secret from D2's QR code: 32 random bytes, only for D1.
/// Zeroized on drop; not `Clone`.
pub struct PairingSecret(Zeroizing<[u8; 32]>);

impl std::fmt::Debug for PairingSecret {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.write_str("PairingSecret(<redacted>)")
  }
}

impl PairingSecret {
  /// A fresh secret (D2, when it shows the QR code).
  pub fn generate<R: RngCore + CryptoRng>(rng: &mut R) -> Self {
    let mut secret = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(secret.as_mut_slice());
    Self(secret)
  }

  /// The secret read from a QR code (D1).
  pub fn from_bytes(bytes: Zeroizing<[u8; 32]>) -> Self {
    Self(bytes)
  }

  /// The bytes, for the QR code only.
  pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
    self.0.clone()
  }
}

/// A box sealed from one device key to another. The server relays it and
/// cannot read or change it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SealedBox {
  sender: PublicKey,
  ciphertext: Vec<u8>,
}

impl SealedBox {
  /// A box as received (`rime_api::SealedBox`: its `v` must be
  /// [`SEALED_BOX_VERSION`]).
  ///
  /// # Errors
  ///
  /// [`Error::Channel`] for another version or a ciphertext longer than
  /// [`MAX_SEALED_LEN`]; [`Error::InvalidPublicKey`] for a sender that is not
  /// a key.
  pub fn from_parts(version: u8, sender: [u8; 32], ciphertext: Vec<u8>) -> Result<Self> {
    if version != SEALED_BOX_VERSION {
      return Err(Error::Channel("unknown sealed box version"));
    }
    if ciphertext.len() > MAX_SEALED_LEN {
      return Err(Error::Channel("sealed box too long"));
    }
    Ok(Self {
      sender: PublicKey::from_bytes(sender)?,
      ciphertext,
    })
  }

  /// The device key that sealed it (as claimed; [`open`] fails unless it
  /// is the real sender).
  pub const fn sender(&self) -> PublicKey {
    self.sender
  }

  /// The sealed bytes.
  pub fn ciphertext(&self) -> &[u8] {
    &self.ciphertext
  }
}

/// The key of one box direction. Private to this module.
struct ChannelKey(Zeroizing<[u8; 32]>);

fn channel_key(
  own: &DeviceKey,
  peer: PublicKey,
  sender: PublicKey,
  recipient: PublicKey,
  pairing_secret: &PairingSecret,
  enrollment_id: &[u8; 32],
) -> Result<ChannelKey> {
  if sender == recipient {
    return Err(Error::Channel("a box is between two device keys"));
  }
  let shared = own.ecdh_x(peer)?;
  let hk = Hkdf::<Sha256>::new(Some(pairing_secret.0.as_slice()), shared.as_slice());
  let mut info = Vec::with_capacity(12 + 32 * 3);
  info.extend_from_slice(b"rime/pair/v1");
  info.extend_from_slice(enrollment_id);
  info.extend_from_slice(&sender.to_bytes());
  info.extend_from_slice(&recipient.to_bytes());
  let mut key = Zeroizing::new([0u8; 32]);
  hk.expand(&info, key.as_mut_slice())
    .map_err(|_| Error::Channel("key derivation"))?;
  Ok(ChannelKey(key))
}

/// Seals `plaintext` from `from` to the device key `to`, for one
/// enrollment, with the pairing secret both sides hold.
///
/// # Errors
///
/// [`Error::Channel`] for an empty or too long plaintext, or `to` equal to
/// `from`'s own key.
pub fn seal<R: RngCore + CryptoRng>(
  from: &DeviceKey,
  to: PublicKey,
  pairing_secret: &PairingSecret,
  enrollment_id: &[u8; 32],
  plaintext: &[u8],
  rng: &mut R,
) -> Result<SealedBox> {
  if plaintext.is_empty() || plaintext.len() > MAX_SEALED_PLAINTEXT {
    return Err(Error::Channel("plaintext length"));
  }
  let sender = from.public_key();
  let key = channel_key(from, to, sender, to, pairing_secret, enrollment_id)?;
  let mut nonce = [0u8; 32];
  rng.fill_bytes(&mut nonce);
  let sealed =
    nip44::seal_raw(&key.0, plaintext, &nonce).map_err(|_| Error::Channel("encryption"))?;
  let mut w = Writer::new(Kind::Sealed, HEADER_LEN + sealed.len());
  w.bytes(&sealed);
  Ok(SealedBox {
    sender,
    ciphertext: w.finish().to_vec(),
  })
}

/// Opens a box sealed to `to` for `enrollment_id` with the pairing secret.
/// The plaintext is returned in a wiped buffer.
///
/// # Errors
///
/// [`Error::Channel`] if the box does not open: another recipient, sender,
/// pairing secret or enrollment, or changed bytes (one error for all).
pub fn open(
  to: &DeviceKey,
  sealed: &SealedBox,
  pairing_secret: &PairingSecret,
  enrollment_id: &[u8; 32],
) -> Result<Zeroizing<Vec<u8>>> {
  const FAIL: Error = Error::Channel("box does not open");
  let mut r = Reader::open(&sealed.ciphertext, Kind::Sealed, MAX_SEALED_LEN).map_err(|_| FAIL)?;
  let body = r.take(r.remaining()).map_err(|_| FAIL)?;
  r.finish().map_err(|_| FAIL)?;
  let recipient = to.public_key();
  let key = channel_key(
    to,
    sealed.sender,
    sealed.sender,
    recipient,
    pairing_secret,
    enrollment_id,
  )?;
  nip44::open_raw(&key.0, body).map_err(|_| FAIL)
}

/// One reshare bundle opened and finished by the new device.
#[derive(Debug)]
pub struct OpenedBundle {
  /// The new device's share of the new pair: store it and answer the
  /// storage check with it (`storage_check::store_and_respond_async`).
  pub share: PairShare,
  /// The context D1 sealed (checked against the share and the server's
  /// message).
  pub context: EnrollmentContext,
  /// What the storage check is bound to.
  pub binding: EnrollmentBinding,
  /// The device key that sealed the box (D1).
  pub sender: PublicKey,
  /// D1's trust anchor for the permission log: where this device starts
  /// authenticating checkpoint authors (`sync::TrustAnchor`). A recovery
  /// kit writes it into its file.
  pub anchor: TrustAnchor,
}

const BUNDLE_MAX_LEN: usize = HEADER_LEN + 2 + ForNewDevice::MAX_LEN + TrustAnchor::MAX_LEN;
const BUNDLE_B_MAX_LEN: usize = BUNDLE_MAX_LEN + 32;
const _: () = assert!(BUNDLE_B_MAX_LEN <= MAX_SEALED_PLAINTEXT);

/// Seals what D1 sends the new device for one enrollment: its
/// `ForNewDevice` and its trust anchor for the permission log (the anchor
/// must be for the same account).
///
/// # Errors
///
/// [`Error::Channel`] for an anchor of another account; as [`seal`].
pub fn seal_bundle<R: RngCore + CryptoRng>(
  from: &DeviceKey,
  to: PublicKey,
  pairing_secret: &PairingSecret,
  for_new_device: &ForNewDevice,
  anchor: &TrustAnchor,
  rng: &mut R,
) -> Result<SealedBox> {
  seal_envelope(from, to, pairing_secret, for_new_device, anchor, None, rng)
}

/// Seals a B-only reshare, naming the retained A from D1's previous enrollment
/// record. The caller must match that record to the active A in the fresh
/// device listing and confirm the old B is closed before starting B.
///
/// # Errors
///
/// Fails for a non-B enrollment or on the same conditions as [`seal_bundle`].
pub fn seal_bundle_b(
  from: &DeviceKey,
  to: PublicKey,
  pairing_secret: &PairingSecret,
  for_new_device: &ForNewDevice,
  anchor: &TrustAnchor,
  retained_a: PairId,
  rng: &mut (impl RngCore + CryptoRng),
) -> Result<SealedBox> {
  if for_new_device.context().purpose != KeyPurpose::Signer {
    return Err(Error::Channel("B-only envelope requires signer purpose"));
  }
  seal_envelope(
    from,
    to,
    pairing_secret,
    for_new_device,
    anchor,
    Some(retained_a),
    rng,
  )
}

fn seal_envelope(
  from: &DeviceKey,
  to: PublicKey,
  pairing_secret: &PairingSecret,
  for_new_device: &ForNewDevice,
  anchor: &TrustAnchor,
  retained_a: Option<PairId>,
  rng: &mut (impl RngCore + CryptoRng),
) -> Result<SealedBox> {
  let ctx = for_new_device.context();
  if !bool::from(anchor.account().ct_eq(&ctx.account)) {
    return Err(Error::Channel("anchor is for another account"));
  }
  let mut w = match retained_a {
    Some(pair) => {
      let mut w = Writer::new(Kind::PairingBundleB, BUNDLE_B_MAX_LEN);
      w.bytes(&pair.to_bytes());
      w
    }
    None => Writer::new(Kind::PairingBundle, BUNDLE_MAX_LEN),
  };
  w.blob(&for_new_device.to_bytes()?)?;
  w.bytes(&anchor.to_bytes()?);
  let plaintext = w.finish();
  seal(
    from,
    to,
    pairing_secret,
    &ctx.enrollment_id,
    &plaintext,
    rng,
  )
}

fn open_bundle_bytes(
  plaintext: &[u8],
  pin: Option<&PairingPin>,
) -> Result<(ForNewDevice, TrustAnchor)> {
  let mut r = if let Some(pin) = pin {
    let mut r = Reader::open(plaintext, Kind::PairingBundleB, BUNDLE_B_MAX_LEN)?;
    if r.pair_id()? != pin.data.user_pair_id {
      return Err(Error::Channel("retained A pair differs from the pin"));
    }
    r
  } else {
    Reader::open(plaintext, Kind::PairingBundle, BUNDLE_MAX_LEN)?
  };
  let from_old = ForNewDevice::from_bytes(r.blob(ForNewDevice::MAX_LEN)?)?;
  let anchor = TrustAnchor::from_bytes(r.take(r.remaining())?)?;
  r.finish()?;
  Ok((from_old, anchor))
}

/// Local expectations saved when D2 retained A from an authenticated pairing.
#[derive(Clone, Copy, Debug)]
pub struct PairingPinData {
  /// D1's authenticated device key.
  pub sender: PublicKey,
  /// The account fixed by the earlier pairing.
  pub account: [u8; 32],
  /// A's enrollment ID.
  pub user_enrollment_id: [u8; 32],
  /// A's resulting pair ID.
  pub user_pair_id: PairId,
  /// A's group key.
  pub user_group_key: PublicKey,
  /// The expected B group key.
  pub signer_group_key: PublicKey,
}

/// A retained A pin checked against local storage and a fresh active enrollment
/// observation. Bound to the recipient device for which A was queried.
#[derive(Debug)]
pub struct PairingPin {
  data: PairingPinData,
  device_key: PublicKey,
}

impl PairingPin {
  /// Checks the saved pin against A's read-back share and D2's own authenticated
  /// lookup of A. Supply the active enrollment's ID and pair ID as observed
  /// under `device_key`, or `None` if the lookup did not confirm an active A.
  /// The caller checks server state again before B's storage confirmation and
  /// closes the pinned attempt if A expires or is revoked.
  ///
  /// # Errors
  ///
  /// Fails if A is unconfirmed, the IDs differ, or the read-back share's role,
  /// purpose, pair ID or group key differs from the pin.
  pub fn verify(
    data: PairingPinData,
    device_key: PublicKey,
    stored_a: &PairShare,
    active_a: Option<([u8; 32], PairId)>,
  ) -> Result<Self> {
    if active_a != Some((data.user_enrollment_id, data.user_pair_id)) {
      return Err(Error::Channel("active A does not match the pin"));
    }
    if stored_a.role() != Role::Device
      || stored_a.purpose() != KeyPurpose::User
      || stored_a.pair_id() != data.user_pair_id
      || stored_a.public_key() != data.user_group_key
    {
      return Err(Error::Channel("stored A does not match the pin"));
    }
    Ok(Self { data, device_key })
  }

  pub(crate) fn check(
    &self,
    device: PublicKey,
    source: Option<(PublicKey, [u8; 32])>,
  ) -> Result<()> {
    if self.device_key != device {
      return Err(Error::Channel("pin is for another recipient"));
    }
    if source.is_some_and(|verified| verified != self.source()) {
      return Err(Error::Channel(
        "pin differs from the verified source or account",
      ));
    }
    Ok(())
  }

  const fn source(&self) -> (PublicKey, [u8; 32]) {
    (self.data.sender, self.data.account)
  }
}

/// What a session has accepted so far, per purpose: the context and the
/// resulting pair, so a retry must give exactly the same result.
#[derive(Clone, Debug)]
struct Accepted {
  ctx: EnrollmentContext,
  pair: PairId,
  sender: PublicKey,
}

/// The new device's side of one pairing: holds the pairing secret from its
/// QR code and opens the bundles of that pairing (usually A and B). Drop it
/// when the QR code expires or pairing is done; the secret is wiped.
///
/// [`PairingSession::open_bundle`] opens the sealed box, reads D1's
/// context out of it and checks it **before** finishing: the context's new
/// device key is this device's key, its enrollment id the one the server
/// listed for this device, its purpose the one asked for; and every bundle
/// of the session comes from the same sender key and names the same
/// account, with one group key per purpose. Only then does it run
/// `reshare::new_device_finish`, which checks the shares themselves.
pub struct PairingSession {
  device_key: PublicKey,
  secret: PairingSecret,
  expected_source: Option<(PublicKey, [u8; 32])>,
  pin: Option<Box<PairingPin>>,
  accepted: Vec<Accepted>,
  /// The anchor kept for this pairing: the most advanced one seen, so a
  /// late or resent box never moves it back.
  anchor: Option<TrustAnchor>,
}

impl std::fmt::Debug for PairingSession {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("PairingSession")
      .field("device_key", &self.device_key)
      .field("accepted", &self.accepted.len())
      .finish_non_exhaustive()
  }
}

impl PairingSession {
  /// A session for `device_key` with a fresh pairing secret.
  pub fn new<R: RngCore + CryptoRng>(device_key: &DeviceKey, rng: &mut R) -> Self {
    Self::with_secret(
      device_key.public_key(),
      PairingSecret::generate(rng),
      None,
      None,
    )
  }

  /// A QR session that accepts only a B-only envelope for the retained A.
  ///
  /// # Errors
  ///
  /// Fails if the pin belongs to another recipient.
  pub fn new_with_pin(
    device_key: &DeviceKey,
    pin: PairingPin,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<Self> {
    let recipient = device_key.public_key();
    pin.check(recipient, None)?;
    Ok(Self::with_secret(
      recipient,
      PairingSecret::generate(rng),
      Some(pin.source()),
      Some(pin),
    ))
  }

  pub(crate) fn with_secret(
    device_key: PublicKey,
    secret: PairingSecret,
    expected_source: Option<(PublicKey, [u8; 32])>,
    pin: Option<PairingPin>,
  ) -> Self {
    Self {
      device_key,
      secret,
      expected_source,
      pin: pin.map(Box::new),
      accepted: Vec::new(),
      anchor: None,
    }
  }

  /// The secret for the QR code (`rime_api::PairingInvite::pairing_secret`).
  pub const fn pairing_secret(&self) -> &PairingSecret {
    &self.secret
  }

  /// Opens one bundle (`rime_api::NewDeviceBundle`): `sealed` is
  /// `sealed_from_source`, `from_server` the decoded `from_server`.
  /// `enrollment_id` and `purpose` are what this device learned from its own
  /// authenticated listing (`GET /v1/devices/self/enrollments`).
  ///
  /// Opening the same enrollment again (a retry) must give the same result:
  /// the same context and the same pair. Another enrollment for a purpose
  /// already accepted, or another (even consistent) bundle for the same
  /// enrollment, is refused.
  ///
  /// # Errors
  ///
  /// - [`Error::Channel`] if the box does not open, or what it holds is not
  ///   for this device, this enrollment or this purpose, or it comes from
  ///   another sender or account than the session's earlier bundles.
  /// - Any decoding or reshare error from the messages themselves.
  pub fn open_bundle(
    &mut self,
    device_key: &DeviceKey,
    enrollment_id: [u8; 32],
    purpose: KeyPurpose,
    sealed: &SealedBox,
    from_server: &[u8],
  ) -> Result<OpenedBundle> {
    if device_key.public_key() != self.device_key {
      return Err(Error::Channel("not this session's device key"));
    }
    if self.pin.as_ref().is_some_and(|pin| {
      purpose != KeyPurpose::Signer || enrollment_id == pin.data.user_enrollment_id
    }) {
      return Err(Error::Channel("expected a new B enrollment for the pin"));
    }
    if self
      .expected_source
      .is_some_and(|(sender, _)| sealed.sender() != sender)
    {
      return Err(Error::Channel("not the verified sender"));
    }
    let plaintext = open(device_key, sealed, &self.secret, &enrollment_id)?;
    let (from_old, anchor) = open_bundle_bytes(&plaintext, self.pin.as_deref())?;
    drop(plaintext);
    let ctx = from_old.context().clone();
    if self
      .expected_source
      .is_some_and(|(_, account)| ctx.account != account)
    {
      return Err(Error::Channel("not the verified account"));
    }
    if !bool::from(anchor.account().ct_eq(&ctx.account)) {
      return Err(Error::Channel("anchor is for another account"));
    }
    if ctx.new_device_key != self.device_key {
      return Err(Error::Channel("bundle is for another device"));
    }
    if !bool::from(ctx.enrollment_id.ct_eq(&enrollment_id)) {
      return Err(Error::Channel("bundle is for another enrollment"));
    }
    if ctx.purpose != purpose {
      return Err(Error::Channel("bundle is for the other key"));
    }
    if self
      .pin
      .as_ref()
      .is_some_and(|pin| ctx.group_key != pin.data.signer_group_key)
    {
      return Err(Error::Channel("B group key differs from the pin"));
    }
    let sender = sealed.sender();
    for seen in &self.accepted {
      if seen.sender != sender || !bool::from(seen.ctx.account.ct_eq(&ctx.account)) {
        return Err(Error::Channel(
          "bundles of one pairing come from one device and one account",
        ));
      }
      if seen.ctx.purpose == purpose && seen.ctx != ctx {
        return Err(Error::Channel("one enrollment per key in a pairing"));
      }
    }
    let kept = self.next_anchor(anchor)?;
    let from_server = ServerToNewDevice::from_bytes(from_server)?;
    let share = new_device_finish(&ctx, from_old, from_server)?;
    match self.accepted.iter().find(|a| a.ctx.purpose == purpose) {
      Some(seen) if seen.pair != share.pair_id() => {
        return Err(Error::Channel(
          "another result for an enrollment already accepted",
        ));
      }
      Some(_) => {}
      None => self.accepted.push(Accepted {
        ctx: ctx.clone(),
        pair: share.pair_id(),
        sender,
      }),
    }
    Ok(OpenedBundle {
      binding: ctx.binding(),
      share,
      context: ctx,
      sender,
      anchor: self.anchor.insert(kept).clone(),
    })
  }

  /// The anchor this pairing keeps: the box's if it is further along
  /// than the one kept so far, else the kept one. "Further along" needs
  /// both the epoch and the head's seq to be at least the kept one's (a
  /// later epoch always has a later head on one history, and one epoch's
  /// head moves forward over its records); anchors whose
  /// epoch and seq disagree, or two different anchors at the same place,
  /// are not of one history and are refused.
  fn next_anchor(&self, offered: TrustAnchor) -> Result<TrustAnchor> {
    use std::cmp::Ordering::{Equal, Greater, Less};
    let Some(kept) = &self.anchor else {
      return Ok(offered);
    };
    let by_epoch = offered.epoch().cmp(&kept.epoch());
    let by_seq = offered.head().seq.cmp(&kept.head().seq);
    match (by_epoch, by_seq) {
      (Equal, Equal) if offered == *kept => Ok(offered),
      (Greater | Equal, Greater) => Ok(offered),
      (Less | Equal, Less) => Ok(kept.clone()),
      _ => Err(Error::Channel(
        "the anchors of one pairing are not of one history",
      )),
    }
  }

  /// The anchor kept for this pairing so far (store it with the shares; a
  /// kit writes it into its file).
  pub const fn anchor(&self) -> Option<&TrustAnchor> {
    self.anchor.as_ref()
  }
}
