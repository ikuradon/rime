use std::rc::Rc;

use js_sys::{Array, Uint8Array};
use rand_core::{CryptoRng, OsRng, RngCore};
use rime_api::Hex;
use rime_core::{device, sas};
use wasm_bindgen::{JsError, JsValue, prelude::wasm_bindgen};

use super::pairing::{DeviceKey, JsBundle, JsSealedBox, PairingResult, with_bundle, write_box};
use super::{JsResult, Purpose, bytes, decode, error, parse_hex};

#[wasm_bindgen]
#[derive(Clone, Copy, Debug)]
pub enum SasKind {
  Commit1 = "commit1",
  Commit2 = "commit2",
  Open1 = "open1",
  Open2 = "open2",
  Confirm1 = "confirm1",
  Confirm2 = "confirm2",
  Cancel = "cancel",
}

impl SasKind {
  fn core(self) -> JsResult<sas::SasKind> {
    Ok(match self {
      Self::Commit1 => sas::SasKind::Commit1,
      Self::Commit2 => sas::SasKind::Commit2,
      Self::Open1 => sas::SasKind::Open1,
      Self::Open2 => sas::SasKind::Open2,
      Self::Confirm1 => sas::SasKind::Confirm1,
      Self::Confirm2 => sas::SasKind::Confirm2,
      Self::Cancel => sas::SasKind::Cancel,
      Self::__Invalid => return Err(JsError::new("invalid SAS kind")),
    })
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SasMessage(sas::SasMessage);

#[wasm_bindgen]
impl SasMessage {
  #[wasm_bindgen(getter)]
  pub fn sid(&self) -> String {
    Hex::from_bytes(&self.0.sid()).into()
  }

  #[wasm_bindgen(getter)]
  pub fn kind(&self) -> SasKind {
    match self.0.kind() {
      sas::SasKind::Commit1 => SasKind::Commit1,
      sas::SasKind::Commit2 => SasKind::Commit2,
      sas::SasKind::Open1 => SasKind::Open1,
      sas::SasKind::Open2 => SasKind::Open2,
      sas::SasKind::Confirm1 => SasKind::Confirm1,
      sas::SasKind::Confirm2 => SasKind::Confirm2,
      sas::SasKind::Cancel => SasKind::Cancel,
    }
  }

  #[wasm_bindgen(getter)]
  pub fn value(&self) -> Uint8Array {
    Uint8Array::from(self.0.value())
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SasAttempt {
  key: Rc<device::DeviceKey>,
  attempt: Option<sas::SasAttempt>,
}

impl SasAttempt {
  fn started(
    key: &DeviceKey,
    start: rime_core::Result<(sas::SasAttempt, sas::SasMessage)>,
  ) -> JsResult<(Self, SasMessage)> {
    let (attempt, commitment) = start.map_err(error)?;
    Ok((
      Self {
        key: Rc::clone(&key.0),
        attempt: Some(attempt),
      },
      SasMessage(commitment),
    ))
  }

  fn start_recipient_with(
    key: &DeviceKey,
    origin: &str,
    sid: &str,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> JsResult<(Self, SasMessage)> {
    Self::started(
      key,
      sas::SasAttempt::start_recipient(key.0.public_key(), origin, parse_hex(sid)?, rng),
    )
  }

  fn accept_source_with(
    key: &DeviceKey,
    origin: &str,
    sid: &str,
    account: &str,
    commitment: &Uint8Array,
    rng: &mut (impl RngCore + CryptoRng),
  ) -> JsResult<(Self, SasMessage)> {
    let sid = parse_hex(sid)?;
    let commitment =
      sas::SasMessage::from_parts(sid, sas::SasKind::Commit2, &bytes(commitment, 32)?)
        .map_err(error)?;
    Self::started(
      key,
      sas::SasAttempt::accept_source(
        key.0.public_key(),
        origin,
        sid,
        parse_hex(account)?,
        commitment,
        rng,
      ),
    )
  }
}

fn start_tuple((attempt, message): (SasAttempt, SasMessage)) -> Array {
  let pair = Array::new();
  pair.push(&JsValue::from(attempt));
  pair.push(&JsValue::from(message));
  pair
}

#[wasm_bindgen]
impl SasAttempt {
  /// Call after recording the new CSPRNG-generated sid and consuming an
  /// attempt. Pass a canonical HTTPS URL.origin within the restricted
  /// syntax in architecture §4.5.2.
  #[wasm_bindgen(js_name = startRecipient, unchecked_return_type = "[SasAttempt, SasMessage]")]
  pub fn start_recipient(key: &DeviceKey, origin: &str, sid: &str) -> JsResult<Array> {
    Self::start_recipient_with(key, origin, sid, &mut OsRng).map(start_tuple)
  }

  #[wasm_bindgen(js_name = acceptSource, unchecked_return_type = "[SasAttempt, SasMessage]")]
  pub fn accept_source(
    key: &DeviceKey,
    origin: &str,
    sid: &str,
    account: &str,
    commitment: &Uint8Array,
  ) -> JsResult<Array> {
    Self::accept_source_with(key, origin, sid, account, commitment, &mut OsRng).map(start_tuple)
  }

  pub fn receive(
    &mut self,
    sid: &str,
    kind: SasKind,
    value: &Uint8Array,
  ) -> JsResult<Option<SasMessage>> {
    let mut attempt = self
      .attempt
      .take()
      .ok_or_else(|| JsError::new("SAS attempt closed"))?;
    let message = sas::SasMessage::from_parts(parse_hex(sid)?, kind.core()?, &bytes(value, 182)?)
      .map_err(error)?;
    let reply = attempt.receive(message).map_err(error)?;
    self.attempt = Some(attempt);
    Ok(reply.map(SasMessage))
  }

  #[wasm_bindgen(js_name = emojiIndices)]
  pub fn emoji_indices(&self) -> JsResult<Uint8Array> {
    let attempt = self
      .attempt
      .as_ref()
      .ok_or_else(|| JsError::new("SAS attempt closed"))?;
    Ok(Uint8Array::from(
      attempt.emoji_indices().map_err(error)?.as_slice(),
    ))
  }

  #[wasm_bindgen(js_name = confirmLocal)]
  pub fn confirm_local(&mut self) -> JsResult<SasMessage> {
    let attempt = self
      .attempt
      .as_mut()
      .ok_or_else(|| JsError::new("SAS attempt closed"))?;
    attempt.confirm_local().map(SasMessage).map_err(error)
  }

  #[wasm_bindgen(unchecked_return_type = "SasSource | SasRecipient")]
  pub fn finish(self) -> JsResult<JsValue> {
    let attempt = self
      .attempt
      .ok_or_else(|| JsError::new("SAS attempt closed"))?;
    Ok(match attempt.finish().map_err(error)? {
      sas::SasPairing::Source(source) => SasSource {
        key: self.key,
        source,
      }
      .into(),
      sas::SasPairing::Recipient(recipient) => SasRecipient {
        key: self.key,
        recipient,
      }
      .into(),
    })
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SasSource {
  key: Rc<device::DeviceKey>,
  source: sas::SasSource,
}

#[wasm_bindgen]
impl SasSource {
  #[wasm_bindgen(getter, js_name = recipientKey)]
  pub fn recipient_key(&self) -> String {
    self.source.recipient_key().to_hex()
  }

  #[wasm_bindgen(js_name = sealBundle)]
  pub fn seal_bundle(&self, bundle: &Uint8Array, anchor: &Uint8Array) -> JsResult<JsSealedBox> {
    let sealed = self
      .source
      .seal_bundle(&self.key, &decode(bundle)?, &decode(anchor)?, &mut OsRng)
      .map_err(error)?;
    write_box(&sealed)
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SasRecipient {
  key: Rc<device::DeviceKey>,
  recipient: sas::SasRecipient,
}

#[wasm_bindgen]
impl SasRecipient {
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
          .recipient
          .open_bundle(&self.key, id, purpose, sealed, from_server)
      },
    )
  }
}

#[cfg(test)]
mod tests;
