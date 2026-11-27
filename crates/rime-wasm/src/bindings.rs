//! JS owns transport messages and explicitly exported storage bytes. Rust
//! owns the cryptographic handles and wipes the buffers it holds in
//! `Zeroizing` when they are dropped.

#![allow(
  unreachable_pub,
  reason = "wasm-bindgen exports these items to JS, not Rust"
)]
// wasm-bindgen transfers ownership of arrays of JS values through its ABI.
#![allow(
  clippy::needless_pass_by_value,
  reason = "owned JS arrays cross the wasm-bindgen ABI"
)]

mod enrollment;
mod jobs;
mod nip46;
mod pairing;
mod sas;
mod sync;

use js_sys::{JSON, Uint8Array};
use rime_api::Hex;
use rime_core::{KeyPurpose, PublicKey, device::Wire};
use serde::{Serialize, de::DeserializeOwned};
use wasm_bindgen::{JsCast, JsError, JsValue, prelude::wasm_bindgen};
use zeroize::Zeroizing;

type JsResult<T> = Result<T, JsError>;

fn error(err: impl std::fmt::Display) -> JsError {
  JsError::new(&err.to_string())
}

fn parse_hex<const N: usize>(s: &str) -> JsResult<[u8; N]> {
  Hex::<N>::try_from(s.to_owned())
    .map(|hex| hex.to_bytes())
    .map_err(error)
}

fn key(hex: &str) -> JsResult<PublicKey> {
  PublicKey::from_bytes(parse_hex(hex)?).map_err(error)
}

#[wasm_bindgen]
#[derive(Clone, Copy, Debug)]
pub enum Purpose {
  User = "user",
  Signer = "signer",
}

impl Purpose {
  fn core(self) -> JsResult<KeyPurpose> {
    match self {
      Self::User => Ok(KeyPurpose::User),
      Self::Signer => Ok(KeyPurpose::Signer),
      Self::__Invalid => Err(JsError::new("invalid purpose")),
    }
  }
}

fn bytes(input: &Uint8Array, max_len: usize) -> JsResult<Zeroizing<Vec<u8>>> {
  if usize::try_from(input.length()).map_err(error)? > max_len {
    return Err(JsError::new("byte array exceeds the length limit"));
  }
  Ok(Zeroizing::new(input.to_vec()))
}

fn decode<T: Wire>(input: &Uint8Array) -> JsResult<T> {
  T::from_bytes(&bytes(input, T::MAX_LEN)?).map_err(error)
}

fn encode<T: Wire>(message: &T) -> JsResult<Uint8Array> {
  Ok(Uint8Array::from(
    message.to_bytes().map_err(error)?.as_slice(),
  ))
}

fn json_in<T: DeserializeOwned>(input: &JsValue) -> JsResult<T> {
  let text = JSON::stringify(input)
    .map_err(|_| JsError::new("invalid JSON object"))?
    .as_string()
    .ok_or_else(|| JsError::new("expected JSON object"))?;
  serde_json::from_str(&text).map_err(error)
}

fn json_out<T: Serialize, J: JsCast>(output: &T) -> JsResult<J> {
  let text = serde_json::to_string(output).map_err(error)?;
  JSON::parse(&text)
    .map(JsCast::unchecked_into)
    .map_err(|_| JsError::new("cannot create JSON object"))
}

#[cfg(test)]
mod tests;
