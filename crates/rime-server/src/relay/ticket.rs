//! The ticket in the relay address of a bunker URI (`docs/relay.md`).

use anyhow::Context as _;
use hkdf::hmac::{Hmac, Mac as _};
use rime_api::Hex32;
use sha2::Sha256;

/// How long a ticket lives. The secret of a URI ends after 10 minutes. An app that comes a little
/// later still reaches a device, which tells it so.
const TICKET_SECONDS: u64 = 20 * 60;
const LABEL: &[u8] = b"rime/connect-ticket/v1";
const END: usize = 8;
const TAG: usize = 24;

/// A new ticket for `signer`: its end, and a MAC over the signer and the end. The key comes from
/// `secret`, which also serves another purpose under another label. The server keeps no list.
///
/// The relay does not read tickets yet: they change nothing in who is let in or how often.
pub(crate) fn issue(secret: &[u8], signer: &[u8; 32], now: u64) -> anyhow::Result<Hex32> {
  let hmac = |key: &[u8]| Hmac::<Sha256>::new_from_slice(key).context("invalid ticket key");
  let mut key = hmac(secret)?;
  key.update(LABEL);
  let end = now.saturating_add(TICKET_SECONDS).to_be_bytes();
  let mut mac = hmac(&key.finalize().into_bytes())?;
  mac.update(signer);
  mac.update(&end);
  let mut ticket = [0; END + TAG];
  let (time, tag) = ticket.split_at_mut(END);
  time.copy_from_slice(&end);
  tag.copy_from_slice(&mac.finalize().into_bytes()[..TAG]);
  // Some libraries turn the whole address into lower case. Hexadecimal digits survive that.
  Ok(Hex32::from_bytes(&ticket))
}
