//! Security facts and unresolved cursor ranges kept outside main.db backups.

use anyhow::{Context as _, Result, bail, ensure};
use hkdf::hmac::{Hmac, Mac as _};
use rime_api::{
  ErrorCode, Hex32, MAX_SECURITY_CHANGES, MAX_SECURITY_SEQ, SecurityChange, SecurityChanges,
  SecurityCursor, SecurityEventKind, SecurityGapReason,
};
use rime_core::Zeroizing;
use rusqlite::{Connection, OptionalExtension as _, Row, params};
use sha2::Sha256;

use super::{Database, Device, Id, Rejection, hash};
use crate::kms::{Binding, KeyProvider, RETENTION_SECONDS, random};

pub(super) const CURSOR_KEYS: &str = "audit_cursor_keys";
const CURSOR_PURPOSE: &str = "audit-cursor-v1";
// Bound writer time even when thousands of adjacent positions collapse into one gap.
const MAX_ROWS_PER_PAGE: u64 = 1024;

pub(super) struct Fact {
  pub account: Id,
  pub kind: &'static str,
  pub occurred_at: u64,
  pub actor: Option<Id>,
  pub target: Id,
  pub identity: Id,
}

impl Fact {
  fn source_id(&self) -> Id {
    // Domain, kind, and hexadecimal identifiers are ASCII. The JSON
    // serialization of this array is already in JCS form.
    let account = Hex32::from_bytes(&self.account);
    let identity = Hex32::from_bytes(&self.identity);
    let account = account.as_str();
    let identity = identity.as_str();
    let kind = self.kind;
    let identity = match kind {
      "transfer_in" => format!(r#"["{identity}","in"]"#),
      "transfer_out" => format!(r#"["{identity}","out"]"#),
      _ => format!(r#""{identity}""#),
    };
    hash(format!(r#"["rime/security-event/v1","{account}","{kind}",{identity}]"#).as_bytes())
  }

  pub(super) fn record(&self, tx: &Connection, operation: Option<Id>) -> Result<()> {
    let source = self.source_id();
    let exists = tx.query_row(
      "SELECT EXISTS(SELECT 1 FROM audit_outbox
       WHERE account_id = ?1 AND source_id = ?2 AND state IN ('pending', 'fact', 'retention'))",
      params![self.account, source],
      |row| row.get::<_, bool>(0),
    )?;
    if exists {
      return Ok(());
    }
    let seq = allocate(tx, self.account)?;
    tx.execute(
      "INSERT INTO audit_outbox VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      params![
        self.account,
        seq,
        operation,
        source,
        self.kind,
        self.occurred_at,
        self.actor,
        self.target,
        if operation.is_some() {
          "pending"
        } else {
          "fact"
        }
      ],
    )?;
    Ok(())
  }
}

fn allocate(tx: &Connection, account: Id) -> rusqlite::Result<u64> {
  tx.query_row(
    "INSERT INTO audit_cursors VALUES (?1, 1) ON CONFLICT(account_id)
     DO UPDATE SET issued_through = issued_through + 1 WHERE issued_through < ?2
     RETURNING issued_through",
    params![account, MAX_SECURITY_SEQ],
    |row| row.get(0),
  )
}

pub(super) fn confirm(tx: &Connection, operation: Id) -> Result<()> {
  tx.execute(
    "UPDATE audit_outbox SET state = 'fact' WHERE operation = ?1 AND state = 'pending'",
    [operation],
  )?;
  let gaps = tx
    .prepare(
      "SELECT account_id, seq, source_id, kind, occurred_at, actor, target FROM audit_outbox
     WHERE operation = ?1 AND state = 'gap'",
    )?
    .query_map([operation], |row| {
      Ok((
        row.get::<_, Id>(0)?,
        row.get::<_, u64>(1)?,
        row.get::<_, Id>(2)?,
        row.get::<_, String>(3)?,
        row.get::<_, u64>(4)?,
        row.get::<_, Option<Id>>(5)?,
        row.get::<_, Id>(6)?,
      ))
    })?
    .collect::<rusqlite::Result<Vec<_>>>()?;
  for (account, old_seq, source, kind, occurred_at, actor, target) in gaps {
    let exists = tx.query_row(
      "SELECT EXISTS(SELECT 1 FROM audit_outbox WHERE account_id = ?1 AND source_id = ?2
        AND state IN ('fact', 'retention'))",
      params![account, source],
      |row| row.get::<_, bool>(0),
    )?;
    if !exists {
      let seq = allocate(tx, account)?;
      tx.execute(
        "INSERT INTO audit_outbox VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'fact')",
        params![
          account,
          seq,
          operation,
          source,
          kind,
          occurred_at,
          actor,
          target
        ],
      )?;
    }
    // The original cursor remains an unresolved-restore gap.
    tx.execute(
      "UPDATE audit_outbox SET operation = NULL, source_id = NULL, kind = NULL,
           occurred_at = NULL, actor = NULL, target = NULL
       WHERE account_id = ?1 AND seq = ?2",
      params![account, old_seq],
    )?;
  }
  Ok(())
}

pub(super) fn abort(tx: &Connection, operation: Id) -> Result<()> {
  tx.execute(
    "UPDATE audit_outbox SET state = 'aborted', kind = NULL, actor = NULL, target = NULL
     WHERE operation = ?1 AND state = 'pending'",
    [operation],
  )?;
  Ok(())
}

pub(super) fn prune_gaps(local: &Connection, now: u64) -> Result<()> {
  local.execute(
    "UPDATE audit_outbox SET operation = NULL, source_id = NULL, kind = NULL,
         occurred_at = NULL, actor = NULL, target = NULL
     WHERE state = 'gap' AND occurred_at <= ?1 AND operation IS NOT NULL",
    [now.checked_sub(RETENTION_SECONDS)],
  )?;
  Ok(())
}

impl Database {
  pub(super) fn mark_unresolved_audit(&mut self, now: u64) -> Result<()> {
    let local = self.local.transaction()?;
    local.execute(
      "UPDATE audit_outbox SET state = 'gap' WHERE state = 'pending'",
      [],
    )?;
    prune_gaps(&local, now)?;
    local.commit()?;
    Ok(())
  }

  pub(super) fn prune_audit(&self, now: u64) -> Result<()> {
    prune_gaps(&self.local, now)?;
    self.local.execute(
      "UPDATE audit_outbox SET state = 'retention', kind = NULL, actor = NULL, target = NULL
       WHERE state = 'fact' AND occurred_at <= ?1",
      [now.checked_sub(RETENTION_SECONDS)],
    )?;
    Ok(())
  }
}

impl Database {
  pub(crate) fn security_changes(
    &self,
    key: Id,
    cursor: String,
    now: u64,
  ) -> Result<SecurityChanges> {
    if self.in_safe_mode() {
      return Err(Rejection(ErrorCode::Unavailable, None).into());
    }
    match self.device(&key, now)? {
      Device::Active => {}
      Device::Unknown => return Err(Rejection(ErrorCode::Unauthorized, None).into()),
      _ => return Err(Rejection(ErrorCode::Forbidden, None).into()),
    }
    let account = self.main.query_row(
      "SELECT account_id FROM devices WHERE device_key = ?1",
      [key],
      |row| row.get::<_, Id>(0),
    )?;
    let cursor = if cursor == "0" {
      None
    } else {
      Some(SecurityCursor::try_from(cursor).map_err(|_| bad_cursor())?)
    };
    let signer = self.cursor_signer(account)?;
    let start = match cursor {
      Some(cursor) => signer.read(&cursor).ok_or_else(bad_cursor)?,
      None => 0,
    };

    // Both state lookups repeat the predicate of the partial audit_feed_state index.
    let (issued, pending): (u64, Option<u64>) = self.local.query_row(
      "SELECT COALESCE((SELECT issued_through FROM audit_cursors WHERE account_id = ?1), 0),
              (SELECT min(seq) FROM audit_outbox
               WHERE account_id = ?1 AND state IN ('pending', 'fact') AND state = 'pending')",
      [account],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(
      issued <= MAX_SECURITY_SEQ,
      "audit sequence exceeds JSON range"
    );
    let readable = match pending {
      Some(pending) => {
        ensure!(
          (1..=issued).contains(&pending),
          "invalid pending audit sequence"
        );
        pending - 1
      }
      None => issued,
    };
    if start > readable {
      return Err(bad_cursor().into());
    }
    let cutoff = now.checked_sub(RETENTION_SECONDS);
    let oldest = self.local.query_row(
      "SELECT min(seq) FROM audit_outbox
       WHERE account_id = ?1 AND state IN ('pending', 'fact') AND state = 'fact'
         AND seq <= ?2 AND (?3 IS NULL OR occurred_at > ?3)",
      params![account, readable, cutoff],
      |row| row.get(0),
    )?;

    let through = readable.min(start + MAX_ROWS_PER_PAGE);
    let mut stmt = self.local.prepare_cached(
      "SELECT seq, state, occurred_at, kind, source_id, actor, target FROM audit_outbox
       WHERE account_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![account, start, through])?;
    let mut entries = Vec::new();
    let mut end = start;
    while end < through {
      let row = rows.next()?.context("missing issued audit sequence")?;
      let seq: u64 = row.get(0)?;
      ensure!(seq == end + 1, "missing issued audit sequence");
      if let Some(entry) = read_entry(row, seq, cutoff)?
        && !extend_gap(entries.last_mut(), &entry)
      {
        if entries.len() == MAX_SECURITY_CHANGES {
          break;
        }
        entries.push(entry);
      }
      end = seq;
    }
    Ok(SecurityChanges {
      entries,
      end_cursor: signer.issue(end),
      end_seq: end,
      oldest_available_seq: oldest,
    })
  }

  fn cursor_signer(&self, account: Id) -> Result<CursorSigner> {
    CursorSigner::new(&self.mac_secret()?, account)
  }

  /// The secret of every MAC that this server alone makes and checks. Each use has its own label.
  pub(super) fn mac_secret(&self) -> Result<Zeroizing<Vec<u8>>> {
    if let Some(secret) = self.saved_mac_secret()? {
      return Ok(secret);
    }
    let secret = Zeroizing::new(random::<32>()?);
    let envelope = self.keys.seal(mac_binding(&self.id), &*secret)?;
    self.local.execute(
      "INSERT INTO audit_cursor_keys VALUES (?1, ?2, ?3)",
      params![self.id, CURSOR_PURPOSE, envelope],
    )?;
    Ok(Zeroizing::new(secret.to_vec()))
  }

  /// `None` as long as no MAC was made.
  pub(super) fn saved_mac_secret(&self) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let envelope: Option<Vec<u8>> = self
      .local
      .query_row(
        "SELECT envelope FROM audit_cursor_keys WHERE id = ?1 AND purpose = ?2",
        params![self.id, CURSOR_PURPOSE],
        |row| row.get(0),
      )
      .optional()?;
    envelope
      .map(|envelope| self.keys.open(mac_binding(&self.id), &envelope))
      .transpose()
  }
}

fn mac_binding(id: &Id) -> Binding<'_> {
  Binding {
    table: CURSOR_KEYS,
    id,
    purpose: CURSOR_PURPOSE,
  }
}

fn bad_cursor() -> Rejection {
  Rejection(ErrorCode::BadRequest, None)
}

struct CursorSigner(Hmac<Sha256>);

impl CursorSigner {
  fn new(secret: &[u8], account: Id) -> Result<Self> {
    ensure!(secret.len() == 32, "invalid audit cursor key length");
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).context("invalid audit cursor key")?;
    mac.update(b"rime/security-cursor/v1");
    mac.update(&account);
    Ok(Self(mac))
  }

  fn mac(&self, seq: [u8; 8]) -> Hmac<Sha256> {
    let mut mac = self.0.clone();
    mac.update(&seq);
    mac
  }

  fn issue(&self, seq: u64) -> SecurityCursor {
    let mut token = [0; 40];
    let (position, tag) = token.split_at_mut(8);
    let seq = seq.to_be_bytes();
    position.copy_from_slice(&seq);
    tag.copy_from_slice(&self.mac(seq).finalize().into_bytes());
    SecurityCursor::from_bytes(&token)
  }

  fn read(&self, cursor: &SecurityCursor) -> Option<u64> {
    let token = cursor.to_bytes();
    let (seq, tag) = token.split_first_chunk::<8>()?;
    self.mac(*seq).verify_slice(tag).ok()?;
    Some(u64::from_be_bytes(*seq))
  }
}

fn read_entry(row: &Row<'_>, seq: u64, cutoff: Option<u64>) -> Result<Option<SecurityChange>> {
  let state = row.get_ref(1)?.as_str()?;
  let occurred_at: Option<u64> = row.get(2)?;
  let reason = match state {
    "aborted" => return Ok(None),
    "gap" => SecurityGapReason::UnresolvedRestore,
    "retention" => SecurityGapReason::Retention,
    "fact"
      if cutoff
        .zip(occurred_at)
        .is_some_and(|(cutoff, at)| at <= cutoff) =>
    {
      SecurityGapReason::Retention
    }
    "fact" => {
      let event_kind = match row.get_ref(3)?.as_str()? {
        "device_added" => SecurityEventKind::DeviceAdded,
        "device_revoked" => SecurityEventKind::DeviceRevoked,
        "key_imported" => SecurityEventKind::KeyImported,
        "transfer_in" => SecurityEventKind::TransferIn,
        "transfer_out" => SecurityEventKind::TransferOut,
        _ => bail!("unknown audit fact kind"),
      };
      return Ok(Some(SecurityChange::Fact {
        seq,
        event_kind,
        occurred_at: occurred_at.context("missing audit timestamp")?,
        source_id: Hex32::from_bytes(&row.get(4)?),
        actor: row.get::<_, Option<Id>>(5)?.as_ref().map(Hex32::from_bytes),
        target: Hex32::from_bytes(&row.get(6)?),
      }));
    }
    _ => bail!("unreadable audit state"),
  };
  Ok(Some(SecurityChange::Gap {
    from_seq: seq,
    through_seq: seq,
    reason,
  }))
}

fn extend_gap(previous: Option<&mut SecurityChange>, next: &SecurityChange) -> bool {
  if let (
    Some(SecurityChange::Gap {
      through_seq,
      reason,
      ..
    }),
    SecurityChange::Gap {
      from_seq,
      reason: next_reason,
      ..
    },
  ) = (previous, next)
    && *reason == *next_reason
    && *through_seq + 1 == *from_seq
  {
    *through_seq = *from_seq;
    return true;
  }
  false
}
