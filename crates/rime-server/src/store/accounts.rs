use std::{collections::HashMap, net::IpAddr};

use anyhow::{Result, ensure};
use rime_api::{CreateAccountRequest, CreateAccountResponse, ErrorCode, Hex32, Registration};
use rusqlite::{Connection, OptionalExtension as _, params};
use sha2::{Digest as _, Sha256};

use super::{CounterKind, CounterUpdate, Database, Id, Scope};
use crate::{config::admits, kms::random};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Device {
  Unknown,
  Creator,
  Enrolling,
  RepairBrowser { pairs_ready: bool },
  Active,
  RevocationPending,
  Revoked,
}

pub(crate) struct Operation {
  pub(crate) method: String,
  pub(crate) target: String,
  pub(crate) body_hash: Id,
}

pub(crate) struct AccountInput {
  pub(crate) key: Id,
  pub(crate) request: CreateAccountRequest,
  pub(crate) operation: Operation,
  pub(crate) registration: Registration,
  pub(crate) ip: Option<IpAddr>,
  pub(crate) now: u64,
}

#[derive(Clone, Copy)]
pub(crate) struct CreateLimits {
  pub(crate) total: u32,
  pub(crate) per_ip: u32,
}

#[derive(Default)]
pub(crate) struct CreationRate {
  start: Option<u64>,
  total: u32,
  clients: HashMap<IpAddr, u32>,
}

impl CreationRate {
  pub(crate) fn admit(&mut self, ip: IpAddr, now: u64, limits: CreateLimits) -> Result<(), u64> {
    if self
      .start
      .is_none_or(|start| now.saturating_sub(start) >= 60)
    {
      self.start = Some(now);
      self.total = 0;
      self.clients.clear();
    }
    let count = self.clients.get(&ip).copied().unwrap_or(0);
    if self.total >= limits.total || count >= limits.per_ip {
      return Err(
        self
          .start
          .unwrap_or(now)
          .saturating_add(60)
          .saturating_sub(now)
          .saturating_mul(1000),
      );
    }
    // IPv4 mapped addresses are normalized by the caller.
    self.total += 1;
    self.clients.insert(ip, count + 1);
    Ok(())
  }
}

pub(crate) type RegistrationResult = Result<CreateAccountResponse, (ErrorCode, Option<u64>)>;

pub(crate) fn hash(bytes: &[u8]) -> Id {
  Sha256::digest(bytes).into()
}

impl Database {
  pub(crate) fn consume_auth(
    &mut self,
    key: Id,
    nonce: [u8; 16],
    expires_at: u64,
    now: u64,
  ) -> Result<bool> {
    let tx = self.local.transaction()?;
    tx.execute(
      "DELETE FROM auth_replays WHERE expires_at < ?1",
      [now.to_be_bytes()],
    )?;
    let changed = tx.execute(
      "INSERT INTO auth_replays VALUES (?1, ?2, ?3) ON CONFLICT (device_key, nonce) DO NOTHING",
      params![key, hash(&nonce), expires_at.to_be_bytes()],
    )?;
    tx.commit()?;
    Ok(changed == 1)
  }

  pub(crate) fn device(&self, key: &Id, now: u64) -> Result<Device> {
    Self::device_in(&self.main, &self.local, key, now)
  }

  pub(super) fn device_in(
    main: &Connection,
    local: &Connection,
    key: &Id,
    now: u64,
  ) -> Result<Device> {
    if Self::device_revoked_in(local, key)? {
      return Ok(Device::Revoked);
    }
    // Both pairs can be ready for the repair checkpoint before the browser
    // gets ordinary device authority. The publication must also reach the ratchet.
    let row: Option<(String, bool, Option<u64>, bool, bool, Id)> = main
      .query_row(
        "SELECT d.state, d.initial_creator, d.revocation_at,
           CASE WHEN d.state IN ('active', 'enrolling') THEN EXISTS (
             SELECT 1 FROM enrollments e
             WHERE e.recipient = d.device_key AND e.account_id = d.account_id
               AND e.log_repair_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM log_repair_publications p
                 WHERE p.account_id = e.account_id AND p.repair_id = e.log_repair_id
               )
           ) ELSE 0 END,
           CASE WHEN d.state IN ('active', 'enrolling') THEN EXISTS (
             SELECT 1 FROM enrollments e WHERE e.recipient = d.device_key
               AND e.account_id = d.account_id AND e.log_repair_id IS NOT NULL
           ) ELSE 0 END, d.account_id
         FROM devices d WHERE d.device_key = ?1",
        params![key],
        |r| {
          Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
          ))
        },
      )
      .optional()?;
    Ok(match row {
      None => Device::Unknown,
      Some((state, creator, until, unpublished, repair_bound, account)) => match state.as_str() {
        "enrolling" | "active"
          if unpublished
            || repair_bound
              && super::sync::repair::unpublished_repair_browser(main, local, account, *key)? =>
        {
          Device::RepairBrowser {
            pairs_ready: state == "active",
          }
        }
        "enrolling" if creator => Device::Creator,
        "enrolling" => Device::Enrolling,
        "active" => Device::Active,
        "revocation_pending" if until.is_some_and(|at| now < at) => Device::RevocationPending,
        _ => Device::Revoked,
      },
    })
  }

  pub(super) fn create_invite(&self, expires_at: u64) -> Result<String> {
    ensure!(!self.in_safe_mode(), "invites unavailable during restore");
    let code = Hex32::from_bytes(&random()?);
    self.main.execute(
      "INSERT INTO invites (code_hash, expires_at) VALUES (?1, ?2)",
      params![hash(code.as_str().as_bytes()), expires_at],
    )?;
    Ok(code.into())
  }

  pub(crate) fn create_account(
    &mut self,
    input: &AccountInput,
    limits: CreateLimits,
  ) -> Result<RegistrationResult> {
    let reject = |code| Ok(Err((code, None)));
    if self.in_safe_mode() {
      return reject(ErrorCode::Unavailable);
    }
    if self.needs_tombstone_retry && self.retry_tombstones().is_err() {
      tracing::warn!("pending revocation could not be applied to main storage");
    }
    if input.request.device_key.to_bytes() != input.key {
      return reject(ErrorCode::Forbidden);
    }

    let creator = Scope {
      subject: input.key,
      kind: CounterKind::Creator,
    };
    match self.device(&input.key, input.now)? {
      Device::Unknown => {}
      Device::Creator | Device::Active => return self.account_retry(input, creator),
      _ => return reject(ErrorCode::Forbidden),
    }
    let invite = if input.registration == Registration::Invite {
      input.request.invite_code.as_ref().map(|code| Scope {
        subject: hash(code.as_bytes()),
        kind: CounterKind::Invite,
      })
    } else {
      None
    };
    let mut scopes = vec![creator];
    scopes.extend(invite);
    if self.scopes_closed(&scopes)? {
      return reject(ErrorCode::Unavailable);
    }
    if !admits(input.registration, invite.is_some()) {
      return reject(ErrorCode::RegistrationClosed);
    }
    let account: Id = random()?;
    if let Some(invite) = invite {
      if !invite_available(&self.main, &invite.subject, input.now)? {
        return reject(ErrorCode::InviteInvalid);
      }
      let scopes = [
        invite,
        creator,
        Scope {
          subject: account,
          kind: CounterKind::Account,
        },
      ];
      let updates = scopes.map(|scope| CounterUpdate {
        scope,
        version: 1,
        value: Vec::new(),
      });
      self.tracked(&updates, |tx| {
        let changed = tx.execute(
          "UPDATE invites SET consumed = 1 WHERE code_hash = ?1 AND consumed = 0 AND expires_at >= ?2",
          params![invite.subject, input.now],
        )?;
        ensure!(changed == 1, "validated invite is unavailable");
        insert_account(tx, &account, input)
      })?;
    } else {
      let Some(ip) = input.ip else {
        return reject(ErrorCode::Unavailable);
      };
      if let Err(retry) = self.creation_rate.admit(ip, input.now, limits) {
        return Ok(Err((ErrorCode::RateLimited, Some(retry))));
      }
      let tx = self.main.transaction()?;
      insert_account(&tx, &account, input)?;
      tx.commit()?;
    }
    Ok(Ok(CreateAccountResponse {
      account_id: Hex32::from_bytes(&account),
    }))
  }

  fn account_retry(&self, input: &AccountInput, creator: Scope) -> Result<RegistrationResult> {
    let account: Option<Id> = self
      .main
      .query_row(
        "SELECT account_id FROM devices WHERE device_key = ?1 AND initial_creator = 1",
        [input.key],
        |r| r.get(0),
      )
      .optional()?;
    let Some(account) = account else {
      return Ok(Err((ErrorCode::Forbidden, None)));
    };
    if self.scopes_closed(&[
      creator,
      Scope {
        subject: account,
        kind: CounterKind::Account,
      },
    ])? {
      return Ok(Err((ErrorCode::Unavailable, None)));
    }
    operation_result(
      &self.main,
      &input.key,
      &input.request.op_id.to_bytes(),
      &input.operation,
    )
  }
}

fn invite_available(db: &Connection, code_hash: &Id, now: u64) -> Result<bool> {
  Ok(db.query_row(
    "SELECT EXISTS (SELECT 1 FROM invites WHERE code_hash = ?1 AND consumed = 0 AND expires_at >= ?2)",
    params![code_hash, now], |r| r.get(0),
  )?)
}

fn insert_account(db: &Connection, account: &Id, input: &AccountInput) -> Result<()> {
  db.execute("INSERT INTO accounts VALUES (?1)", [account])?;
  db.execute(
    "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?1, ?2, ?3, ?4, 1, 'enrolling')",
    params![input.key, account, input.request.device_name, input.now],
  )?;
  insert_operation(
    db,
    &input.key,
    &input.request.op_id.to_bytes(),
    &input.operation,
    account,
  )
}

pub(super) fn insert_operation(
  db: &Connection,
  key: &Id,
  op_id: &Id,
  operation: &Operation,
  result: &[u8],
) -> Result<()> {
  db.execute(
    "INSERT INTO operations VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    params![
      key,
      op_id,
      operation.method,
      operation.target,
      operation.body_hash,
      result
    ],
  )?;
  Ok(())
}

pub(super) fn matching_operation(
  db: &Connection,
  key: &Id,
  op_id: &Id,
  operation: &Operation,
) -> Result<Result<Option<Vec<u8>>, ErrorCode>> {
  let row: Option<(String, String, Id, Vec<u8>)> = db.query_row(
    "SELECT method, target, body_hash, result FROM operations WHERE device_key = ?1 AND op_id = ?2",
    params![key, op_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
  ).optional()?;
  Ok(match row {
    None => Ok(None),
    Some((method, target, body_hash, result))
      if method == operation.method
        && target == operation.target
        && body_hash == operation.body_hash =>
    {
      Ok(Some(result))
    }
    Some(_) => Err(ErrorCode::Conflict),
  })
}

pub(super) fn operation_result(
  db: &Connection,
  key: &Id,
  op_id: &Id,
  operation: &Operation,
) -> Result<RegistrationResult> {
  Ok(match matching_operation(db, key, op_id, operation)? {
    Ok(Some(account)) => Ok(CreateAccountResponse {
      account_id: Hex32::from_bytes(&account.as_slice().try_into()?),
    }),
    Ok(None) => Err((ErrorCode::Forbidden, None)),
    Err(code) => Err((code, None)),
  })
}
