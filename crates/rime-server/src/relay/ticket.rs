//! The ticket in the relay address of a bunker URI (`docs/relay.md`).

use std::sync::OnceLock;

use anyhow::Context as _;
use hkdf::hmac::{Hmac, Mac as _};
use nostr::prelude::PublicKey;
use rime_api::Hex32;
use sha2::Sha256;

/// How long a ticket lives. The secret of a URI ends after 10 minutes. An app that comes a little
/// later still reaches a device, which tells it so.
pub(crate) const TICKET_SECONDS: u64 = 20 * 60;
const LABEL: &[u8] = b"rime/connect-ticket/v1";
const END: usize = 8;
const TAG: usize = 24;

/// Makes and checks tickets. The server keeps no list of them, and none without a key is valid.
///
/// A ticket lets a sender ring that is not connected, and nothing more. It proves no connection, no
/// permission and no bunker secret: those are the device's to judge.
#[derive(Default)]
pub struct ConnectTickets(OnceLock<Hmac<Sha256>>);

impl std::fmt::Debug for ConnectTickets {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("ConnectTickets").finish_non_exhaustive()
  }
}

impl ConnectTickets {
  /// Derives the key from `secret`, which also serves another purpose under another label.
  pub(crate) fn set_key(&self, secret: &[u8]) -> anyhow::Result<()> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).context("invalid ticket key")?;
    mac.update(LABEL);
    let key = mac.finalize().into_bytes();
    let key = Hmac::<Sha256>::new_from_slice(&key).context("invalid ticket key")?;
    self.0.get_or_init(|| key);
    Ok(())
  }

  fn mac(&self, signer: &[u8; 32], end: [u8; END]) -> Option<Hmac<Sha256>> {
    let mut mac = self.0.get()?.clone();
    mac.update(signer);
    mac.update(&end);
    Some(mac)
  }

  /// A new ticket for `signer`, or `None` before the key is set.
  pub(crate) fn issue(&self, signer: &[u8; 32], now: u64) -> Option<Hex32> {
    let end = now.saturating_add(TICKET_SECONDS).to_be_bytes();
    let mac = self.mac(signer, end)?.finalize().into_bytes();
    let mut ticket = [0; END + TAG];
    let (time, tag) = ticket.split_at_mut(END);
    time.copy_from_slice(&end);
    tag.copy_from_slice(&mac[..TAG]);
    // Some libraries turn the whole address into lower case. Hexadecimal digits survive that.
    Some(Hex32::from_bytes(&ticket))
  }

  /// Whether `ticket` is ours, for `signer`, and not over at `now`. The time is that of the wall clock,
  /// as in `issue`. The monotonic clock stands still while the machine sleeps, so by that one a ticket
  /// would live longer by the length of the sleep. A wall clock that is set back lets an old ticket
  /// ring for as much longer.
  pub(super) fn is_valid(&self, ticket: &Ticket, signer: &PublicKey, now: u64) -> bool {
    now < u64::from_be_bytes(ticket.end)
      && self
        .mac(signer.as_bytes(), ticket.end)
        .is_some_and(|mac| mac.verify_truncated_left(&ticket.tag).is_ok())
  }
}

/// What the address of a connection carried. Not checked yet.
pub(super) struct Ticket {
  end: [u8; END],
  tag: [u8; TAG],
}

impl Ticket {
  /// Reads `t` of a relay address. Anything else than a ticket counts as none.
  pub(super) fn from_query(query: Option<&str>) -> Option<Self> {
    let (_, text) = url::form_urlencoded::parse(query?.as_bytes()).find(|(name, _)| name == "t")?;
    // Some libraries end every relay address with a slash, also after a query.
    let text = text.trim_end_matches('/').to_ascii_lowercase();
    let bytes = Hex32::try_from(text).ok()?.to_bytes();
    let (end, tag) = bytes.split_first_chunk()?;
    Some(Self {
      end: *end,
      tag: tag.try_into().ok()?,
    })
  }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use nostr::prelude::Keys;

  use super::*;

  #[test]
  fn a_ticket_is_for_one_signer_until_its_end_in_every_spelling_that_libraries_use() {
    let tickets = ConnectTickets::default();
    let signer = Keys::generate().public_key();
    let read = |query: &str| Ticket::from_query(Some(query));
    assert!(tickets.issue(signer.as_bytes(), 1_000).is_none());
    tickets.set_key(&[7; 32]).unwrap();
    let ticket = tickets.issue(signer.as_bytes(), 1_000).unwrap();
    for query in [
      format!("t={}", ticket.as_str()),
      format!("t={}/", ticket.as_str()),
      format!("a=1&t={}", ticket.as_str().to_uppercase()),
    ] {
      let ticket = read(&query).unwrap();
      assert!(tickets.is_valid(&ticket, &signer, 1_000 + TICKET_SECONDS - 1));
      assert!(!tickets.is_valid(&ticket, &signer, 1_000 + TICKET_SECONDS));
      assert!(!tickets.is_valid(&ticket, &Keys::generate().public_key(), 1_000));
    }
    // A later end without the server's key.
    let forged = format!("t=ff{}", &ticket.as_str()[2..]);
    assert!(!tickets.is_valid(&read(&forged).unwrap(), &signer, 1_000));
    for broken in [
      "t=",
      "t=zz",
      &format!("t={}00", ticket.as_str()),
      "secret=1",
    ] {
      assert!(read(broken).is_none());
    }
    // The key comes back after a restart, and another server has another one.
    for (secret, valid) in [([7; 32], true), ([8; 32], false)] {
      let other = ConnectTickets::default();
      other.set_key(&secret).unwrap();
      let ticket = read(&format!("t={}", ticket.as_str())).unwrap();
      assert_eq!(other.is_valid(&ticket, &signer, 1_000), valid);
    }
  }
}
