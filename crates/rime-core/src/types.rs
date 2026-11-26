//! Types shared by the server and the browser.
//!
//! The cryptographic types live in their modules and are re-exported from the
//! crate root ([`crate::PairShare`], [`crate::PublicKey`], ...). The JSON
//! types between the WebApp and the server are in the `rime-api` crate;
//! they carry this crate's messages as opaque bytes, whose encoding is not
//! fixed yet (`docs/architecture.md`, 2.4).
