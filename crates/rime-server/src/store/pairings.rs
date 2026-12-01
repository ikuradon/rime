use std::net::IpAddr;

use anyhow::Result;
use rime_api::{
  ErrorCode, PairingEntry, PairingKind, PairingMessage, PairingMessages, PairingRole,
  auth::MAX_SKEW_SECS,
};
use rusqlite::{OptionalExtension as _, params};

use crate::relay::source::group_ip;

use super::{Database, Device, Id, Rejection, hash};

const LIFETIME: u64 = 600;
// A retry sent before expiry can carry a timestamp up to one skew window
// ahead, and remains valid up to another skew window after that timestamp.
const SID_REPLAY_WINDOW: u64 = 2 * MAX_SKEW_SECS;
const TOTAL_SLOTS: u32 = 256;
const LIVE_PER_IP: u32 = 8;
const LIVE_PER_D2: u32 = 2;

pub(crate) fn source_group(ip: IpAddr) -> IpAddr {
  group_ip(ip, 64)
}

pub(crate) enum PairingAction {
  Create(PairingMessage, IpAddr),
  Read,
  Append(PairingMessage),
}

struct Mailbox {
  d1: Option<Id>,
  d2: Id,
  expires_at: u64,
  messages: Vec<PairingEntry>,
}

impl Mailbox {
  fn role(&self, key: Id, active: bool) -> Option<PairingRole> {
    if self.d2 == key {
      Some(PairingRole::D2)
    } else if active && self.d1.is_none_or(|d1| d1 == key) {
      Some(PairingRole::D1)
    } else {
      None
    }
  }

  fn has(&self, kind: PairingKind) -> bool {
    self.messages.iter().any(|entry| entry.message.kind == kind)
  }
}

fn reject<T>(code: ErrorCode) -> Result<T> {
  Err(Rejection(code, None).into())
}

impl Database {
  pub(super) fn normalize_pairing_sources(&mut self) -> Result<()> {
    // Older rows used the full IPv6 address. Preserve their remaining lifetime
    // and count them against the same prefix as new rows.
    let tx = self.local.transaction()?;
    let peers = {
      let mut rows = tx.prepare("SELECT DISTINCT peer FROM pairings WHERE instr(peer, ':') > 0")?;
      rows
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for peer in peers {
      let group = source_group(peer.parse()?).to_string();
      if peer != group {
        tx.execute(
          "UPDATE pairings SET peer = ?1 WHERE peer = ?2",
          params![group, peer],
        )?;
      }
    }
    tx.commit()?;
    Ok(())
  }

  pub(super) fn prune_pairings(&mut self, now: u64) -> Result<()> {
    let tx = self.local.transaction()?;
    tx.execute(
      "DELETE FROM pairing_sid_tombstones WHERE delete_at <= ?1",
      [now],
    )?;
    tx.execute(
      "INSERT INTO pairing_sid_tombstones (sid_hash, delete_at)
       SELECT sid_hash, expires_at + ?3 FROM pairings
       WHERE expires_at > ?2 AND expires_at <= ?1",
      params![
        now,
        now.saturating_sub(SID_REPLAY_WINDOW),
        SID_REPLAY_WINDOW
      ],
    )?;
    tx.execute("DELETE FROM pairings WHERE expires_at <= ?1", [now])?;
    tx.commit()?;
    Ok(())
  }

  pub(crate) fn pairing(
    &mut self,
    sid: [u8; 16],
    key: Id,
    signed_at: u64,
    now: u64,
    action: PairingAction,
  ) -> Result<Option<PairingMessages>> {
    if self.in_safe_mode() {
      return reject(ErrorCode::Unavailable);
    }
    if !rime_api::auth::is_fresh(signed_at, now) {
      return reject(ErrorCode::Unauthorized);
    }
    let device = self.device(&key, now)?;
    if matches!(device, Device::RepairBrowser { .. }) {
      return reject(ErrorCode::NotFound);
    }
    self.prune_pairings(now)?;
    let mailbox = self
      .local
      .query_row(
        "SELECT d1, d2, expires_at, messages FROM pairings WHERE sid = ?1",
        [sid],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, String>(3)?)),
      )
      .optional()?;
    let Some((d1, d2, expires_at, messages)) = mailbox else {
      if let PairingAction::Create(message, source) = action {
        self.create_pairing(sid, key, message, source, now)?;
        return Ok(None);
      }
      return reject(ErrorCode::NotFound);
    };
    let mut mailbox = Mailbox {
      d1,
      d2,
      expires_at,
      messages: serde_json::from_str(&messages)?,
    };
    if let PairingAction::Create(message, _) = &action {
      if key != mailbox.d2 {
        return reject(ErrorCode::NotFound);
      }
      return if mailbox
        .messages
        .first()
        .is_some_and(|entry| entry.message == *message)
      {
        Ok(None)
      } else {
        reject(ErrorCode::Conflict)
      };
    }
    let Some(role) = mailbox.role(key, device == Device::Active) else {
      return reject(ErrorCode::NotFound);
    };
    match action {
      PairingAction::Read => {
        if role == PairingRole::D1 && mailbox.d1.is_none() {
          mailbox.messages.truncate(1);
        }
        Ok(Some(PairingMessages {
          expires_at: mailbox.expires_at,
          messages: mailbox.messages,
        }))
      }
      PairingAction::Append(message) => {
        self.append_pairing(sid, key, mailbox, role, message)?;
        Ok(None)
      }
      PairingAction::Create(..) => unreachable!(),
    }
  }

  fn create_pairing(
    &self,
    sid: [u8; 16],
    key: Id,
    message: PairingMessage,
    source: IpAddr,
    now: u64,
  ) -> Result<()> {
    let peer = source.to_string();
    let sid_hash = hash(&sid);
    let retired: bool = self.local.query_row(
      "SELECT EXISTS (SELECT 1 FROM pairing_sid_tombstones WHERE sid_hash = ?1)",
      [sid_hash],
      |r| r.get(0),
    )?;
    if retired {
      return reject(ErrorCode::NotFound);
    }
    let (total, from_peer, from_key): (u32, u32, u32) = self.local.query_row(
      "SELECT count(*) + (SELECT count(*) FROM pairing_sid_tombstones),
       count(*) FILTER (WHERE peer = ?1), count(*) FILTER (WHERE d2 = ?2) FROM pairings",
      params![peer, key],
      |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if total >= TOTAL_SLOTS || from_peer >= LIVE_PER_IP || from_key >= LIVE_PER_D2 {
      return reject(ErrorCode::RateLimited);
    }
    let messages = serde_json::to_string(&[PairingEntry {
      role: PairingRole::D2,
      message,
    }])?;
    self.local.execute(
      "INSERT INTO pairings (sid, sid_hash, d2, peer, expires_at, messages)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      params![
        sid,
        sid_hash,
        key,
        peer,
        now.saturating_add(LIFETIME),
        messages
      ],
    )?;
    Ok(())
  }

  fn append_pairing(
    &self,
    sid: [u8; 16],
    key: Id,
    mut mailbox: Mailbox,
    role: PairingRole,
    message: PairingMessage,
  ) -> Result<()> {
    use PairingKind::{Cancel, Commit1, Commit2, Confirm1, Confirm2, Open1, Open2};
    let required_role = match message.kind {
      Commit1 | Open1 | Confirm1 => PairingRole::D1,
      Commit2 | Open2 | Confirm2 => PairingRole::D2,
      Cancel => role,
    };
    if role != required_role {
      return reject(ErrorCode::Forbidden);
    }
    if mailbox.d1.is_none() && role == PairingRole::D1 && message.kind != Commit1 {
      return reject(ErrorCode::Conflict);
    }
    if let Some(previous) = mailbox
      .messages
      .iter()
      .find(|entry| entry.role == role && entry.message.kind == message.kind)
    {
      return if previous.message == message {
        Ok(())
      } else {
        reject(ErrorCode::Conflict)
      };
    }
    let ready = match message.kind {
      Commit1 | Cancel => true,
      Open2 => mailbox.has(Commit1),
      Open1 => mailbox.has(Open2),
      Confirm1 | Confirm2 => mailbox.has(Open1),
      Commit2 => false, // Commit2 is accepted only by PUT.
    };
    if !ready || (message.kind != Cancel && mailbox.has(Cancel)) {
      return reject(ErrorCode::Conflict);
    }
    if message.kind == Commit1 {
      mailbox.d1 = Some(key);
    }
    mailbox.messages.push(PairingEntry { role, message });
    self.local.execute(
      "UPDATE pairings SET d1 = ?2, messages = ?3 WHERE sid = ?1",
      params![sid, mailbox.d1, serde_json::to_string(&mailbox.messages)?],
    )?;
    Ok(())
  }
}
