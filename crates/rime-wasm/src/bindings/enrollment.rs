use std::rc::Rc;

use js_sys::{Promise, Uint8Array};
use rand_core::OsRng;
use rime_api::{Hex32, Hex33};
use rime_core::{PairId, PairShare, Role, device};
use wasm_bindgen::{JsCast, JsError, JsValue, prelude::wasm_bindgen};
use wasm_bindgen_futures::{JsFuture, future_to_promise};
use zeroize::Zeroizing;

use super::{JsResult, Purpose, bytes, decode, encode, error, key, parse_hex};

#[wasm_bindgen]
#[derive(Debug)]
pub struct DeviceShare(pub(super) Rc<PairShare>);

impl From<PairShare> for DeviceShare {
  fn from(share: PairShare) -> Self {
    Self(Rc::new(share))
  }
}

#[wasm_bindgen]
impl DeviceShare {
  pub fn open(stored: &Uint8Array, purpose: Purpose, group_key_hex: &str) -> JsResult<Self> {
    let stored = bytes(stored, 4096)?;
    let share =
      PairShare::import_secret(&stored, purpose.core()?, key(group_key_hex)?).map_err(error)?;
    if share.role() != Role::Device {
      return Err(JsError::new("expected a device share"));
    }
    Ok(share.into())
  }

  #[wasm_bindgen(getter, js_name = pairId)]
  pub fn pair_id(&self) -> String {
    String::from(Hex32::from_bytes(&self.0.pair_id().to_bytes()))
  }

  #[wasm_bindgen(getter)]
  pub fn purpose(&self) -> Purpose {
    match self.0.purpose() {
      rime_core::KeyPurpose::User => Purpose::User,
      rime_core::KeyPurpose::Signer => Purpose::Signer,
    }
  }

  #[wasm_bindgen(getter, js_name = publicKey)]
  pub fn public_key(&self) -> String {
    self.0.public_key().to_hex()
  }

  #[wasm_bindgen(js_name = verifyingShare)]
  pub fn verifying_share(&self) -> JsResult<String> {
    self
      .0
      .verifying_share(Role::Device)
      .map(|value| Hex33::from_bytes(&value).into())
      .map_err(error)
  }

  pub fn export(&self) -> JsResult<Uint8Array> {
    Ok(Uint8Array::from(
      self.0.export_secret().map_err(error)?.as_slice(),
    ))
  }
}

#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct Binding(pub(super) device::EnrollmentBinding);

#[wasm_bindgen]
#[derive(Debug)]
pub struct EnrollmentResult {
  share: DeviceShare,
  binding: Binding,
}

impl EnrollmentResult {
  pub(super) fn new(share: PairShare, binding: device::EnrollmentBinding) -> Self {
    Self {
      share: share.into(),
      binding: Binding(binding),
    }
  }
}

#[wasm_bindgen]
impl EnrollmentResult {
  #[wasm_bindgen(getter)]
  pub fn share(&self) -> DeviceShare {
    DeviceShare(Rc::clone(&self.share.0))
  }

  #[wasm_bindgen(getter)]
  pub fn binding(&self) -> Binding {
    self.binding.clone()
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct DkgSession {
  first: Option<device::Part1State>,
  second: Option<device::Part2State>,
  commitment: device::Round1Package,
}

#[wasm_bindgen]
impl DkgSession {
  pub fn start(purpose: Purpose, account_hex: &str, enrollment_id_hex: &str) -> JsResult<Self> {
    let ctx = device::DkgContext {
      account: parse_hex(account_hex)?,
      enrollment_id: parse_hex(enrollment_id_hex)?,
      purpose: purpose.core()?,
    };
    let (first, commitment) = device::dkg_part1(&ctx, Role::Device, &mut OsRng).map_err(error)?;
    Ok(Self {
      first: Some(first),
      second: None,
      commitment,
    })
  }

  pub fn round1(&self) -> JsResult<Uint8Array> {
    encode(&self.commitment)
  }

  pub fn round2(&mut self, server_round1: &Uint8Array) -> JsResult<Uint8Array> {
    let message = decode(server_round1)?;
    let state = self
      .first
      .take()
      .ok_or_else(|| JsError::new("round 1 already consumed"))?;
    let (state, response) = device::dkg_part2(state, &message).map_err(error)?;
    self.second = Some(state);
    encode(&response)
  }

  pub fn finish(&mut self, server_round2: &Uint8Array) -> JsResult<EnrollmentResult> {
    let message = decode(server_round2)?;
    let state = self
      .second
      .take()
      .ok_or_else(|| JsError::new("round 2 is not available"))?;
    let result = device::dkg_part3(state, &message).map_err(error)?;
    Ok(EnrollmentResult::new(result.share, result.binding))
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct ImportResult {
  enrollment: EnrollmentResult,
  for_server: device::ForServerImport,
  takeover: device::TakeoverProof,
}

#[wasm_bindgen]
impl ImportResult {
  #[wasm_bindgen(getter)]
  pub fn share(&self) -> DeviceShare {
    self.enrollment.share()
  }

  #[wasm_bindgen(getter)]
  pub fn binding(&self) -> Binding {
    self.enrollment.binding()
  }

  #[wasm_bindgen(getter, js_name = forServer)]
  pub fn for_server(&self) -> JsResult<Uint8Array> {
    encode(&self.for_server)
  }

  #[wasm_bindgen(getter)]
  pub fn takeover(&self) -> JsResult<Uint8Array> {
    encode(&self.takeover)
  }
}

#[wasm_bindgen(js_name = importNsec)]
pub fn import_nsec(
  nsec: String,
  account_hex: &str,
  enrollment_id_hex: &str,
  origin: &str,
  expires_at: u64,
) -> JsResult<ImportResult> {
  let nsec = Zeroizing::new(nsec);
  let imported = device::import_nsec(
    nsec,
    parse_hex(account_hex)?,
    parse_hex(enrollment_id_hex)?,
    origin,
    expires_at,
    &mut OsRng,
  )
  .map_err(error)?;
  let binding = imported.context.binding();
  Ok(ImportResult {
    enrollment: EnrollmentResult::new(imported.device, binding),
    for_server: imported.for_server,
    takeover: imported.takeover,
  })
}

#[wasm_bindgen(typescript_custom_section)]
const STORE_TS: &str = r#"
export interface JsShareStore {
  /** Resolves after the write commits. */
  write(pairIdHex: string, bytes: Uint8Array): Promise<void>;
  /** Reads the committed slot. Returns null for a missing slot. */
  read(pairIdHex: string): Promise<Uint8Array | null>;
}
"#;

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "JsShareStore")]
  pub type JsShareStore;

  #[wasm_bindgen(method, catch, js_name = write)]
  fn write_slot(
    this: &JsShareStore,
    pair_id_hex: &str,
    bytes: Uint8Array,
  ) -> Result<JsValue, JsValue>;
  #[wasm_bindgen(method, catch, js_name = read)]
  fn read_slot(this: &JsShareStore, pair_id_hex: &str) -> Result<JsValue, JsValue>;
}

// Use an async boundary so inspection and normalization exceptions reject too.
#[wasm_bindgen(inline_js = "
export async function normalizeStorePromise(value) {
  // Calling the native method checks for a real Promise across realms.
  return await Promise.resolve(Promise.prototype.then.call(value));
}
")]
extern "C" {
  #[wasm_bindgen(js_name = normalizeStorePromise)]
  fn normalize_store_promise(value: JsValue) -> Promise;
}

async fn store_result(value: Result<JsValue, JsValue>) -> Result<JsValue, device::StoreError> {
  let value = value.map_err(|_| device::StoreError)?;
  JsFuture::from(normalize_store_promise(value))
    .await
    .map_err(|_| device::StoreError)
}

impl device::AsyncShareStore for JsShareStore {
  async fn write(&mut self, pair: PairId, bytes: &[u8]) -> Result<(), device::StoreError> {
    let pair = Hex32::from_bytes(&pair.to_bytes());
    let result = store_result(self.write_slot(pair.as_str(), Uint8Array::from(bytes))).await?;
    if !result.is_undefined() {
      return Err(device::StoreError);
    }
    Ok(())
  }

  async fn read(&self, pair: PairId) -> Result<Option<Zeroizing<Vec<u8>>>, device::StoreError> {
    let pair = Hex32::from_bytes(&pair.to_bytes());
    let value = store_result(self.read_slot(pair.as_str())).await?;
    if value.is_null() {
      return Ok(None);
    }
    let value = value
      .dyn_into::<Uint8Array>()
      .map_err(|_| device::StoreError)?;
    bytes(&value, 4096)
      .map(Some)
      .map_err(|_| device::StoreError)
  }
}

#[wasm_bindgen(js_name = storeAndRespond, unchecked_return_type = "Promise<Uint8Array>")]
pub fn store_and_respond(
  share: &DeviceShare,
  mut store: JsShareStore,
  binding: &Binding,
  challenge: &Uint8Array,
) -> Promise<Uint8Array> {
  let share = Rc::clone(&share.0);
  let binding = binding.0;
  // Snapshot the challenge before yielding to JS.
  let challenge = decode(challenge);
  future_to_promise(async move {
    let answer =
      device::store_and_respond_async(&share, &mut store, &binding, &challenge?, &mut OsRng)
        .await
        .map_err(error)?;
    Ok(encode(&answer)?.into())
  })
  .unchecked_into()
}
