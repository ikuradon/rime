use std::sync::Arc;

use rime_api::{ClientSession, ClientSessionList, ClientState, Hex32};
use rusqlite::{Connection, OptionalExtension as _, Row, params};

use super::{
  Clock, Database, Id, Operation, Store,
  accounts::{insert_operation, matching_operation},
  jobs::{JobError, JobResult},
};

const MAX_SESSIONS: u32 = 1024;
const MAX_KNOWN: u32 = 256;
const LOGOUT_RETENTION: u64 = 30 * 24 * 60 * 60;

pub(crate) struct SessionChange {
  pub account: Id,
  pub client: Id,
  pub op_id: Id,
  pub expected: u64,
  pub state: ClientState,
  pub operation: Operation,
}

pub(super) struct SessionRow {
  pub(super) record: ClientSession,
  pub(super) relays: Option<Vec<u8>>,
}

fn state_name(state: ClientState) -> &'static str {
  match state {
    ClientState::Known => "known",
    ClientState::LoggedOut => "logged_out",
    ClientState::Blocked => "blocked",
  }
}

fn read(row: &Row<'_>) -> rusqlite::Result<SessionRow> {
  let state = match row.get_ref(3)?.as_str()? {
    "known" => ClientState::Known,
    "logged_out" => ClientState::LoggedOut,
    "blocked" => ClientState::Blocked,
    _ => return Err(rusqlite::Error::InvalidQuery),
  };
  Ok(SessionRow {
    record: ClientSession {
      signer_key: Hex32::from_bytes(&row.get(0)?),
      client_key: Hex32::from_bytes(&row.get(1)?),
      generation: row.get(2)?,
      state,
      updated_at: row.get(4)?,
      updated_by: Hex32::from_bytes(&row.get(5)?),
    },
    relays: row.get(6)?,
  })
}

pub(super) fn session(
  db: &Connection,
  signer: Id,
  client: Id,
) -> rusqlite::Result<Option<SessionRow>> {
  db.query_row(
    "SELECT signer_key, client_key, generation, state, changed_at, changed_by, relays
     FROM job_client_sessions WHERE signer_key = ?1 AND client_key = ?2",
    params![signer, client],
    read,
  )
  .optional()
}

pub(super) fn write_session(
  tx: &Connection,
  record: &ClientSession,
  previous: Option<&SessionRow>,
  relays: Option<&[u8]>,
) -> JobResult<()> {
  check_session_capacity(tx, record, previous)?;
  let signer = record.signer_key.to_bytes();
  tx.execute(
    "INSERT INTO job_client_sessions (signer_key, client_key, generation, state, relays, changed_by, changed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (signer_key, client_key) DO UPDATE SET generation = excluded.generation,
       state = excluded.state, relays = excluded.relays, changed_by = excluded.changed_by,
       changed_at = excluded.changed_at",
    params![
      signer, record.client_key.to_bytes(), record.generation, state_name(record.state),
      relays, record.updated_by.to_bytes(), record.updated_at
    ],
  )?;
  Ok(())
}

pub(super) fn check_session_capacity(
  db: &Connection,
  record: &ClientSession,
  previous: Option<&SessionRow>,
) -> JobResult<()> {
  let signer = record.signer_key.to_bytes();
  let new_known = record.state == ClientState::Known
    && previous.is_none_or(|row| row.record.state != ClientState::Known);
  if previous.is_none() || new_known {
    let (total, known): (u32, u32) = db.query_row(
      "SELECT count(*), count(*) FILTER (WHERE state = 'known')
       FROM job_client_sessions WHERE signer_key = ?1",
      [signer],
      |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if previous.is_none() && total >= MAX_SESSIONS || new_known && known >= MAX_KNOWN {
      return Err(JobError::SessionLimit);
    }
  }
  Ok(())
}

impl Store {
  pub(crate) async fn list_sessions(
    &self,
    key: Id,
    clock: Arc<dyn Clock>,
  ) -> JobResult<ClientSessionList> {
    self
      .job_work(clock, move |db, now| {
        let (_, signer) = db.session_authority(key, now)?;
        let rows = match signer {
          Some(signer) => db.sessions_for(signer)?,
          None => Vec::new(),
        };
        Ok(ClientSessionList {
          sessions: rows.into_iter().map(|row| row.record).collect(),
        })
      })
      .await
  }

  pub(crate) async fn change_session(
    &self,
    key: Id,
    change: SessionChange,
    clock: Arc<dyn Clock>,
  ) -> JobResult<ClientSession> {
    self
      .job_work(clock, move |db, now| db.change_session(key, &change, now))
      .await
  }

  /// A ticket for the relay address of a bunker URI, for an active device of the signer's account.
  pub(crate) async fn issue_ticket(&self, key: Id, clock: Arc<dyn Clock>) -> JobResult<Hex32> {
    self
      .job_work(clock, move |db, now| {
        let (_, signer) = db.session_authority(key, now)?;
        let signer = signer.ok_or(JobError::Forbidden)?;
        db.tickets.set_key(&db.mac_secret()?)?;
        db.tickets.issue(&signer, now).ok_or(JobError::Unavailable)
      })
      .await
  }
}

impl Database {
  fn session_authority(&self, key: Id, now: u64) -> JobResult<(Id, Option<Id>)> {
    if self.in_safe_mode() {
      return Err(JobError::Unavailable);
    }
    let Some(account) = self
      .main
      .query_row(
        "SELECT account_id FROM devices WHERE device_key = ?1",
        [key],
        |row| row.get(0),
      )
      .optional()?
    else {
      return Err(JobError::Unauthorized);
    };
    self.check_job_device(account, key, now)?;
    let signer = self
      .main
      .query_row(
        "SELECT public_key FROM account_keys WHERE account_id = ?1 AND purpose = 'signer'",
        [account],
        |row| row.get(0),
      )
      .optional()?;
    if let Some(signer) = signer {
      self.check_job_signer(account, signer)?;
    }
    Ok((account, signer))
  }

  fn sessions_for(&self, signer: Id) -> rusqlite::Result<Vec<SessionRow>> {
    self
      .main
      .prepare(
        "SELECT signer_key, client_key, generation, state, changed_at, changed_by, relays
       FROM job_client_sessions WHERE signer_key = ?1 ORDER BY changed_at DESC, client_key",
      )?
      .query_map([signer], read)?
      .collect()
  }

  fn change_session(
    &mut self,
    key: Id,
    change: &SessionChange,
    now: u64,
  ) -> JobResult<ClientSession> {
    let (account, signer) = self.session_authority(key, now)?;
    if change.account != account {
      return Err(JobError::Forbidden);
    }
    let signer = signer.ok_or(JobError::Forbidden)?;
    rime_core::PublicKey::from_bytes(change.client).map_err(|_| JobError::Invalid)?;
    let saved = matching_operation(&self.main, &key, &change.op_id, &change.operation)?
      .map_err(|_| JobError::Conflict)?;
    if let Some(saved) = saved {
      return Ok(serde_json::from_slice(&saved)?);
    }
    let previous = session(&self.main, signer, change.client)?;
    let mut record = previous.as_ref().map_or_else(
      || ClientSession {
        signer_key: Hex32::from_bytes(&signer),
        client_key: Hex32::from_bytes(&change.client),
        state: ClientState::LoggedOut,
        generation: 0,
        updated_at: now,
        updated_by: Hex32::from_bytes(&key),
      },
      |row| row.record.clone(),
    );
    if change.state != ClientState::Blocked && change.expected != record.generation {
      return Err(JobError::Conflict);
    }
    let changes = change.state != record.state
      && !(record.state == ClientState::Blocked && change.state == ClientState::LoggedOut);
    let tx = self.main.transaction()?;
    if changes {
      record.state = change.state;
      record.generation = record.generation.checked_add(1).ok_or(JobError::Conflict)?;
      record.updated_at = now;
      record.updated_by = Hex32::from_bytes(&key);
      write_session(&tx, &record, previous.as_ref(), None)?;
    }
    insert_operation(
      &tx,
      &key,
      &change.op_id,
      &change.operation,
      &serde_json::to_vec(&record)?,
    )?;
    tx.commit()?;
    self.known.apply(&record);
    Ok(record)
  }

  /// Tickets made before a restart stay valid. Without the key the server still works: an app with
  /// such a ticket then counts as one without.
  pub(super) fn load_ticket_key(&self) {
    let loaded = self
      .saved_mac_secret()
      .and_then(|secret| secret.map_or(Ok(()), |secret| self.tickets.set_key(&secret)));
    if loaded.is_err() {
      tracing::warn!("could not load the key of the connect tickets");
    }
  }

  pub(super) fn load_session_snapshot(&self) -> anyhow::Result<()> {
    if self.in_safe_mode() {
      return Ok(());
    }
    // Also those of an account that is closed now: it can open again while the server runs.
    let mut sessions = self.main.prepare(
      "SELECT signer_key, client_key, generation, state, changed_at, changed_by, relays
       FROM job_client_sessions",
    )?;
    for row in sessions.query_map([], read)? {
      self.known.apply(&row?.record);
    }
    Ok(())
  }

  pub(super) fn prune_logged_out(&self, now: u64) -> rusqlite::Result<()> {
    let Some(cutoff) = now.checked_sub(LOGOUT_RETENTION) else {
      return Ok(());
    };
    let removed = self
      .main
      .prepare(
        "DELETE FROM job_client_sessions WHERE state = 'logged_out' AND changed_at <= ?1
       RETURNING signer_key, client_key",
      )?
      .query_map([cutoff], |row| Ok((row.get(0)?, row.get(1)?)))?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    self.known.remove(&removed);
    Ok(())
  }
}
