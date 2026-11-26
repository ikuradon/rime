//! Browser bindings for [`rime_core`], exposed to JavaScript via `wasm-bindgen`.

use wasm_bindgen::prelude::wasm_bindgen;

/// Returns the version of the bundled `rime-core`.
#[wasm_bindgen]
pub fn version() -> String {
  rime_core::VERSION.to_owned()
}

#[cfg(test)]
mod tests {
  use super::version;

  #[test]
  fn version_matches_core() {
    assert_eq!(version(), rime_core::VERSION);
  }
}

#[cfg(target_arch = "wasm32")]
mod bindings;
