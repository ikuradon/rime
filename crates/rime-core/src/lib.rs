//! Cryptographic core of Rime.
//!
//! This crate will hold the FROST 2-of-2 key-share logic and the types shared
//! between the server (`rime-server`) and the browser (`rime-wasm`). For now it
//! only provides a place for those types to live.

pub mod types;

/// Version of this crate, as recorded in `Cargo.toml`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
  use super::VERSION;

  #[test]
  fn version_is_set() {
    assert_ne!(VERSION, "");
  }
}
