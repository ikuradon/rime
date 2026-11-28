use std::rc::Rc;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use js_sys::{Array, JsString, Uint8Array};
use rand_core::{CryptoRng, OsRng, RngCore};
use rime_api::{
  Hex32, SealedBox as ApiBox,
  auth::{self, Nonce16, RequestToSign},
};
use rime_core::{PairId, channel, device, reshare};
use serde::{Deserialize, Serialize};
use wasm_bindgen::{JsCast, JsError, prelude::wasm_bindgen};
use zeroize::Zeroizing;

use super::enrollment::{Binding, DeviceShare, EnrollmentResult};
use super::{JsResult, Purpose, bytes, decode, encode, error, json_in, json_out, key, parse_hex};

#[wasm_bindgen(typescript_custom_section)]
const PAIRING_TS: &str = r#"
export interface RequestToSign {
  origin: string;
  method: string;
  target: string;
  body: Uint8Array;
  key: string;
  ts: bigint;
  nonce: string;
}
export interface SealedBox {
  v: number;
  sender_key: string;
  ciphertext: string;
}
export interface NewDeviceBundle {
  enrollment_id: string;
  sealed_from_source: SealedBox;
  from_server: string;
}
export interface PairingPinData {
  senderKey: string;
  accountId: string;
  userEnrollmentId: string;
  userPairId: string;
  userGroupKey: string;
  signerGroupKey: string;
}
export interface ActiveUserEnrollment {
  enrollmentId: string;
  pairId: string;
}
"#;

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "RequestToSign")]
  pub type JsRequest;

  #[wasm_bindgen(method, getter, catch)]
  fn origin(this: &JsRequest) -> Result<String, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn method(this: &JsRequest) -> Result<String, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn target(this: &JsRequest) -> Result<String, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn body(this: &JsRequest) -> Result<Uint8Array, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn key(this: &JsRequest) -> Result<String, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn ts(this: &JsRequest) -> Result<u64, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn nonce(this: &JsRequest) -> Result<String, wasm_bindgen::JsValue>;

  #[wasm_bindgen(typescript_type = "SealedBox")]
  pub type JsSealedBox;

  #[wasm_bindgen(typescript_type = "NewDeviceBundle")]
  pub type JsBundle;
  #[wasm_bindgen(method, getter, catch)]
  fn enrollment_id(this: &JsBundle) -> Result<String, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn sealed_from_source(this: &JsBundle) -> Result<JsSealedBox, wasm_bindgen::JsValue>;
  #[wasm_bindgen(method, getter, catch)]
  fn from_server(this: &JsBundle) -> Result<String, wasm_bindgen::JsValue>;

  #[wasm_bindgen(typescript_type = "PairingPinData")]
  pub type JsPinData;

  #[wasm_bindgen(typescript_type = "ActiveUserEnrollment")]
  pub type JsActiveUserEnrollment;
}

fn property_error(_: wasm_bindgen::JsValue) -> JsError {
  JsError::new("could not read object property")
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct DeviceKey(pub(super) Rc<device::DeviceKey>);

impl DeviceKey {
  pub(super) fn with_request<T>(
    request: &JsRequest,
    operation: impl FnOnce(&RequestToSign<'_>) -> JsResult<T>,
  ) -> JsResult<T> {
    let body = bytes(
      &request.body().map_err(property_error)?,
      rime_api::MAX_BODY_BYTES,
    )?;
    let req = RequestToSign {
      origin: &request.origin().map_err(property_error)?,
      method: &request.method().map_err(property_error)?,
      target: &request.target().map_err(property_error)?,
      body: &body,
      key: &Hex32::try_from(request.key().map_err(property_error)?).map_err(error)?,
      ts: request.ts().map_err(property_error)?,
      nonce: &Nonce16::try_from(request.nonce().map_err(property_error)?).map_err(error)?,
    };
    operation(&req)
  }

  pub(super) fn sign_with(
    &self,
    request: &JsRequest,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> JsResult<String> {
    Self::with_request(request, |req| {
      self
        .0
        .sign_request(req, rng)
        .map(|signed| signed.to_header())
        .map_err(error)
    })
  }
}

#[wasm_bindgen]
impl DeviceKey {
  pub fn generate() -> Self {
    Self(Rc::new(device::DeviceKey::generate(&mut OsRng)))
  }

  pub fn open(stored: &Uint8Array) -> JsResult<Self> {
    let stored = bytes(stored, 38)?;
    device::DeviceKey::import_secret(&stored)
      .map(|key| Self(Rc::new(key)))
      .map_err(error)
  }

  #[wasm_bindgen(getter, js_name = publicKey)]
  pub fn public_key(&self) -> String {
    self.0.public_key().to_hex()
  }

  pub fn export(&self) -> Uint8Array {
    Uint8Array::from(self.0.export_secret().as_slice())
  }

  #[wasm_bindgen(js_name = signRequest)]
  pub fn sign_request(&self, request: &JsRequest) -> JsResult<String> {
    self.sign_with(request, &mut OsRng)
  }
}

fn read_box(value: &JsSealedBox) -> JsResult<device::SealedBox> {
  let value: ApiBox = json_in(value.as_ref())?;
  let ciphertext = read_base64(value.ciphertext.as_str(), channel::MAX_SEALED_LEN)?;
  device::SealedBox::from_parts(value.v, value.sender_key.to_bytes(), ciphertext.to_vec())
    .map_err(error)
}

fn read_base64(value: &str, max_len: usize) -> JsResult<Zeroizing<Vec<u8>>> {
  if value.len() > (max_len * 4).div_ceil(3) {
    return Err(JsError::new("base64url exceeds the length limit"));
  }
  // Allocate the destination here so decoding errors also wipe partial output.
  let mut decoded = Zeroizing::new(vec![0; max_len + 2]);
  let len = URL_SAFE_NO_PAD
    .decode_slice(value, &mut decoded)
    .map_err(error)?;
  if len > max_len {
    return Err(JsError::new("decoded message exceeds the length limit"));
  }
  decoded.truncate(len);
  Ok(decoded)
}

pub(super) fn write_box(value: &device::SealedBox) -> JsResult<JsSealedBox> {
  json_out(&ApiBox {
    v: channel::SEALED_BOX_VERSION,
    sender_key: Hex32::from_bytes(&value.sender().to_bytes()),
    ciphertext: URL_SAFE_NO_PAD
      .encode(value.ciphertext())
      .try_into()
      .map_err(error)?,
  })
}

fn secret(input: &Uint8Array) -> JsResult<device::PairingSecret> {
  let input = bytes(input, 32)?;
  let mut fixed = Zeroizing::new([0; 32]);
  if input.len() != fixed.len() {
    return Err(JsError::new("pairing secret must be 32 bytes"));
  }
  fixed.copy_from_slice(&input);
  Ok(device::PairingSecret::from_bytes(fixed))
}

#[wasm_bindgen]
pub fn seal(
  from: &DeviceKey,
  to_hex: &str,
  pairing_secret: &Uint8Array,
  enrollment_id_hex: &str,
  plaintext: &Uint8Array,
) -> JsResult<JsSealedBox> {
  let plaintext = bytes(plaintext, channel::MAX_SEALED_PLAINTEXT)?;
  let sealed = device::seal(
    &from.0,
    key(to_hex)?,
    &secret(pairing_secret)?,
    &parse_hex(enrollment_id_hex)?,
    &plaintext,
    &mut OsRng,
  )
  .map_err(error)?;
  write_box(&sealed)
}

#[wasm_bindgen]
pub fn open(
  to: &DeviceKey,
  sealed: &JsSealedBox,
  pairing_secret: &Uint8Array,
  enrollment_id_hex: &str,
) -> JsResult<Uint8Array> {
  let plaintext = device::open_box(
    &to.0,
    &read_box(sealed)?,
    &secret(pairing_secret)?,
    &parse_hex(enrollment_id_hex)?,
  )
  .map_err(error)?;
  Ok(Uint8Array::from(plaintext.as_slice()))
}

#[wasm_bindgen(js_name = sealBundle)]
pub fn seal_bundle(
  from: &DeviceKey,
  to_hex: &str,
  pairing_secret: &Uint8Array,
  for_new_device: &Uint8Array,
  anchor: &Uint8Array,
) -> JsResult<JsSealedBox> {
  let sealed = device::seal_bundle(
    &from.0,
    key(to_hex)?,
    &secret(pairing_secret)?,
    &decode(for_new_device)?,
    &decode(anchor)?,
    &mut OsRng,
  )
  .map_err(error)?;
  write_box(&sealed)
}

#[wasm_bindgen(js_name = sealBundleB)]
pub fn seal_bundle_b(
  from: &DeviceKey,
  to_hex: &str,
  pairing_secret: &Uint8Array,
  for_new_device: &Uint8Array,
  anchor: &Uint8Array,
  retained_user_pair_id: &str,
) -> JsResult<JsSealedBox> {
  let sealed = device::seal_bundle_b(
    &from.0,
    key(to_hex)?,
    &secret(pairing_secret)?,
    &decode(for_new_device)?,
    &decode(anchor)?,
    PairId::from_bytes(parse_hex(retained_user_pair_id)?),
    &mut OsRng,
  )
  .map_err(error)?;
  write_box(&sealed)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinData {
  sender_key: Hex32,
  account_id: Hex32,
  user_enrollment_id: Hex32,
  user_pair_id: Hex32,
  user_group_key: Hex32,
  signer_group_key: Hex32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveUserEnrollment {
  enrollment_id: Hex32,
  pair_id: Hex32,
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct PairingPin(pub(super) device::PairingPin);

#[wasm_bindgen]
impl PairingPin {
  /// Verify saved expectations against the read-back A share and a fresh
  /// authenticated observation of A under this device's key.
  pub fn verify(
    device_key: &DeviceKey,
    saved: &JsPinData,
    stored_user: &DeviceShare,
    active_user: Option<JsActiveUserEnrollment>,
  ) -> JsResult<Self> {
    let saved: PinData = json_in(saved.as_ref())?;
    let active = active_user
      .map(|value| json_in::<ActiveUserEnrollment>(value.as_ref()))
      .transpose()?
      .map(|active| {
        (
          active.enrollment_id.to_bytes(),
          PairId::from_bytes(active.pair_id.to_bytes()),
        )
      });
    device::PairingPin::verify(
      device::PairingPinData {
        sender: rime_core::PublicKey::from_bytes(saved.sender_key.to_bytes()).map_err(error)?,
        account: saved.account_id.to_bytes(),
        user_enrollment_id: saved.user_enrollment_id.to_bytes(),
        user_pair_id: PairId::from_bytes(saved.user_pair_id.to_bytes()),
        user_group_key: rime_core::PublicKey::from_bytes(saved.user_group_key.to_bytes())
          .map_err(error)?,
        signer_group_key: rime_core::PublicKey::from_bytes(saved.signer_group_key.to_bytes())
          .map_err(error)?,
      },
      device_key.0.public_key(),
      &stored_user.0,
      active,
    )
    .map(Self)
    .map_err(error)
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct PairingSession {
  key: Rc<device::DeviceKey>,
  session: device::PairingSession,
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct PairingResult {
  enrollment: EnrollmentResult,
  context: device::EnrollmentContext,
  sender: rime_core::PublicKey,
  anchor: device::TrustAnchor,
}

#[wasm_bindgen]
impl PairingResult {
  #[wasm_bindgen(getter)]
  pub fn share(&self) -> DeviceShare {
    self.enrollment.share()
  }

  #[wasm_bindgen(getter)]
  pub fn binding(&self) -> Binding {
    self.enrollment.binding()
  }

  #[wasm_bindgen(getter, js_name = accountId)]
  pub fn account_id(&self) -> String {
    Hex32::from_bytes(&self.context.account).into()
  }

  #[wasm_bindgen(getter, js_name = groupKey)]
  pub fn group_key(&self) -> String {
    self.context.group_key.to_hex()
  }

  #[wasm_bindgen(getter, js_name = senderKey)]
  pub fn sender_key(&self) -> String {
    self.sender.to_hex()
  }

  #[wasm_bindgen(getter)]
  pub fn anchor(&self) -> JsResult<Uint8Array> {
    encode(&self.anchor)
  }
}

#[derive(Serialize)]
struct Invite<'a> {
  v: u8,
  server: &'a str,
  device_key: String,
  pairing_secret: &'a str,
}

#[wasm_bindgen]
impl PairingSession {
  pub fn create(device_key: &DeviceKey) -> Self {
    Self {
      key: Rc::clone(&device_key.0),
      session: device::PairingSession::new(&device_key.0, &mut OsRng),
    }
  }

  /// Creates a QR session whose only accepted plaintext is B for the pin.
  #[wasm_bindgen(js_name = createWithPin)]
  pub fn create_with_pin(device_key: &DeviceKey, pin: PairingPin) -> JsResult<Self> {
    Ok(Self {
      key: Rc::clone(&device_key.0),
      session: device::PairingSession::new_with_pin(&device_key.0, pin.0, &mut OsRng)
        .map_err(error)?,
    })
  }

  pub fn invite(&self, server_origin: &str) -> JsResult<JsString> {
    auth::check_origin(server_origin).map_err(|_| JsError::new("invalid server origin"))?;
    let secret = self.session.pairing_secret().to_bytes();
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(secret.as_slice()));
    let invite = Invite {
      v: 1,
      server: server_origin,
      device_key: self.key.public_key().to_hex(),
      pairing_secret: &encoded,
    };
    let json = Zeroizing::new(serde_json::to_vec(&invite).map_err(error)?);
    let mut uri = Zeroizing::new(String::with_capacity(
      rime_api::PAIRING_URI_PREFIX.len() + (json.len() * 4).div_ceil(3),
    ));
    uri.push_str(rime_api::PAIRING_URI_PREFIX);
    URL_SAFE_NO_PAD.encode_string(json.as_slice(), &mut uri);
    Ok(JsString::from(uri.as_str()))
  }

  #[wasm_bindgen(js_name = openBundle)]
  pub fn open_bundle(
    &mut self,
    enrollment_id_hex: &str,
    purpose: Purpose,
    bundle: &JsBundle,
  ) -> JsResult<PairingResult> {
    with_bundle(
      enrollment_id_hex,
      purpose,
      bundle,
      |id, purpose, sealed, from_server| {
        self
          .session
          .open_bundle(&self.key, id, purpose, sealed, from_server)
      },
    )
  }
}

pub(super) fn with_bundle(
  enrollment_id_hex: &str,
  purpose: Purpose,
  bundle: &JsBundle,
  open: impl FnOnce(
    [u8; 32],
    rime_core::KeyPurpose,
    &device::SealedBox,
    &[u8],
  ) -> rime_core::Result<channel::OpenedBundle>,
) -> JsResult<PairingResult> {
  use device::Wire as _;
  let enrollment_id = parse_hex(enrollment_id_hex)?;
  if parse_hex::<32>(&bundle.enrollment_id().map_err(property_error)?)? != enrollment_id {
    return Err(JsError::new("bundle names another enrollment"));
  }
  let from_server = Zeroizing::new(bundle.from_server().map_err(property_error)?);
  let sealed = read_box(&bundle.sealed_from_source().map_err(property_error)?)?;
  let opened = open(
    enrollment_id,
    purpose.core()?,
    &sealed,
    &read_base64(&from_server, device::ServerToNewDevice::MAX_LEN)?,
  )
  .map_err(error)?;
  Ok(PairingResult {
    enrollment: EnrollmentResult::new(opened.share, opened.binding),
    context: opened.context,
    sender: opened.sender,
    anchor: opened.anchor,
  })
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct ReshareResult {
  from_old: device::ForNewDevice,
  for_server: device::ForServer,
}

#[wasm_bindgen]
impl ReshareResult {
  #[wasm_bindgen(getter, js_name = forNewDevice)]
  pub fn for_new_device(&self) -> JsResult<Uint8Array> {
    encode(&self.from_old)
  }

  #[wasm_bindgen(getter, js_name = forServer)]
  pub fn for_server(&self) -> JsResult<Uint8Array> {
    encode(&self.for_server)
  }
}

#[wasm_bindgen(js_name = knownSharesDigest)]
pub fn known_shares_digest(
  #[wasm_bindgen(unchecked_param_type = "string[]")] known_shares: &Array<JsString>,
) -> JsResult<String> {
  let shares = parse_shares(known_shares)?;
  device::known_shares_digest(&shares)
    .map(|digest| Hex32::from_bytes(&digest).into())
    .map_err(error)
}

fn parse_shares(known_shares: &Array<JsString>) -> JsResult<Vec<[u8; 33]>> {
  let count = known_shares.length();
  if usize::try_from(count).map_err(error)? > reshare::MAX_KNOWN_SHARES {
    return Err(JsError::new("too many known shares"));
  }
  (0..count)
    .map(|index| {
      let share = known_shares
        .get(index)
        .dyn_into::<JsString>()
        .map_err(|_| JsError::new("expected a verifying share string"))?;
      if share.length() != 66 {
        return Err(JsError::new("invalid verifying share length"));
      }
      let hex = share
        .as_string()
        .ok_or_else(|| JsError::new("expected a verifying share string"))?;
      parse_hex(&hex)
    })
    .collect()
}

#[wasm_bindgen(js_name = reshareStart)]
pub fn reshare_start(
  old: &DeviceShare,
  context: &Uint8Array,
  server_commitment: &Uint8Array,
  #[wasm_bindgen(unchecked_param_type = "string[]")] known_shares: &Array<JsString>,
) -> JsResult<ReshareResult> {
  let (from_old, for_server) = device::reshare_device_start(
    &old.0,
    &decode(context)?,
    decode(server_commitment)?,
    &parse_shares(known_shares)?,
    &mut OsRng,
  )
  .map_err(error)?;
  Ok(ReshareResult {
    from_old,
    for_server,
  })
}

#[wasm_bindgen(js_name = reshareContext)]
pub fn reshare_context(
  old: &DeviceShare,
  account_hex: &str,
  enrollment_id_hex: &str,
  new_device_hex: &str,
  #[wasm_bindgen(unchecked_param_type = "string[]")] known_shares: &Array<JsString>,
) -> JsResult<Uint8Array> {
  let known = parse_shares(known_shares)?;
  encode(&device::EnrollmentContext {
    account: parse_hex(account_hex)?,
    purpose: old.0.purpose(),
    group_key: old.0.public_key(),
    source_pair: old.0.pair_id(),
    enrollment_id: parse_hex(enrollment_id_hex)?,
    new_device_key: key(new_device_hex)?,
    known_shares: device::known_shares_digest(&known).map_err(error)?,
  })
}
