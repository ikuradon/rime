use js_sys::Uint8Array;
use rand_core::OsRng;
use rime_api::{Hex32, Hex64, NostrEvent, UnsignedNostrEvent};
use rime_core::{device, event::UnsignedEvent, nip04, nip44};
use wasm_bindgen::{JsCast, JsError, JsValue, prelude::wasm_bindgen};
use zeroize::Zeroizing;

use super::enrollment::DeviceShare;
use super::{JsResult, decode, encode, error, json_in, json_out, key, parse_hex};

#[wasm_bindgen(typescript_custom_section)]
const EVENT_TS: &str = r#"
export type UnsignedNostrEvent = import("../../../packages/api-types/src/index.js").UnsignedNostrEvent;
export type NostrEvent = import("../../../packages/api-types/src/index.js").NostrEvent;
"#;

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "UnsignedNostrEvent")]
  pub type JsUnsignedEvent;
  #[wasm_bindgen(typescript_type = "NostrEvent")]
  pub type JsSignedEvent;
}

fn event(input: &JsUnsignedEvent) -> JsResult<UnsignedEvent> {
  let event: UnsignedNostrEvent = json_in(input.as_ref())?;
  Ok(UnsignedEvent {
    pubkey: key(event.pubkey.as_str())?,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags,
    content: event.content,
  })
}

fn signed(value: rime_core::SignedEvent) -> JsResult<JsSignedEvent> {
  json_out(&NostrEvent {
    id: Hex32::from_bytes(&value.id),
    pubkey: Hex32::from_bytes(&value.event.pubkey.to_bytes()),
    created_at: value.event.created_at,
    kind: value.event.kind,
    tags: value.event.tags,
    content: value.event.content,
    sig: Hex64::from_bytes(&value.sig),
  })
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SigningRound {
  share: DeviceShare,
  nonce: Option<device::Nonce>,
  commitment: device::Commitment,
}

#[wasm_bindgen]
impl SigningRound {
  pub fn commit(share: &DeviceShare) -> Self {
    let (nonce, commitment) = device::commit(&share.0, &mut OsRng);
    Self {
      share: DeviceShare(std::rc::Rc::clone(&share.0)),
      nonce: Some(nonce),
      commitment,
    }
  }

  pub fn commitment(&self) -> JsResult<Uint8Array> {
    encode(&self.commitment)
  }

  #[wasm_bindgen(js_name = signEvent)]
  pub fn sign_event(
    &mut self,
    input: &JsUnsignedEvent,
    server_commitment: &Uint8Array,
  ) -> JsResult<Uint8Array> {
    let nonce = self
      .nonce
      .take()
      .ok_or_else(|| JsError::new("nonce already consumed"))?;
    let signature = device::sign_event(
      &self.share.0,
      nonce,
      &event(input)?,
      &self.commitment,
      &decode(server_commitment)?,
    )
    .map_err(error)?;
    encode(&signature)
  }

  #[wasm_bindgen(js_name = aggregateEvent)]
  pub fn aggregate_event(
    &self,
    input: &JsUnsignedEvent,
    server_commitment: &Uint8Array,
    device_share: &Uint8Array,
    server_share: &Uint8Array,
  ) -> JsResult<JsSignedEvent> {
    let event = device::aggregate(
      &self.share.0,
      &event(input)?,
      &self.commitment,
      &decode(server_commitment)?,
      &decode(device_share)?,
      &decode(server_share)?,
    )
    .map_err(error)?;
    signed(event)
  }
}

#[wasm_bindgen(js_name = verifySignature)]
pub fn verify_signature(
  input: &JsUnsignedEvent,
  expected: &str,
  event_id: &str,
  signature: &str,
) -> JsResult<JsSignedEvent> {
  let event = device::verify_signature(
    &event(input)?,
    key(expected)?,
    parse_hex(event_id)?,
    parse_hex(signature)?,
  )
  .map_err(error)?;
  signed(event)
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct UserConversationKey {
  pub(super) shared: device::SharedSecret,
  pub(super) nip44: nip44::ConversationKey,
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SignerConversationKey {
  pub(super) nip44: nip44::ConversationKey,
}

#[wasm_bindgen]
impl UserConversationKey {
  #[allow(
    clippy::unused_self,
    reason = "instance discriminator for the JS union"
  )]
  #[wasm_bindgen(getter, unchecked_return_type = "\"user\"")]
  pub fn purpose(&self) -> String {
    "user".into()
  }
}

#[wasm_bindgen]
impl SignerConversationKey {
  #[allow(
    clippy::unused_self,
    reason = "instance discriminator for the JS union"
  )]
  #[wasm_bindgen(getter, unchecked_return_type = "\"signer\"")]
  pub fn purpose(&self) -> String {
    "signer".into()
  }

  /// Stable keyed identifiers for a verified and decrypted NIP-46 request.
  #[wasm_bindgen(js_name = responseBinding, unchecked_return_type = "{ request_key: string; request_digest: string }")]
  pub fn response_binding(
    &self,
    account: &str,
    signer: &str,
    client: &str,
    plaintext: String,
  ) -> JsResult<JsValue> {
    let plaintext = Zeroizing::new(plaintext);
    let [request_key, request_digest] = self
      .nip44
      .response_binding(&parse_hex(account)?, key(signer)?, key(client)?, &plaintext)
      .map_err(error)?;
    json_out(&serde_json::json!({
      "request_key": Hex32::from_bytes(&request_key),
      "request_digest": Hex32::from_bytes(&request_digest),
    }))
  }
}

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "UserConversationKey | SignerConversationKey")]
  pub type ConversationKeyHandle;
}

#[wasm_bindgen(js_name = ecdhComplete)]
pub fn ecdh_complete(
  share: &DeviceShare,
  peer_hex: &str,
  partial: &Uint8Array,
) -> JsResult<ConversationKeyHandle> {
  let peer = key(peer_hex)?;
  let partial = super::bytes(partial, device::EcdhPartial::MAX_LEN)?;
  let partial = device::EcdhPartial::from_bytes(peer, &partial).map_err(error)?;
  let shared = device::ecdh_complete(&share.0, peer, &partial).map_err(error)?;
  let nip44 = nip44::ConversationKey::derive(&shared);
  let handle = match shared.purpose() {
    rime_core::KeyPurpose::User => JsValue::from(UserConversationKey { shared, nip44 }),
    rime_core::KeyPurpose::Signer => JsValue::from(SignerConversationKey { nip44 }),
  };
  Ok(handle.unchecked_into())
}

macro_rules! crypto_string {
  ($js:ident, $rust:ident, $handle:ident, $member:ident, $operation:path $(, $rng:expr)?) => {
    #[wasm_bindgen(js_name = $js)]
    pub fn $rust(handle: &$handle, input: String) -> JsResult<String> {
      let input = Zeroizing::new(input);
      $operation(&handle.$member, &input $(, $rng)?).map_err(error)
    }
  };
}

crypto_string!(
  nip44DecryptNip46,
  nip44_decrypt_nip46,
  SignerConversationKey,
  nip44,
  nip44::decrypt_nip46
);
crypto_string!(
  nip44EncryptNip46,
  nip44_encrypt_nip46,
  SignerConversationKey,
  nip44,
  nip44::encrypt_nip46,
  &mut OsRng
);
crypto_string!(
  nip44DecryptRpc,
  nip44_decrypt_rpc,
  UserConversationKey,
  nip44,
  nip44::decrypt_rpc
);
crypto_string!(
  nip44EncryptRpc,
  nip44_encrypt_rpc,
  UserConversationKey,
  nip44,
  nip44::encrypt_rpc,
  &mut OsRng
);
crypto_string!(
  nip04Decrypt,
  nip04_decrypt,
  UserConversationKey,
  shared,
  nip04::decrypt
);
crypto_string!(
  nip04Encrypt,
  nip04_encrypt,
  UserConversationKey,
  shared,
  nip04::encrypt,
  &mut OsRng
);
