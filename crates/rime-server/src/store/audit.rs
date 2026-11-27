//! Security facts and unresolved cursor ranges kept outside main.db backups.

use anyhow::Result;
use rime_api::Hex32;
use rusqlite::{Connection, params};

use super::{Database, Id, hash};

const RETENTION: u64 = 30 * 24 * 60 * 60;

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
     DO UPDATE SET issued_through = issued_through + 1 RETURNING issued_through",
    [account],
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
      "UPDATE audit_outbox SET operation = NULL WHERE account_id = ?1 AND seq = ?2",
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

impl Database {
  pub(super) fn mark_unresolved_audit(&self) -> Result<()> {
    self.local.execute(
      "UPDATE audit_outbox SET state = 'gap' WHERE state = 'pending'",
      [],
    )?;
    Ok(())
  }

  pub(super) fn prune_audit(&self, now: u64) -> Result<()> {
    let cutoff = now.checked_sub(RETENTION);
    self.local.execute(
      "UPDATE audit_outbox SET state = 'retention', kind = NULL, actor = NULL, target = NULL
       WHERE state = 'fact' AND occurred_at <= ?1",
      [cutoff],
    )?;
    self.local.execute(
      "UPDATE audit_outbox SET operation = NULL, actor = NULL
       WHERE state = 'gap' AND occurred_at <= ?1 AND operation IS NOT NULL",
      [cutoff],
    )?;
    Ok(())
  }
}
