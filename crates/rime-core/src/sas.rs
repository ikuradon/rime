//! SAS v1 device pairing (architecture §4.5.2).
//!
//! REVIEW: Rime composes commitments, x-only ECDH, HKDF and directional
//! confirmations. Each peer gets one commitment and one opening per attempt.
//! The caller owns attempt admission, clocks, and the user's comparison.
//! Dropping the handles wipes the values explicitly held in `Zeroizing`
//! and drops the ephemeral signing key through k256's key type. HKDF and
//! HMAC do not zeroize their internal temporary state.

use std::fmt::Write as _;
use std::net::{Ipv4Addr, Ipv6Addr};

use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand_core::{CryptoRng, RngCore};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::channel::{self, OpenedBundle, PairingPin, PairingSecret, PairingSession, SealedBox};
use crate::device_key::DeviceKey;
use crate::error::{Error, Result};
use crate::reshare::ForNewDevice;
use crate::share::{KeyPurpose, PairId, PublicKey};
use crate::sync::TrustAnchor;

const DOMAIN: &[u8] = b"rime/sas/v1";
const OPEN2_LEN: usize = 4 * 4 + 2 + 32 * 3;
const OPEN1_LEN: usize = OPEN2_LEN + 4 + 64;
const STATE: Error = Error::Sas("unexpected attempt state");

/// A nonzero 128-bit SAS attempt ID. It is a public relay address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct AttemptId([u8; 16]);

impl AttemptId {
  /// Generates a fresh attempt ID using the recipient's CSPRNG.
  ///
  /// # Errors
  ///
  /// Fails if the RNG fails or returns all zeros.
  pub fn generate(rng: &mut (impl RngCore + CryptoRng)) -> Result<Self> {
    let mut bytes = [0; 16];
    rng
      .try_fill_bytes(&mut bytes)
      .map_err(|_| Error::Sas("attempt ID randomness unavailable"))?;
    Self::from_bytes(bytes)
  }

  /// Validates the attempt ID selected by the local pairing flow.
  ///
  /// # Errors
  ///
  /// Fails for an all-zero ID.
  pub fn from_bytes(bytes: [u8; 16]) -> Result<Self> {
    if bytes == [0; 16] {
      return Err(Error::Sas("all-zero attempt ID"));
    }
    Ok(Self(bytes))
  }

  /// The 16 bytes encoded as lowercase hex on the wire.
  pub const fn to_bytes(self) -> [u8; 16] {
    self.0
  }
}

/// The kind includes the sender role for all cryptographic messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SasKind {
  /// D1's commitment.
  Commit1,
  /// D2's commitment.
  Commit2,
  /// D1's opening.
  Open1,
  /// D2's opening.
  Open2,
  /// D1's confirmation.
  Confirm1,
  /// D2's confirmation.
  Confirm2,
  /// Terminates the matching attempt.
  Cancel,
}

impl SasKind {
  const fn len(self) -> usize {
    match self {
      Self::Commit1 | Self::Commit2 | Self::Confirm1 | Self::Confirm2 => 32,
      Self::Open1 => OPEN1_LEN,
      Self::Open2 => OPEN2_LEN,
      Self::Cancel => 0,
    }
  }
}

/// A bounded SAS v1 value and its attempt ID, independent of transport encoding.
#[derive(Debug)]
pub struct SasMessage {
  sid: AttemptId,
  kind: SasKind,
  value: Vec<u8>,
}

impl SasMessage {
  /// Constructs the fixed-length v1 value received from the peer. The caller
  /// must close the attempt if decoding fails.
  ///
  /// # Errors
  ///
  /// Fails for an all-zero attempt ID or a value of the wrong length.
  pub fn from_parts(sid: [u8; 16], kind: SasKind, value: &[u8]) -> Result<Self> {
    let sid = AttemptId::from_bytes(sid)?;
    if value.len() != kind.len() {
      return Err(Error::Sas("message length"));
    }
    Ok(Self::outgoing(sid, kind, value))
  }

  fn outgoing(sid: AttemptId, kind: SasKind, value: &[u8]) -> Self {
    Self {
      sid,
      kind,
      value: value.to_vec(),
    }
  }

  /// The attempt ID (encode as 32 lowercase hex digits for display).
  pub const fn sid(&self) -> [u8; 16] {
    self.sid.to_bytes()
  }

  /// Message kind.
  pub const fn kind(&self) -> SasKind {
    self.kind
  }

  /// Sendable bytes, or an empty slice for cancellation.
  pub fn value(&self) -> &[u8] {
    &self.value
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
  Source,
  Recipient,
}

impl Side {
  const fn label(self) -> &'static [u8] {
    match self {
      Self::Source => b"D1",
      Self::Recipient => b"D2",
    }
  }

  const fn incoming(self) -> [SasKind; 3] {
    use SasKind::{Commit1, Commit2, Confirm1, Confirm2, Open1, Open2};
    match self {
      Self::Source => [Commit2, Open2, Confirm2],
      Self::Recipient => [Commit1, Open1, Confirm1],
    }
  }
}

fn frame(fields: &[&[u8]]) -> Zeroizing<Vec<u8>> {
  let len = fields.iter().map(|field| 4 + field.len()).sum();
  let mut framed = Zeroizing::new(Vec::with_capacity(len));
  for field in fields {
    // These fields are bounded by the fixed message sizes and origin length.
    let size = u32::try_from(field.len()).unwrap_or_else(|_| unreachable!());
    framed.extend_from_slice(&size.to_be_bytes());
    framed.extend_from_slice(field);
  }
  framed
}

fn hash(fields: &[&[u8]]) -> [u8; 32] {
  Sha256::digest(frame(fields).as_slice()).into()
}

fn binding(origin: &str, sid: AttemptId) -> Result<Zeroizing<Vec<u8>>> {
  if !valid_origin(origin) {
    return Err(Error::Sas("expected a canonical HTTPS origin"));
  }
  Ok(frame(&[DOMAIN, b"add-browser", origin.as_bytes(), &sid.0]))
}

// The caller supplies its browser's serialized origin. Check the syntax
// and bind the exact bytes, including the spelling of IPv6 literals.
fn valid_origin(origin: &str) -> bool {
  let Some(authority) = origin.strip_prefix("https://") else {
    return false;
  };
  if origin.len() > 1024 || !origin.is_ascii() {
    return false;
  }
  let (host_ok, suffix) = if let Some(literal) = authority.strip_prefix('[') {
    let Some((address, suffix)) = literal.split_once(']') else {
      return false;
    };
    (canonical_ipv6(address), suffix)
  } else {
    let (host, suffix) = authority.split_at(authority.find(':').unwrap_or(authority.len()));
    (valid_unbracketed_host(host), suffix)
  };
  host_ok
    && (suffix.is_empty()
      || suffix.strip_prefix(':').is_some_and(|port| {
        !port.is_empty()
          && !port.starts_with('0')
          && port.bytes().all(|c| c.is_ascii_digit())
          && port.parse::<u16>().is_ok_and(|port| port != 443)
      }))
}

fn valid_unbracketed_host(host: &str) -> bool {
  let last_label = host.rsplit('.').next().unwrap_or_default();
  if last_label
    .as_bytes()
    .first()
    .is_some_and(u8::is_ascii_digit)
  {
    return host
      .parse::<Ipv4Addr>()
      .is_ok_and(|address| address.to_string() == host);
  }
  host.split('.').all(|label| {
    (1..=63).contains(&label.len())
      && !label.starts_with('-')
      && !label.ends_with('-')
      && label
        .bytes()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
  })
}

// WHATWG host serializing uses hex pieces even for IPv4-mapped addresses.
// Serialize only to check equality. The caller keeps the original bytes.
fn canonical_ipv6(input: &str) -> bool {
  let Ok(address) = input.parse::<Ipv6Addr>() else {
    return false;
  };
  let pieces = address.segments();
  let mut zero_run = 0;
  let mut compressed = 0..0;
  for (index, &piece) in pieces.iter().enumerate() {
    if piece == 0 {
      zero_run += 1;
      if zero_run >= 2 && zero_run > compressed.len() {
        compressed = index + 1 - zero_run..index + 1;
      }
    } else {
      zero_run = 0;
    }
  }

  let mut serialized = String::with_capacity(39);
  for (index, piece) in pieces.into_iter().enumerate() {
    if compressed.contains(&index) {
      if index == compressed.start {
        serialized.push_str("::");
      }
      continue;
    }
    if index != 0 && index != compressed.end {
      serialized.push(':');
    }
    let _ = write!(serialized, "{piece:x}");
  }
  serialized == input
}

fn lower_hex(c: u8) -> bool {
  c.is_ascii_digit() || (b'a'..=b'f').contains(&c)
}

fn take<'a>(input: &mut &'a [u8], len: usize) -> Result<&'a [u8]> {
  let size = u32::try_from(len).unwrap_or_else(|_| unreachable!());
  let rest = input
    .strip_prefix(&size.to_be_bytes())
    .ok_or(Error::Sas("opening field length"))?;
  let (value, rest) = rest
    .split_at_checked(len)
    .ok_or(Error::Sas("truncated opening"))?;
  *input = rest;
  Ok(value)
}

fn array<const N: usize>(bytes: &[u8]) -> Result<[u8; N]> {
  bytes.try_into().map_err(|_| Error::Sas("field length"))
}

#[derive(Debug)]
struct Peer {
  device: PublicKey,
  ephemeral: PublicKey,
  account: Option<[u8; 32]>,
}

impl Peer {
  fn parse(mut input: &[u8], side: Side) -> Result<Self> {
    if take(&mut input, 2)? != side.label() {
      return Err(Error::Sas("opening role"));
    }
    let device = PublicKey::from_bytes(array(take(&mut input, 32)?)?)?;
    let ephemeral = PublicKey::from_bytes(array(take(&mut input, 32)?)?)?;
    take(&mut input, 32)?; // The commitment binds the nonce as raw bytes.
    let account = if side == Side::Source {
      let wire = take(&mut input, 64)?;
      if !wire.iter().copied().all(lower_hex) {
        return Err(Error::Sas("account ID encoding"));
      }
      let mut account = [0; 32];
      hex::decode_to_slice(wire, &mut account).map_err(|_| Error::Sas("account ID encoding"))?;
      Some(account)
    } else {
      None
    };
    if !input.is_empty() {
      return Err(Error::Sas("trailing opening bytes"));
    }
    Ok(Self {
      device,
      ephemeral,
      account,
    })
  }
}

struct LocalOpening {
  ephemeral: DeviceKey,
  value: Zeroizing<Vec<u8>>,
  commitment: [u8; 32],
}

impl LocalOpening {
  fn new(
    device: PublicKey,
    account: Option<[u8; 32]>,
    binding: &[u8],
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<Self> {
    let ephemeral = DeviceKey::generate(rng);
    let public = ephemeral.public_key();
    if public == device {
      return Err(Error::Sas("duplicate key"));
    }
    let mut nonce = Zeroizing::new([0; 32]);
    rng.fill_bytes(nonce.as_mut_slice());
    let device_bytes = device.to_bytes();
    let ephemeral_bytes = public.to_bytes();
    let value = match account {
      Some(account) => frame(&[
        b"D1",
        &device_bytes,
        &ephemeral_bytes,
        nonce.as_slice(),
        hex::encode(account).as_bytes(),
      ]),
      None => frame(&[b"D2", &device_bytes, &ephemeral_bytes, nonce.as_slice()]),
    };
    let commitment = hash(&[b"commit", binding, &value]);
    Ok(Self {
      ephemeral,
      value,
      commitment,
    })
  }
}

struct Comparison {
  peer: Peer,
  account: [u8; 32],
  transcript: [u8; 32],
  indices: Zeroizing<[u8; 7]>,
  own_key: Zeroizing<[u8; 32]>,
  peer_key: Zeroizing<[u8; 32]>,
  secret: PairingSecret,
  local_mac: Option<[u8; 32]>,
}

fn expand<const N: usize>(hk: &Hkdf<Sha256>, label: &[u8]) -> Result<Zeroizing<[u8; N]>> {
  let mut out = Zeroizing::new([0; N]);
  hk.expand(&frame(&[DOMAIN, label]), out.as_mut_slice())
    .map_err(|_| Error::Sas("key derivation"))?;
  Ok(out)
}

fn confirmation(key: &[u8; 32], transcript: &[u8; 32], side: Side) -> Hmac<Sha256> {
  let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap_or_else(|_| unreachable!());
  mac.update(&frame(&[b"confirm", transcript, side.label()]));
  mac
}

enum Phase {
  Opening(LocalOpening),
  Comparing(Comparison),
}

struct State {
  phase: Phase,
  // Slot order is commit, open, confirm (Side::incoming).
  received: [Option<SasMessage>; 3],
}

/// A single-use cryptographic attempt. Drop it on local cancellation or
/// expiry. The caller may keep sendable messages for identical retransmits
/// until its attempt deadline.
pub struct SasAttempt {
  sid: AttemptId,
  device: PublicKey,
  side: Side,
  source_account: Option<[u8; 32]>,
  binding: Zeroizing<Vec<u8>>,
  state: Option<State>,
}

impl std::fmt::Debug for SasAttempt {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("SasAttempt")
      .field("side", &self.side)
      .finish_non_exhaustive()
  }
}

impl SasAttempt {
  /// Starts D2 and returns the new handle and `commit2`. The origin must be
  /// the app-selected server's HTTPS `URL.origin` within the restricted
  /// syntax in architecture §4.5.2. The caller generates a fresh random
  /// 128-bit sid and records it with the attempt budget before starting.
  /// Prefer [`Self::start_recipient_recorded`] for new callers.
  ///
  /// # Errors
  ///
  /// Fails on an invalid origin, an all-zero sid, or a duplicate key.
  pub fn start_recipient(
    device: PublicKey,
    origin: &str,
    sid: [u8; 16],
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<(Self, SasMessage)> {
    let sid = AttemptId::from_bytes(sid)?;
    Self::start_recipient_bound(device, sid, binding(origin, sid)?, rng)
  }

  /// Generates D2's sid and starts only after the caller durably records it.
  /// The recorder commits the new sid and consumes the attempt budget in
  /// one transaction, refusing an already used ID. It must return success
  /// only once the transaction has committed.
  ///
  /// # Errors
  ///
  /// Fails on an invalid origin, sid generation or recording failure, or a
  /// duplicate key. A successfully recorded attempt is spent even if later
  /// initialization fails.
  pub async fn start_recipient_recorded<E: From<Error>>(
    device: PublicKey,
    origin: &str,
    rng: &mut (impl RngCore + CryptoRng),
    record: impl AsyncFnOnce(AttemptId) -> std::result::Result<(), E>,
  ) -> std::result::Result<(Self, SasMessage), E> {
    let sid = AttemptId::generate(rng)?;
    let binding = binding(origin, sid)?;
    record(sid).await?;
    Ok(Self::start_recipient_bound(device, sid, binding, rng)?)
  }

  fn start_recipient_bound(
    device: PublicKey,
    sid: AttemptId,
    binding: Zeroizing<Vec<u8>>,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<(Self, SasMessage)> {
    let local = LocalOpening::new(device, None, &binding, rng)?;
    let commit2 = SasMessage::outgoing(sid, SasKind::Commit2, &local.commitment);
    Ok((
      Self {
        sid,
        device,
        side: Side::Recipient,
        source_account: None,
        binding,
        state: Some(State {
          phase: Phase::Opening(local),
          received: [None, None, None],
        }),
      },
      commit2,
    ))
  }

  /// Joins D2's attempt as D1 and returns `commit1`. The selected sid and
  /// origin must come from the local pairing flow.
  ///
  /// # Errors
  ///
  /// Fails on an invalid origin, the wrong kind or sid, or duplicate own keys.
  pub fn accept_source(
    device: PublicKey,
    origin: &str,
    sid: [u8; 16],
    account: [u8; 32],
    commit2: SasMessage,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<(Self, SasMessage)> {
    let sid = AttemptId::from_bytes(sid)?;
    if commit2.sid != sid || commit2.kind != SasKind::Commit2 {
      return Err(Error::Sas("expected commit2 for the selected attempt"));
    }
    let binding = binding(origin, sid)?;
    let local = LocalOpening::new(device, Some(account), &binding, rng)?;
    let commit1 = SasMessage::outgoing(sid, SasKind::Commit1, &local.commitment);
    Ok((
      Self {
        sid,
        device,
        side: Side::Source,
        source_account: Some(account),
        binding,
        state: Some(State {
          phase: Phase::Opening(local),
          received: [Some(commit2), None, None],
        }),
      },
      commit1,
    ))
  }

  /// Receives one peer value, returning a newly authorized opening if any.
  /// An identical replay is a no-op. Keep the original outgoing message for
  /// retry.
  ///
  /// # Errors
  ///
  /// Cancels the attempt on wrong sid or role, changed replay, out-of-order
  /// or invalid value, or peer cancellation.
  pub fn receive(&mut self, message: SasMessage) -> Result<Option<SasMessage>> {
    let mut state = self.state.take().ok_or(STATE)?;
    if message.sid != self.sid {
      return Err(Error::Sas("wrong attempt ID"));
    }
    if message.kind == SasKind::Cancel {
      return Err(Error::Sas("peer cancelled"));
    }
    let index = self
      .side
      .incoming()
      .iter()
      .position(|&kind| kind == message.kind)
      .ok_or(Error::Sas("wrong message role"))?;
    if let Some(previous) = &state.received[index] {
      if !bool::from(previous.value.ct_eq(&message.value)) {
        return Err(Error::Sas("changed retransmission"));
      }
      self.state = Some(state);
      return Ok(None);
    }

    let reply = match (&state.phase, index) {
      (Phase::Opening(local), 0) => {
        Some(SasMessage::outgoing(self.sid, SasKind::Open2, &local.value))
      }
      (Phase::Opening(local), 1) => {
        let peer_commit = state.received[0].as_ref().ok_or(STATE)?;
        let comparison = self.compare(local, peer_commit, &message)?;
        let reply = (self.side == Side::Source)
          .then(|| SasMessage::outgoing(self.sid, SasKind::Open1, &local.value));
        state.phase = Phase::Comparing(comparison);
        reply
      }
      (Phase::Comparing(comparison), 2) => {
        let peer = match self.side {
          Side::Source => Side::Recipient,
          Side::Recipient => Side::Source,
        };
        confirmation(&comparison.peer_key, &comparison.transcript, peer)
          .verify_slice(&message.value)
          .map_err(|_| Error::Sas("invalid confirmation"))?;
        None
      }
      _ => return Err(STATE),
    };
    state.received[index] = Some(message);
    self.state = Some(state);
    Ok(reply)
  }

  fn compare(
    &self,
    local: &LocalOpening,
    peer_commit: &SasMessage,
    opening: &SasMessage,
  ) -> Result<Comparison> {
    if !bool::from(hash(&[b"commit", &self.binding, &opening.value]).ct_eq(&peer_commit.value)) {
      return Err(Error::Sas("commitment mismatch"));
    }
    let (peer_side, c2, c1, p2, p1) = match self.side {
      Side::Source => (
        Side::Recipient,
        peer_commit.value(),
        local.commitment.as_slice(),
        opening.value(),
        local.value.as_slice(),
      ),
      Side::Recipient => (
        Side::Source,
        local.commitment.as_slice(),
        peer_commit.value(),
        local.value.as_slice(),
        opening.value(),
      ),
    };
    let peer = Peer::parse(opening.value(), peer_side)?;
    let own_ephemeral = local.ephemeral.public_key();
    if peer.device == peer.ephemeral
      || [self.device, own_ephemeral].contains(&peer.device)
      || [self.device, own_ephemeral].contains(&peer.ephemeral)
    {
      return Err(Error::Sas("duplicate key"));
    }
    let account = self.source_account.or(peer.account).ok_or(STATE)?;
    let transcript = hash(&[b"transcript", &self.binding, c2, c1, p2, p1]);
    let shared = local.ephemeral.ecdh_x(peer.ephemeral)?;
    let hk = Hkdf::<Sha256>::new(Some(&transcript), shared.as_slice());
    let emoji = expand::<6>(&hk, b"emoji")?;
    let [byte0, byte1, byte2, byte3, byte4, byte5] = *emoji;
    // Take seven MSB-first groups of six bits and discard the final six.
    let indices = Zeroizing::new([
      byte0 >> 2,
      (byte0 & 3) << 4 | byte1 >> 4,
      (byte1 & 15) << 2 | byte2 >> 6,
      byte2 & 63,
      byte3 >> 2,
      (byte3 & 3) << 4 | byte4 >> 4,
      (byte4 & 15) << 2 | byte5 >> 6,
    ]);
    let mac_d1 = expand(&hk, b"mac/D1")?;
    let mac_d2 = expand(&hk, b"mac/D2")?;
    let (own_key, peer_key) = match self.side {
      Side::Source => (mac_d1, mac_d2),
      Side::Recipient => (mac_d2, mac_d1),
    };
    Ok(Comparison {
      peer,
      account,
      transcript,
      indices,
      own_key,
      peer_key,
      secret: PairingSecret::from_bytes(expand(&hk, b"pairing-secret")?),
      local_mac: None,
    })
  }

  /// The seven Matrix v1.13 emoji indices in display order.
  ///
  /// # Errors
  ///
  /// Fails until the peer opening is verified, or after cancellation.
  pub fn emoji_indices(&self) -> Result<[u8; 7]> {
    match self.state.as_ref().map(|state| &state.phase) {
      Some(Phase::Comparing(comparison)) => Ok(*comparison.indices),
      _ => Err(STATE),
    }
  }

  /// Explicit local approval after comparing all seven indices. A repeated
  /// call returns the same sendable confirmation.
  ///
  /// # Errors
  ///
  /// Cancels the attempt if called before verifying the peer opening.
  pub fn confirm_local(&mut self) -> Result<SasMessage> {
    let mut state = self.state.take().ok_or(STATE)?;
    let Phase::Comparing(comparison) = &mut state.phase else {
      return Err(STATE);
    };
    let value = comparison.local_mac.get_or_insert_with(|| {
      confirmation(&comparison.own_key, &comparison.transcript, self.side)
        .finalize()
        .into_bytes()
        .into()
    });
    let kind = match self.side {
      Side::Source => SasKind::Confirm1,
      Side::Recipient => SasKind::Confirm2,
    };
    let message = SasMessage::outgoing(self.sid, kind, value);
    self.state = Some(state);
    Ok(message)
  }

  /// Consumes the attempt and transfers the pairing secret to a role-specific
  /// ordinary A/B handle, with the sender and account fixed by verified P1.
  ///
  /// # Errors
  ///
  /// Fails unless both local approval and the verified peer MAC are present.
  pub fn finish(self) -> Result<SasPairing> {
    let (device, side) = (self.device, self.side);
    let comparison = self.verified()?;
    Ok(match side {
      Side::Source => SasPairing::Source(SasSource {
        sender: device,
        recipient: comparison.peer.device,
        account: comparison.account,
        secret: comparison.secret,
      }),
      Side::Recipient => SasPairing::Recipient(SasRecipient::new(device, comparison, None)),
    })
  }

  /// The recipient's handoff for a B-only retry with a retained A. The
  /// verified K1 and account must match the pin before any B box is opened.
  ///
  /// # Errors
  ///
  /// Fails on the source side, if either confirmation is missing, or if
  /// the device, source or account differs from the pin.
  pub fn finish_with_pin(self, pin: PairingPin) -> Result<SasRecipient> {
    if self.side != Side::Recipient {
      return Err(STATE);
    }
    let device = self.device;
    let comparison = self.verified()?;
    pin.check(device, Some((comparison.peer.device, comparison.account)))?;
    Ok(SasRecipient::new(device, comparison, Some(pin)))
  }

  fn verified(self) -> Result<Comparison> {
    let state = self.state.ok_or(STATE)?;
    let Phase::Comparing(comparison) = state.phase else {
      return Err(STATE);
    };
    if comparison.local_mac.is_none() || state.received[2].is_none() {
      return Err(STATE);
    }
    Ok(comparison)
  }
}

/// The authenticated A/B pairing handle for this device's role.
#[derive(Debug)]
pub enum SasPairing {
  /// D1 can seal to the verified recipient.
  Source(SasSource),
  /// D2 can open from the verified source.
  Recipient(SasRecipient),
}

/// Source of pairing bundles for the verified recipient and account.
#[derive(Debug)]
pub struct SasSource {
  sender: PublicKey,
  recipient: PublicKey,
  account: [u8; 32],
  secret: PairingSecret,
}

impl SasSource {
  /// The authenticated K2 to use when starting enrollment.
  pub const fn recipient_key(&self) -> PublicKey {
    self.recipient
  }

  /// Seals one ordinary A/B bundle for the recipient.
  ///
  /// # Errors
  ///
  /// Fails if the sender or enrollment does not match this pairing, or
  /// if the existing bundle format or anchor checks fail.
  pub fn seal_bundle(
    &self,
    from: &DeviceKey,
    bundle: &ForNewDevice,
    anchor: &TrustAnchor,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<SealedBox> {
    self.check_bundle(from, bundle)?;
    channel::seal_bundle(from, self.recipient, &self.secret, bundle, anchor, rng)
  }

  /// Seals a B-only bundle after matching the retained A to the local record
  /// and confirming closure of the old B (architecture §4.5.3).
  ///
  /// # Errors
  ///
  /// Fails on the same conditions as [`Self::seal_bundle`], or for a non-B bundle.
  pub fn seal_bundle_b(
    &self,
    from: &DeviceKey,
    bundle: &ForNewDevice,
    anchor: &TrustAnchor,
    retained_a: PairId,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> Result<SealedBox> {
    self.check_bundle(from, bundle)?;
    channel::seal_bundle_b(
      from,
      self.recipient,
      &self.secret,
      bundle,
      anchor,
      retained_a,
      rng,
    )
  }

  fn check_bundle(&self, from: &DeviceKey, bundle: &ForNewDevice) -> Result<()> {
    let ctx = bundle.context();
    if from.public_key() != self.sender
      || ctx.new_device_key != self.recipient
      || ctx.account != self.account
    {
      return Err(Error::Sas("bundle does not match the verified pairing"));
    }
    Ok(())
  }
}

/// Recipient of pairing bundles from the verified sender and account.
#[derive(Debug)]
pub struct SasRecipient {
  session: PairingSession,
}

impl SasRecipient {
  fn new(device: PublicKey, comparison: Comparison, pin: Option<PairingPin>) -> Self {
    Self {
      session: PairingSession::with_secret(
        device,
        comparison.secret,
        Some((comparison.peer.device, comparison.account)),
        pin,
      ),
    }
  }

  /// Opens the bundle for this recipient's pairing mode, checking the sender,
  /// account and any retained A pin before finishing the reshare.
  ///
  /// # Errors
  ///
  /// Fails if the sender, account, or enrollment does not match this pairing,
  /// or the existing bundle decoding or reshare checks fail.
  pub fn open_bundle(
    &mut self,
    device: &DeviceKey,
    enrollment_id: [u8; 32],
    purpose: KeyPurpose,
    sealed: &SealedBox,
    from_server: &[u8],
  ) -> Result<OpenedBundle> {
    self
      .session
      .open_bundle(device, enrollment_id, purpose, sealed, from_server)
  }
}

#[cfg(test)]
mod tests;
