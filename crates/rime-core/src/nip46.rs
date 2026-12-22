//! Plaintext NIP-46 messages. Transport authentication, authorization and
//! cryptography belong to the caller.

use serde::de::IgnoredAny;
use serde_json::{Map, Value, json};

use crate::error::{Error, Result};
use crate::event::{KIND_NIP46, UnsignedEvent};
use crate::nip44::MAX_PLAINTEXT;
use crate::share::PublicKey;

const MAX_ID_BYTES: usize = 256;
const MAX_METHOD_BYTES: usize = 64;
const MAX_PARAMS: usize = 4;
const MAX_CONNECT_FIELD_BYTES: usize = 4096;
const MAX_EVENT_DRAFT_BYTES: usize = 256 * 1024;
const MAX_TAGS: usize = 2048;
const MAX_TAG_FIELDS: usize = 256;
const MAX_SAFE_TIMESTAMP: u64 = (1 << 53) - 1;

#[derive(PartialEq, Eq)]
pub struct Request {
  pub id: String,
  pub method: Method,
}

// A request can carry credentials and private event or DM content.
impl std::fmt::Debug for Request {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.debug_struct("Request").finish_non_exhaustive()
  }
}

#[derive(PartialEq, Eq)]
pub enum Method {
  /// The first parameter (the remote signer key) is not kept: the event is
  /// already addressed and encrypted to B, and some clients leave it empty or
  /// send another key.
  Connect {
    secret: Option<String>,
    requested_permissions: Option<String>,
    metadata: Option<ClientMetadata>,
  },
  GetPublicKey,
  Ping,
  SignEvent(UnsignedEvent),
  Nip44Encrypt {
    peer: PublicKey,
    plaintext: String,
  },
  Nip44Decrypt {
    peer: PublicKey,
    ciphertext: String,
  },
  Nip04Encrypt {
    peer: PublicKey,
    plaintext: String,
  },
  Nip04Decrypt {
    peer: PublicKey,
    ciphertext: String,
  },
  SwitchRelays,
  Logout,
  Unsupported,
}

impl std::fmt::Debug for Method {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.debug_struct("Method").finish_non_exhaustive()
  }
}

/// Unauthenticated display hints supplied by the client.
#[derive(PartialEq, Eq)]
pub struct ClientMetadata {
  pub name: Option<String>,
  pub url: Option<String>,
  pub image: Option<String>,
}

impl std::fmt::Debug for ClientMetadata {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter
      .debug_struct("ClientMetadata")
      .finish_non_exhaustive()
  }
}

fn validate_id(id: &str) -> Result<()> {
  if id.is_empty() || id.len() > MAX_ID_BYTES || id.trim() != id || id.chars().any(char::is_control)
  {
    return Err(Error::Policy("invalid NIP-46 request id"));
  }
  Ok(())
}

/// The outer fields of a decrypted request. The other top-level fields are
/// ignored.
pub(crate) struct WireRequest {
  pub id: String,
  /// `None` when the ID is readable but the method is not a string or the
  /// params are not an array of strings. Such a request only gets an error.
  pub call: Option<WireCall>,
}

#[derive(serde::Deserialize)]
pub(crate) struct WireCall {
  pub method: String,
  pub params: Vec<String>,
}

/// Reads the ID of a NIP-46 message without interpreting the other values, so
/// that a message with an unusable value can still be answered. Fails when
/// `id`, `method` or `params` is repeated: its meaning is ambiguous.
pub(crate) fn message_id(text: &str) -> Result<String> {
  #[derive(serde::Deserialize)]
  struct Envelope {
    id: String,
    #[serde(default, rename = "method")]
    _method: IgnoredAny,
    #[serde(default, rename = "params")]
    _params: IgnoredAny,
  }
  let invalid = || Error::Policy("not a NIP-46 message");
  // The derived reader would also take the fields from an array.
  if text.len() > MAX_PLAINTEXT || !text.trim_start().starts_with('{') {
    return Err(invalid());
  }
  let envelope: Envelope = serde_json::from_str(text).map_err(|_| invalid())?;
  Ok(envelope.id)
}

pub(crate) fn wire_request(text: &str) -> Result<WireRequest> {
  let id = message_id(text)?;
  validate_id(&id)?;
  Ok(WireRequest {
    id,
    call: serde_json::from_str(text).ok(),
  })
}

fn object(text: &str, max_bytes: usize) -> Result<Map<String, Value>> {
  if text.len() > max_bytes {
    return Err(Error::Policy("NIP-46 JSON exceeds the length limit"));
  }
  match serde_json::from_str(text) {
    Ok(Value::Object(fields)) => Ok(fields),
    _ => Err(Error::Policy("expected a NIP-46 JSON object")),
  }
}

fn take_string(fields: &mut Map<String, Value>, field: &str) -> Result<Option<String>> {
  match fields.remove(field) {
    None => Ok(None),
    Some(Value::String(value)) => Ok(Some(value)),
    _ => Err(Error::Policy("expected a string field")),
  }
}

/// An optional display hint; null is the same as a missing field.
fn hint(fields: &mut Map<String, Value>, field: &str) -> Result<Option<String>> {
  if fields.get(field).is_some_and(Value::is_null) {
    return Ok(None);
  }
  take_string(fields, field)
}

/// A rejected request. The validated ID is available for an error response
/// when the envelope was readable.
#[derive(thiserror::Error)]
#[error("{reason}")]
pub struct RequestError {
  id: Option<String>,
  reason: Error,
}

impl RequestError {
  /// The validated outer request ID, if available.
  pub fn id(&self) -> Option<&str> {
    self.id.as_deref()
  }
}

impl std::fmt::Debug for RequestError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter
      .debug_struct("RequestError")
      .field("reason", &self.reason)
      .finish_non_exhaustive()
  }
}

/// Interprets a decrypted request. `user` is the trusted A key.
/// Unknown methods have a validated request ID and map to `Unsupported`.
///
/// # Errors
///
/// Fails on invalid types, arity, size, public keys or an event that A
/// cannot sign. The error carries the ID unless the ID is unreadable or
/// invalid, or a request field is repeated.
pub fn parse_request(text: &str, user: PublicKey) -> std::result::Result<Request, RequestError> {
  let WireRequest { id, call } =
    wire_request(text).map_err(|reason| RequestError { id: None, reason })?;
  match parse_call(call, user) {
    Ok(method) => Ok(Request { id, method }),
    Err(reason) => Err(RequestError {
      id: Some(id),
      reason,
    }),
  }
}

fn parse_call(call: Option<WireCall>, user: PublicKey) -> Result<Method> {
  let call = call.ok_or(Error::Policy(
    "NIP-46 needs a method name and an array of strings",
  ))?;
  if call.method.is_empty() || call.method.len() > MAX_METHOD_BYTES {
    return Err(Error::Policy("invalid NIP-46 method name"));
  }
  if call.params.len() > MAX_PARAMS {
    return Err(Error::Policy("invalid NIP-46 parameters"));
  }
  let params: Vec<_> = call.params.iter().map(String::as_str).collect();
  parse_method(&call.method, &params, user)
}

fn parse_method(name: &str, params: &[&str], user: PublicKey) -> Result<Method> {
  use Method::{
    GetPublicKey, Logout, Nip04Decrypt, Nip04Encrypt, Nip44Decrypt, Nip44Encrypt, Ping, SignEvent,
    SwitchRelays, Unsupported,
  };
  let invalid = || Error::Policy("invalid NIP-46 parameters");
  Ok(match name {
    "connect" => parse_connect(params)?,
    // Some clients send one spare parameter with these two.
    "get_public_key" if params.len() <= 1 => GetPublicKey,
    "ping" if params.len() <= 1 => Ping,
    "switch_relays" if params.is_empty() => SwitchRelays,
    "logout" if params.is_empty() => Logout,
    "sign_event" => {
      let [event] = params else {
        return Err(invalid());
      };
      SignEvent(user_event(event, user)?)
    }
    "nip44_encrypt" | "nip44_decrypt" | "nip04_encrypt" | "nip04_decrypt" => {
      // Ciphertext stays opaque until the existing decryption path. Its
      // failures must produce a single error response.
      let [peer, body] = params else {
        return Err(invalid());
      };
      if body.is_empty() && name != "nip04_encrypt" {
        return Err(invalid());
      }
      let peer = PublicKey::from_hex(peer)?;
      let body = (*body).to_owned();
      match name {
        "nip44_encrypt" => Nip44Encrypt {
          peer,
          plaintext: body,
        },
        "nip44_decrypt" => Nip44Decrypt {
          peer,
          ciphertext: body,
        },
        "nip04_encrypt" => Nip04Encrypt {
          peer,
          plaintext: body,
        },
        _ => Nip04Decrypt {
          peer,
          ciphertext: body,
        },
      }
    }
    "get_public_key" | "ping" | "switch_relays" | "logout" => return Err(invalid()),
    _ => Unsupported,
  })
}

fn parse_connect(params: &[&str]) -> Result<Method> {
  let [_signer, options @ ..] = params else {
    return Err(Error::Policy("connect requires its first parameter"));
  };
  if params
    .iter()
    .any(|value| value.len() > MAX_CONNECT_FIELD_BYTES)
  {
    return Err(Error::Policy("connect parameter exceeds the length limit"));
  }
  let metadata = options
    .get(2)
    .filter(|text| !text.is_empty())
    .map(|text| -> Result<ClientMetadata> {
      let mut fields = object(text, MAX_CONNECT_FIELD_BYTES)?;
      Ok(ClientMetadata {
        name: hint(&mut fields, "name")?,
        url: hint(&mut fields, "url")?,
        image: hint(&mut fields, "image")?,
      })
    })
    .transpose()?;
  Ok(Method::Connect {
    secret: options
      .first()
      .filter(|value| !value.is_empty())
      .map(|value| (*value).to_owned()),
    requested_permissions: options
      .get(1)
      .filter(|value| !value.is_empty())
      .map(|value| (*value).to_owned()),
    metadata,
  })
}

/// Constructs the actual unsigned event for A. Any input ID or signature
/// is discarded, and an empty author is the same as a missing one. Compute
/// the ID with [`UnsignedEvent::id`].
///
/// # Errors
///
/// Fails for an invalid draft, an author other than A, or kind 24133.
pub fn user_event(text: &str, user: PublicKey) -> Result<UnsignedEvent> {
  let mut fields = object(text, MAX_EVENT_DRAFT_BYTES)?;
  let invalid = || Error::Policy("invalid NIP-46 event draft");
  if let Some(author) = take_string(&mut fields, "pubkey")?.filter(|key| !key.is_empty())
    && PublicKey::from_hex(&author)? != user
  {
    return Err(Error::Policy("event is not by key A"));
  }
  let kind = fields
    .get("kind")
    .and_then(Value::as_u64)
    .and_then(|value| u16::try_from(value).ok())
    .ok_or_else(invalid)?;
  if kind == KIND_NIP46 {
    return Err(Error::Policy("key A cannot sign kind 24133"));
  }
  let created_at = fields
    .get("created_at")
    .and_then(Value::as_u64)
    .filter(|value| *value <= MAX_SAFE_TIMESTAMP)
    .ok_or_else(invalid)?;
  let content = take_string(&mut fields, "content")?.ok_or_else(invalid)?;
  let Some(Value::Array(tags)) = fields.remove("tags") else {
    return Err(invalid());
  };
  if tags.len() > MAX_TAGS
    || tags.iter().any(|tag| {
      tag
        .as_array()
        .is_none_or(|fields| fields.len() > MAX_TAG_FIELDS)
    })
  {
    return Err(invalid());
  }
  let tags = serde_json::from_value(Value::Array(tags)).map_err(|_| invalid())?;
  Ok(UnsignedEvent {
    pubkey: user,
    created_at,
    kind,
    tags,
    content,
  })
}

/// Builds a JSON response with either a string result or an error.
/// Use the string `"null"` to report no change for `switch_relays`.
///
/// # Errors
///
/// Fails if the ID is invalid or the serialized response exceeds the NIP-44 limit.
pub fn response(id: &str, outcome: std::result::Result<&str, &str>) -> Result<String> {
  validate_id(id)?;
  let field = match outcome {
    Ok(result) => result,
    Err(error) => error,
  };
  if field.len() > MAX_PLAINTEXT {
    return Err(Error::Policy("NIP-46 response exceeds the length limit"));
  }
  let text = match outcome {
    Ok(result) => json!({ "id": id, "result": result }),
    Err(error) => json!({ "id": id, "error": error }),
  }
  .to_string();
  if text.len() > MAX_PLAINTEXT {
    return Err(Error::Policy("NIP-46 response exceeds the length limit"));
  }
  Ok(text)
}

/// Recognizes the legacy NIP-04 wire shape without decoding either part.
/// NIP-46 transports use this to drop legacy envelopes without responding.
pub fn is_nip04_content(content: &str) -> bool {
  fn base64_shape(text: &str) -> bool {
    let data = text.trim_end_matches('=');
    !data.is_empty()
      && text.len().is_multiple_of(4)
      && text.len() - data.len() <= 2
      && data
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
  }
  content
    .split_once("?iv=")
    .is_some_and(|(body, iv)| base64_shape(body) && base64_shape(iv))
}

#[cfg(test)]
mod tests;
