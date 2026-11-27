//! Plaintext NIP-46 messages. Transport authentication, authorization and
//! cryptography belong to the caller.

use serde_json::{Map, Value, json};

use crate::error::{Error, Result};
use crate::event::{KIND_NIP46, UnsignedEvent};
use crate::nip44::MAX_PLAINTEXT;
use crate::share::PublicKey;

const MAX_ID_BYTES: usize = 256;
const MAX_METHOD_BYTES: usize = 64;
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
  Connect {
    signer: PublicKey,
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

/// Validated wire fields before method interpretation.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BindingRequest {
  pub id: String,
  pub method: String,
  pub params: Vec<String>,
}

pub(crate) fn binding_request(text: &str) -> Result<BindingRequest> {
  let invalid = || Error::Policy("invalid NIP-46 binding request");
  if text.len() > MAX_PLAINTEXT {
    return Err(invalid());
  }
  if !text.trim_start().starts_with('{') {
    return Err(invalid());
  }
  let request: BindingRequest = serde_json::from_str(text).map_err(|_| invalid())?;
  validate_id(&request.id)?;
  if request.method.is_empty()
    || request.method.len() > MAX_METHOD_BYTES
    || request.params.len() > 4
  {
    return Err(invalid());
  }
  Ok(request)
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
/// cannot sign.
pub fn parse_request(text: &str, user: PublicKey) -> std::result::Result<Request, RequestError> {
  let without_id = |reason| RequestError { id: None, reason };
  let mut fields = object(text, MAX_PLAINTEXT).map_err(without_id)?;
  let id = take_string(&mut fields, "id")
    .map_err(without_id)?
    .ok_or_else(|| without_id(Error::Policy("missing NIP-46 request id")))?;
  validate_id(&id).map_err(without_id)?;
  match parse_method_fields(fields, user) {
    Ok(method) => Ok(Request { id, method }),
    Err(reason) => Err(RequestError {
      id: Some(id),
      reason,
    }),
  }
}

fn parse_method_fields(mut fields: Map<String, Value>, user: PublicKey) -> Result<Method> {
  let method = take_string(&mut fields, "method")?
    .filter(|name| !name.is_empty() && name.len() <= MAX_METHOD_BYTES)
    .ok_or(Error::Policy("invalid NIP-46 method name"))?;
  let Some(Value::Array(params)) = fields.remove("params") else {
    return Err(Error::Policy("NIP-46 params must be an array"));
  };
  if params.len() > 4 || !params.iter().all(Value::is_string) {
    return Err(Error::Policy("invalid NIP-46 parameters"));
  }
  let strings: Vec<_> = params.iter().filter_map(Value::as_str).collect();
  parse_method(&method, &strings, user)
}

fn parse_method(name: &str, params: &[&str], user: PublicKey) -> Result<Method> {
  use Method::{
    GetPublicKey, Logout, Nip04Decrypt, Nip04Encrypt, Nip44Decrypt, Nip44Encrypt, Ping, SignEvent,
    SwitchRelays, Unsupported,
  };
  let invalid = || Error::Policy("invalid NIP-46 parameters");
  Ok(match name {
    "connect" => parse_connect(params)?,
    "get_public_key" if params.is_empty() => GetPublicKey,
    "ping" if params.is_empty() => Ping,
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
  let [signer, options @ ..] = params else {
    return Err(Error::Policy("connect requires the signer public key"));
  };
  if options
    .iter()
    .any(|value| value.len() > MAX_CONNECT_FIELD_BYTES)
  {
    return Err(Error::Policy("connect parameter exceeds the length limit"));
  }
  let signer = PublicKey::from_hex(signer)?;
  let metadata = options
    .get(2)
    .map(|text| -> Result<ClientMetadata> {
      let mut fields = object(text, MAX_CONNECT_FIELD_BYTES)?;
      Ok(ClientMetadata {
        name: take_string(&mut fields, "name")?,
        url: take_string(&mut fields, "url")?,
        image: take_string(&mut fields, "image")?,
      })
    })
    .transpose()?;
  Ok(Method::Connect {
    signer,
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
/// is discarded. Compute the ID with [`UnsignedEvent::id`].
///
/// # Errors
///
/// Fails for an invalid draft, an author other than A, or kind 24133.
pub fn user_event(text: &str, user: PublicKey) -> Result<UnsignedEvent> {
  let mut fields = object(text, MAX_EVENT_DRAFT_BYTES)?;
  let invalid = || Error::Policy("invalid NIP-46 event draft");
  if let Some(author) = take_string(&mut fields, "pubkey")?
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
