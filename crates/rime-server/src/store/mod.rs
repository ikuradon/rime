//! Dedicated SQLite writer and administrative commands.

mod accounts;
mod audit;
mod enrollments;
pub mod jobs;
pub(crate) mod pairings;
mod push;
mod push_probe;
mod recovery;
mod secrets;
pub(crate) mod sessions;
mod storage;
mod sync;

pub(crate) use push::{PushDelivery, PushGuard};
pub(crate) use sync::SyncRequest;

use std::{
  fs::{File, OpenOptions},
  os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
  path::{Path, PathBuf},
  sync::{Arc, atomic::AtomicBool, mpsc},
  thread::{self, JoinHandle},
};

use anyhow::{Context as _, Result, ensure};
use rusqlite::{Connection, OptionalExtension as _, params};
use tokio::sync::{mpsc as async_mpsc, oneshot};

use crate::{
  config::JobProtocol,
  kms::{FileKeys, random},
};

pub(crate) use accounts::{AccountInput, CreateLimits, CreationRate, Device, Operation, hash};
pub(crate) use enrollments::{EnrollmentRoute, Rejection, Reply};
pub use recovery::{CounterKind, CounterUpdate, Scope, Tombstone};
use secrets::NonceGuard;

/// Stable random IDs used by the SQL store.
pub type Id = [u8; 32];

/// Clock shared by authentication, registration and administrative commands.
pub trait Clock: Send + Sync {
  /// The current Unix time in seconds.
  fn now(&self) -> u64;
}

/// The system wall clock.
#[derive(Debug)]
pub struct SystemClock;

impl Clock for SystemClock {
  fn now(&self) -> u64 {
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .unwrap_or_default()
      .as_secs()
  }
}

type Job = Box<dyn FnOnce(&mut Database) + Send>;

struct Worker {
  sender: Option<async_mpsc::Sender<Job>>,
  thread: Option<JoinHandle<()>>,
  known: Arc<crate::nip46::SessionSnapshot>,
  tickets: Arc<crate::relay::ConnectTickets>,
  job_wakes: Arc<jobs::JobWakes>,
  ready: Arc<AtomicBool>,
  job_protocol: JobProtocol,
}

impl Drop for Worker {
  fn drop(&mut self) {
    drop(self.sender.take());
    if let Some(thread) = self.thread.take() {
      let _ = thread.join();
    }
  }
}

/// Shared startup is blocked by legacy jobs with unexpired deadlines.
#[derive(Debug, thiserror::Error)]
#[error(
  "shared job protocol requires draining legacy jobs (pending legacy jobs: {count}, latest deadline: {latest_deadline} Unix seconds)"
)]
pub struct LegacyJobsPending {
  count: u64,
  latest_deadline: u64,
}

/// Client for the serialized SQLite writer. Clones share one queue and lock.
#[derive(Clone)]
pub struct Store(Arc<Worker>);

impl std::fmt::Debug for Store {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Store").finish_non_exhaustive()
  }
}

impl Store {
  /// Acquires the process lock and reconciles the data directory before returning.
  /// # Errors
  /// Returns an error if exclusive access, migrations, or startup reconciliation fail.
  pub fn open(directory: &Path, master_key: &Path) -> Result<Self> {
    Self::open_with_job_protocol(directory, master_key, JobProtocol::Legacy, 300)
  }

  /// Acquires the writer and validates the configured job protocol against the durable state.
  /// # Errors
  /// Returns an error if startup checks fail or the transition is unsafe.
  pub fn open_with_job_protocol(
    directory: &Path,
    master_key: &Path,
    job_protocol: JobProtocol,
    approval_timeout: u64,
  ) -> Result<Self> {
    ensure!(
      (120..=3600).contains(&approval_timeout),
      "invalid approval timeout"
    );
    let directory = directory.to_owned();
    let master_key = master_key.to_owned();
    let (sender, mut queue) = async_mpsc::channel::<Job>(128);
    let (ready, started) = mpsc::sync_channel(0);
    let thread = thread::Builder::new()
      .name("rime-sqlite".into())
      .spawn(move || {
        match Database::open_with_job_protocol(
          &directory,
          &master_key,
          job_protocol,
          approval_timeout,
          &SystemClock,
        ) {
          Ok(mut db) => {
            if ready
              .send(Ok((
                db.known.clone(),
                db.tickets.clone(),
                db.job_wakes.clone(),
                db.storage.ready(),
              )))
              .is_ok()
            {
              while let Some(job) = queue.blocking_recv() {
                job(&mut db);
              }
            }
          }
          Err(error) => {
            let _ = ready.send(Err(error));
          }
        }
      })?;
    let (known, tickets, job_wakes, ready) = started
      .recv()
      .context("SQLite writer failed during startup")??;
    Ok(Self(Arc::new(Worker {
      sender: Some(sender),
      thread: Some(thread),
      known,
      tickets,
      job_wakes,
      ready,
      job_protocol,
    })))
  }

  pub(crate) fn job_protocol(&self) -> JobProtocol {
    self.0.job_protocol
  }

  pub(crate) fn known_clients(&self) -> Arc<crate::nip46::SessionSnapshot> {
    self.0.known.clone()
  }

  pub(crate) fn connect_tickets(&self) -> Arc<crate::relay::ConnectTickets> {
    self.0.tickets.clone()
  }

  pub(crate) fn job_wakes(&self) -> &jobs::JobWakes {
    &self.0.job_wakes
  }

  pub(crate) async fn run<T: Send + 'static>(
    &self,
    work: impl FnOnce(&mut Database) -> Result<T> + Send + 'static,
  ) -> Result<T> {
    let (reply, response) = oneshot::channel();
    self
      .0
      .sender
      .as_ref()
      .context("SQLite writer is closed")?
      .send(Box::new(move |db| {
        let result = work(db);
        if let Err(error) = &result {
          db.storage.note(error);
        }
        let _ = reply.send(result);
      }))
      .await
      .map_err(|_| anyhow::anyhow!("SQLite writer is closed"))?;
    response
      .await
      .context("SQLite writer stopped before replying")?
  }

  /// Writes a consistent main database snapshot.
  /// # Errors
  /// Returns an error if the destination exists or creation fails.
  pub async fn backup(&self, path: PathBuf, now: u64) -> Result<()> {
    self.run(move |db| db.backup(&path, now)).await
  }

  /// Completes the current restore, preserving uncertain scopes and isolation.
  /// # Errors
  /// Returns an error if recovery fails or storage cannot be verified.
  pub async fn confirm_restore(&self) -> Result<bool> {
    self
      .run(|db| {
        let restored = db.confirm_restore(SystemClock.now())?;
        if restored {
          db.load_session_snapshot()?;
          db.update_ready();
        }
        Ok(restored)
      })
      .await
  }

  /// Generates a single-use invite with the given inclusive expiry time.
  /// # Errors
  /// Returns an error if the store is restoring or the invite cannot be written.
  pub async fn create_invite(&self, expires_at: u64) -> Result<String> {
    self.run(move |db| db.create_invite(expires_at)).await
  }

  /// Starts or resumes key rotation.
  /// # Errors
  /// Returns an error if rotation is interrupted or a record cannot be rewrapped.
  pub async fn rotate_keys(&self, clock: Arc<dyn Clock>) -> Result<()> {
    self.run(move |db| db.rotate_keys(clock.as_ref())).await
  }

  /// Removes unused expired key versions.
  /// # Errors
  /// Returns an error if rotation is pending or an old key is still referenced.
  pub async fn retire_keys(&self, now: u64) -> Result<usize> {
    self.run(move |db| db.retire_keys(now)).await
  }

  /// Discards expired enrollment and pairing relay state while the HTTP server is idle.
  pub async fn maintain_enrollments(&self, clock: Arc<dyn Clock>) {
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_warning: Option<tokio::time::Instant> = None;
    loop {
      interval.tick().await;
      let clock = clock.clone();
      if self
        .run(move |db| {
          let now = clock.now();
          db.prune_pairings(now)?;
          db.prune_sync_candidates(now)?;
          db.maintain_enrollment_state(now)
        })
        .await
        .is_ok()
      {
        last_warning = None;
      } else if last_warning.is_none_or(|last| last.elapsed().as_secs() >= 60) {
        tracing::warn!("enrollment cleanup could not complete");
        last_warning = Some(tokio::time::Instant::now());
      }
    }
  }
}

/// State accessible exclusively on the writer thread.
pub(crate) struct Database {
  main: Connection,
  local: Connection,
  keys: FileKeys,
  id: Id,
  safe_mode: bool,
  repair_holds_reconciled_on_startup: Vec<Id>,
  nonce_writer: secrets::NonceWriter,
  needs_tombstone_retry: bool,
  creation_rate: CreationRate,
  enrollment_rounds: enrollments::Rounds,
  known: Arc<crate::nip46::SessionSnapshot>,
  tickets: Arc<crate::relay::ConnectTickets>,
  job_wakes: Arc<jobs::JobWakes>,
  job_built_in_relay: Option<String>,
  job_protocol: JobProtocol,
  approval_timeout: u64,
  last_job_intent_check: Option<std::time::Instant>,
  storage: storage::Storage,
  #[cfg(test)]
  checkpoint: fn(&str),
  _lock: DirectoryLock,
}

// Keep the guard after both connections in Database's drop order.
struct DirectoryLock(File);

impl Drop for DirectoryLock {
  fn drop(&mut self) {
    // A concurrent fork can briefly inherit the open file description.
    // Unlock explicitly so that descriptor cannot delay the next open.
    if let Err(error) = self.0.unlock() {
      tracing::warn!(kind = ?error.kind(), "could not release the data directory lock");
    }
  }
}

const MAIN_MIGRATIONS: &[(u32, &str)] = &[
  (1, include_str!("migrations/0001-main.sql")),
  (100, include_str!("migrations/0100-main.sql")),
  (101, include_str!("migrations/0101-main.sql")),
  (200, include_str!("migrations/0200-main.sql")),
  (300, include_str!("migrations/0300-main.sql")),
  (400, include_str!("migrations/0400-main.sql")),
  (401, include_str!("migrations/0401-main.sql")),
  (500, include_str!("migrations/0500-main.sql")),
  (501, include_str!("migrations/0501-main.sql")),
  (600, include_str!("migrations/0600-main.sql")),
  (602, include_str!("migrations/0602-main.sql")),
  (603, include_str!("migrations/0603-main.sql")),
  (604, include_str!("migrations/0604-main.sql")),
  (605, include_str!("migrations/0605-main.sql")),
  (606, include_str!("migrations/0606-main.sql")),
];
const LOCAL_MIGRATIONS: &[(u32, &str)] = &[
  (1, include_str!("migrations/0001-local.sql")),
  (2, include_str!("migrations/0002-local.sql")),
  (300, include_str!("migrations/0300-local.sql")),
  (600, include_str!("migrations/0600-local.sql")),
  (601, include_str!("migrations/0601-local.sql")),
  (602, include_str!("migrations/0602-local.sql")),
  (603, include_str!("migrations/0603-local.sql")),
  (604, include_str!("migrations/0604-local.sql")),
  (605, include_str!("migrations/0605-local.sql")),
  (606, include_str!("migrations/0606-local.sql")),
];

impl Database {
  fn open_with_job_protocol(
    directory: &Path,
    master_key: &Path,
    job_protocol: JobProtocol,
    approval_timeout: u64,
    clock: &dyn Clock,
  ) -> Result<Self> {
    std::fs::DirBuilder::new()
      .recursive(true)
      .mode(0o700)
      .create(directory)?;
    let lock = OpenOptions::new()
      .write(true)
      .create(true)
      .truncate(false)
      .mode(0o600)
      .open(directory.join("rime.lock"))
      .context("open data directory lock")?;
    lock
      .try_lock()
      .context("data directory is already locked")?;
    let lock = DirectoryLock(lock);
    let main_path = directory.join("main.db");
    let local_path = directory.join("local.db");
    let main_exists = main_path.try_exists()?;
    let local_exists = local_path.try_exists()?;
    ensure!(
      !main_exists || local_exists,
      "local.db is missing; ratchet recovery requires operator intervention"
    );
    let keys = FileKeys::load(master_key)?;
    // Create local first so a first-boot interruption cannot simulate ratchet loss.
    let mut local = open_sqlite(&local_path)?;
    migrate(&mut local, LOCAL_MIGRATIONS).context("local migration failed")?;
    let mut main = open_sqlite(&main_path)?;
    migrate(&mut main, MAIN_MIGRATIONS).context("main migration failed")?;
    let id = initialize_identity(&main, &local, directory)?;
    let mut db = Self {
      main,
      local,
      keys,
      id,
      safe_mode: false,
      repair_holds_reconciled_on_startup: Vec::new(),
      nonce_writer: secrets::NonceWriter::Starting,
      needs_tombstone_retry: false,
      creation_rate: CreationRate::default(),
      enrollment_rounds: enrollments::Rounds::default(),
      known: Arc::default(),
      tickets: Arc::default(),
      job_wakes: Arc::default(),
      job_built_in_relay: None,
      job_protocol,
      approval_timeout,
      last_job_intent_check: None,
      storage: storage::Storage::new(directory)?,
      _lock: lock,
      #[cfg(test)]
      checkpoint: |_| {},
    };
    db.check_job_protocol()?;
    db.reconcile(clock.now())?;
    if !db.in_safe_mode() {
      db.expire_log_repairs(clock.now())?;
    }
    db.normalize_pairing_sources()?;
    if !db.in_safe_mode() {
      db.hold_intents_ahead_of_main()?;
      db.settle_or_warn(clock.now());
    }
    db.warn_unfinished_intents()?;
    db.warn_unreconciled_job_intents();
    db.close_interrupted_enrollments()?;
    db.start_nonce_writer()?;
    db.close_interrupted_job_leases()?;
    db.load_session_snapshot()?;
    db.load_ticket_key();
    db.update_ready();
    Ok(db)
  }

  pub(crate) fn in_safe_mode(&self) -> bool {
    self.safe_mode
  }

  #[cfg(test)]
  fn at(&self, stage: &str) {
    (self.checkpoint)(stage);
  }
}

fn open_sqlite(path: &Path) -> Result<Connection> {
  OpenOptions::new()
    .write(true)
    .create(true)
    .truncate(false)
    .mode(0o600)
    .open(path)?;
  let connection = Connection::open(path)?;
  connection.pragma_update(None, "journal_mode", "WAL")?;
  let mode: String = connection.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
  ensure!(mode == "wal", "SQLite WAL mode is required");
  connection.pragma_update(None, "synchronous", "FULL")?;
  connection.pragma_update(None, "foreign_keys", "ON")?;
  connection.pragma_update(None, "secure_delete", "ON")?;
  Ok(connection)
}

fn migrate(connection: &mut Connection, migrations: &[(u32, &str)]) -> Result<()> {
  connection.execute_batch(
    "CREATE TABLE IF NOT EXISTS schema_migrations (number INTEGER PRIMARY KEY) STRICT",
  )?;
  for &(number, sql) in migrations {
    let tx = connection.transaction()?;
    let exists = tx.query_row(
      "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE number = ?1)",
      [number],
      |r| r.get::<_, bool>(0),
    )?;
    if !exists {
      tx.execute_batch(sql)?;
      tx.execute("INSERT INTO schema_migrations VALUES (?1)", [number])?;
    }
    tx.commit()?;
  }
  Ok(())
}

fn initialize_identity(main: &Connection, local: &Connection, directory: &Path) -> Result<Id> {
  let main_id: Option<Id> = main
    .query_row("SELECT id FROM store_identity", [], |r| r.get(0))
    .optional()?;
  let local_id: Option<(Id, bool)> = local
    .query_row("SELECT id, initialized FROM store_identity", [], |r| {
      Ok((r.get(0)?, r.get(1)?))
    })
    .optional()?;
  let id = match (main_id, local_id) {
    (Some(a), Some((b, _))) if a == b => a,
    (None, Some((id, false))) => {
      main.execute("INSERT INTO store_identity VALUES (1, ?1)", params![id])?;
      id
    }
    (None, None) => {
      // The schema may exist following an interrupted migration. No initialized peers exist.
      let id: Id = random()?;
      local.execute("INSERT INTO store_identity VALUES (1, ?1, 0)", params![id])?;
      main.execute("INSERT INTO store_identity VALUES (1, ?1)", params![id])?;
      id
    }
    _ => {
      anyhow::bail!("database identities disagree; ratchet recovery requires operator intervention")
    }
  };
  if !local_id.is_some_and(|(_, initialized)| initialized) {
    local.execute(
      "UPDATE store_identity SET initialized = 1 WHERE singleton = 1",
      [],
    )?;
    File::open(directory)?.sync_all()?;
  }
  Ok(id)
}

fn sequence(connection: &Connection) -> Result<i64> {
  Ok(connection.query_row(
    "SELECT commit_seq FROM store_state WHERE singleton = 1",
    [],
    |r| r.get(0),
  )?)
}

fn record_commit(tx: &Connection, operation: &Id) -> Result<i64> {
  let seq: i64 = tx.query_row(
    "UPDATE store_state SET commit_seq = commit_seq + 1 WHERE singleton = 1 RETURNING commit_seq",
    [],
    |r| r.get(0),
  )?;
  tx.execute(
    "INSERT INTO applied_ops VALUES (?1, ?2)",
    params![operation, seq],
  )?;
  Ok(seq)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
