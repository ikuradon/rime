use rime_api::{Hex32, UnsignedNostrEvent};
use rime_core::{event::UnsignedEvent, nip46};
use serde_json::json;
use wasm_bindgen::{JsError, JsValue, prelude::wasm_bindgen};

use super::jobs::JsUnsignedEvent;
use super::{JsResult, error, json_in, json_out, key};

#[wasm_bindgen(typescript_custom_section)]
const NIP46_TS: &str = r#"
export type Nip46Method =
  | "connect" | "get_public_key" | "ping" | "sign_event"
  | "nip44_encrypt" | "nip44_decrypt" | "nip04_encrypt" | "nip04_decrypt"
  | "switch_relays" | "logout";
export type Nip46Request = { id: string } & (
  | { method: "connect"; signer: string; secret: string | null; requestedPermissions: string | null;
      metadata: { name: string | null; url: string | null; image: string | null } | null }
  | { method: "sign_event"; event: UnsignedNostrEvent }
  | { method: "nip44_encrypt" | "nip04_encrypt"; peer: string; plaintext: string }
  | { method: "nip44_decrypt" | "nip04_decrypt"; peer: string; ciphertext: string }
  | { method: "get_public_key" | "ping" | "switch_relays" | "logout" | "unsupported" }
);
"#;

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "Nip46Request")]
  pub type JsNip46Request;
}

/// Throws an Error with an `id` property when the outer request ID is valid.
#[wasm_bindgen(js_name = parseNip46Request)]
pub fn parse_nip46_request(text: &str, user_pubkey: &str) -> Result<JsNip46Request, JsValue> {
  use nip46::Method;
  let request = match nip46::parse_request(text, key(user_pubkey)?) {
    Ok(request) => request,
    Err(rejection) => {
      let error = js_sys::Error::new(&rejection.to_string());
      if let Some(id) = rejection.id() {
        js_sys::Reflect::set(&error, &JsValue::from_str("id"), &JsValue::from_str(id))?;
      }
      return Err(error.into());
    }
  };
  let id = request.id;
  let output = match request.method {
    Method::Connect {
      signer,
      secret,
      requested_permissions,
      metadata,
    } => {
      let metadata = metadata.map(|value| {
        json!({
          "name": value.name, "url": value.url, "image": value.image,
        })
      });
      json!({
        "id": id, "method": "connect", "signer": signer.to_hex(),
        "secret": secret, "requestedPermissions": requested_permissions, "metadata": metadata,
      })
    }
    Method::SignEvent(event) => {
      let event = UnsignedNostrEvent {
        pubkey: Hex32::from_bytes(&event.pubkey.to_bytes()),
        created_at: event.created_at,
        kind: event.kind,
        tags: event.tags,
        content: event.content,
      };
      json!({ "id": id, "method": "sign_event", "event": event })
    }
    Method::Nip44Encrypt { peer, plaintext } => {
      json!({ "id": id, "method": "nip44_encrypt", "peer": peer.to_hex(), "plaintext": plaintext })
    }
    Method::Nip04Encrypt { peer, plaintext } => {
      json!({ "id": id, "method": "nip04_encrypt", "peer": peer.to_hex(), "plaintext": plaintext })
    }
    Method::Nip44Decrypt { peer, ciphertext } => {
      json!({ "id": id, "method": "nip44_decrypt", "peer": peer.to_hex(), "ciphertext": ciphertext })
    }
    Method::Nip04Decrypt { peer, ciphertext } => {
      json!({ "id": id, "method": "nip04_decrypt", "peer": peer.to_hex(), "ciphertext": ciphertext })
    }
    Method::GetPublicKey => json!({ "id": id, "method": "get_public_key" }),
    Method::Ping => json!({ "id": id, "method": "ping" }),
    Method::SwitchRelays => json!({ "id": id, "method": "switch_relays" }),
    Method::Logout => json!({ "id": id, "method": "logout" }),
    Method::Unsupported => json!({ "id": id, "method": "unsupported" }),
  };
  Ok(json_out(&output)?)
}

/// Computes the NIP-01 ID of an unsigned event.
#[wasm_bindgen(js_name = eventId)]
pub fn event_id(input: &JsUnsignedEvent) -> JsResult<String> {
  let event: UnsignedNostrEvent = json_in(input.as_ref())?;
  if event.created_at > (1 << 53) - 1 {
    return Err(JsError::new(
      "event timestamp exceeds the JS safe integer range",
    ));
  }
  let event = UnsignedEvent {
    pubkey: key(event.pubkey.as_str())?,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags,
    content: event.content,
  };
  Ok(Hex32::from_bytes(&event.id()).into())
}

#[wasm_bindgen(js_name = nip46Response)]
pub fn nip46_response(
  id: &str,
  result: Option<String>,
  failure: Option<String>,
) -> JsResult<String> {
  let outcome = match (result.as_deref(), failure.as_deref()) {
    (Some(result), None) => Ok(result),
    (None, Some(failure)) => Err(failure),
    _ => return Err(JsError::new("expected exactly one NIP-46 result or error")),
  };
  nip46::response(id, outcome).map_err(error)
}

#[wasm_bindgen(js_name = isNip04Content)]
pub fn is_nip04_content(content: &str) -> bool {
  nip46::is_nip04_content(content)
}

#[cfg(test)]
mod tests {
  #![allow(clippy::unwrap_used, reason = "test fixtures and assertions")]

  use serde_json::Value;
  use wasm_bindgen_test::wasm_bindgen_test;

  use super::*;

  #[wasm_bindgen_test]
  fn parses_a_signing_draft_and_computes_its_event_id() {
    let vector: Value = serde_json::from_str(include_str!(
      "../../../rime-core/src/nip46/event-vector.json"
    ))
    .unwrap();
    let user_pubkey = vector["pubkey"].as_str().unwrap();
    let request = json!({
      "id": "wasm-test",
      "method": "sign_event",
      "params": [vector["draft"].to_string()],
    });
    let parsed = parse_nip46_request(&request.to_string(), user_pubkey).unwrap();
    let parsed: Value = json_in(parsed.as_ref()).unwrap();
    assert_eq!(parsed["event"]["pubkey"], user_pubkey);
    let event: JsUnsignedEvent = json_out(&parsed["event"]).unwrap();
    assert_eq!(event_id(&event).unwrap(), vector["id"].as_str().unwrap());
  }
}
