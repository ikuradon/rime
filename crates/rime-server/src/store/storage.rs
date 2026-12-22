//! Whether both databases can store writes, and what an interrupted write left behind.

use std::{
  fs::{self, OpenOptions},
  io::Write as _,
  os::unix::fs::OpenOptionsExt as _,
  path::{Path, PathBuf},
  sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
  },
  time::{Duration, Instant},
};

use anyhow::Result;
use rusqlite::{Connection, ErrorCode};

use super::{Clock, Database, Id, Store, recovery::ratchet_seq, sequence};

/// How often a server without other commits checks that it can still store.
const IDLE_CHECK: Duration = Duration::from_secs(60);
/// How often a server that could not store checks whether it can again.
const FAILING_CHECK: Duration = Duration::from_secs(5);
/// The server is ready again this long after the last failure, so that the state does not flicker.
const QUIET: Duration = Duration::from_secs(30);
const TEST_FILE: &str = "storage-test";
const TEST_BYTES: usize = 64 * 1024;

struct Failure {
  since: Instant,
  last: Instant,
}

pub(super) struct Storage {
  ready: Arc<AtomicBool>,
  test_file: PathBuf,
  failure: Option<Failure>,
  checked: Option<Instant>,
  /// `commit_seq` of the main and the local database at the last check.
  seen: Option<(i64, i64)>,
}

impl Storage {
  pub(super) fn new(directory: &Path) -> Result<Self> {
    let test_file = directory.join(TEST_FILE);
    remove(&test_file)?;
    Ok(Self {
      ready: Arc::default(),
      test_file,
      failure: None,
      checked: None,
      seen: None,
    })
  }

  pub(super) fn ready(&self) -> Arc<AtomicBool> {
    self.ready.clone()
  }

  /// Records an error if it says that the database cannot store. Being slow or busy is not such an error.
  pub(super) fn note(&mut self, error: &anyhow::Error) {
    let code = error.chain().find_map(|cause| match cause.downcast_ref() {
      Some(rusqlite::Error::SqliteFailure(failure, _)) => Some(failure.code),
      _ => None,
    });
    if let Some(
      code @ (ErrorCode::DiskFull
      | ErrorCode::SystemIoFailure
      | ErrorCode::ReadOnly
      | ErrorCode::CannotOpen),
    ) = code
    {
      self.fail(&format!("{code:?}"));
    }
  }

  fn fail(&mut self, category: &str) {
    let now = Instant::now();
    if let Some(failure) = &mut self.failure {
      failure.last = now;
      return;
    }
    tracing::warn!(category, "storage cannot take writes; not ready");
    self.failure = Some(Failure {
      since: now,
      last: now,
    });
    self.checked = None;
    self.ready.store(false, Ordering::Relaxed);
  }

  fn check_due(&self) -> bool {
    let interval = if self.failure.is_some() {
      FAILING_CHECK
    } else {
      IDLE_CHECK
    };
    self.checked.is_none_or(|last| last.elapsed() >= interval)
  }

  fn write_test_file(&self) -> std::io::Result<()> {
    let written = OpenOptions::new()
      .write(true)
      .create(true)
      .truncate(true)
      .mode(0o600)
      .open(&self.test_file)
      .and_then(|mut file| {
        file.write_all(&vec![0xa5; TEST_BYTES])?;
        file.sync_all()
      });
    written.and(remove(&self.test_file))
  }
}

fn remove(path: &Path) -> std::io::Result<()> {
  match fs::remove_file(path) {
    Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
    _ => Ok(()),
  }
}

/// Makes a durable commit. The value is not used otherwise; it changes so that a page is written.
fn commit(db: &Connection) -> Result<()> {
  let value: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
  Ok(db.pragma_update(None, "user_version", i64::from(value == 0))?)
}

impl Store {
  /// Whether the server can store requests. Reads a flag; it does not wait for the writer.
  pub(crate) fn ready(&self) -> bool {
    self.0.ready.load(Ordering::Relaxed)
      && self
        .0
        .sender
        .as_ref()
        .is_some_and(|writer| !writer.is_closed())
  }

  /// Checks the storage when it is due and closes what interrupted writes left behind.
  pub(crate) async fn maintain_storage(&self, clock: Arc<dyn Clock>) -> Result<()> {
    self
      .run(move |db| {
        db.maintain_storage(clock.now());
        Ok(())
      })
      .await
  }
}

impl Database {
  pub(super) fn update_ready(&self) {
    let ready = self.storage.failure.is_none() && !self.safe_mode;
    self.storage.ready.store(ready, Ordering::Relaxed);
  }

  fn maintain_storage(&mut self, now: u64) {
    if !self.safe_mode {
      match self.unconfirmed() {
        Ok(false) => {}
        Ok(true) => self.storage.fail("Unconfirmed"),
        Err(error) => self.storage.note(&error),
      }
      if self.storage.check_due() {
        self.check_storage(now);
        self.storage.checked = Some(Instant::now());
      }
    }
    self.update_ready();
  }

  /// Whether `local.db` has not yet confirmed the last commit of the main database.
  ///
  /// If the main database were replaced by a copy from before that commit, a start would not notice.
  /// So nothing that the commit decided may leave the server until `local.db` has caught up.
  pub(super) fn unconfirmed(&self) -> Result<bool> {
    Ok(sequence(&self.main)? > ratchet_seq(&self.local)?)
  }

  fn check_storage(&mut self, now: u64) {
    if let Err(error) = self.test_storage() {
      match error.downcast_ref::<std::io::Error>() {
        Some(file) => self.storage.fail(&format!("{:?}", file.kind())),
        None => self.storage.note(&error),
      }
      return;
    }
    self.settle_or_warn(now);
    if let Some(failure) = &self.storage.failure
      && failure.last.elapsed() >= QUIET
    {
      let seconds = failure.since.elapsed().as_secs();
      tracing::warn!(seconds, "storage takes writes again; ready");
      self.storage.failure = None;
    }
  }

  /// Returns early if both databases have stored a commit since the last check.
  fn test_storage(&mut self) -> Result<()> {
    let current = (sequence(&self.main)?, ratchet_seq(&self.local)?);
    let active = self.storage.failure.is_none()
      && self
        .storage
        .seen
        .is_some_and(|(main, local)| main < current.0 && local < current.1);
    self.storage.seen = Some(current);
    if active {
      return Ok(());
    }
    self.storage.write_test_file()?;
    self.commit_both()
  }

  pub(super) fn commit_both(&self) -> Result<()> {
    commit(&self.local)?;
    commit(&self.main)
  }

  pub(super) fn settle_or_warn(&mut self, now: u64) {
    if let Err(error) = self.settle_interrupted_writes(now) {
      self.storage.note(&error);
      tracing::warn!("could not settle interrupted writes");
    }
  }

  /// Settles writes whose intent is in `local.db` while `main.db` does not have the operation, and
  /// confirms in `local.db` the commits of the main database that it missed.
  ///
  /// A failed commit can leave a complete transaction in the write-ahead log, and a restart would
  /// bring it back. Only a later commit on the main database overwrites it. So the operation is
  /// looked up after such a commit.
  fn settle_interrupted_writes(&mut self, now: u64) -> Result<()> {
    let unconfirmed = self.unconfirmed()?;
    if !unconfirmed && self.pending_log_intents()?.is_empty() && self.unfinished_jobs()?.is_empty()
    {
      return Ok(());
    }
    self.commit_both()?;
    if unconfirmed {
      self.confirm_main_commits()?;
    }
    let logs = self.settle_log_intents()?;
    if logs > 0 {
      tracing::warn!(
        count = logs,
        "settled permission log writes that never completed"
      );
    }
    let jobs = self.close_unfinished_jobs(now)?;
    if !jobs.is_empty() {
      tracing::warn!(
        count = jobs.len(),
        job_ids = ?jobs,
        "settled shared jobs that have no response; a write was interrupted"
      );
    }
    Ok(())
  }
}

/// Whether no restore can have undone the write of this intent. An intent without a mark counts as
/// older than a restore if there ever was one.
pub(super) fn unrestored(local: &Connection, operation: Id) -> rusqlite::Result<bool> {
  local.query_row(
    "SELECT coalesce((SELECT run FROM intent_restore_marks WHERE operation = ?1), X'00')
       = coalesce((SELECT run_id FROM restore_receipt), X'00')",
    [operation],
    |row| row.get(0),
  )
}

/// Ties an intent to the last restore of this store, or to there having been none (`X'00'`).
pub(super) fn mark_intent(local: &Connection, operation: Id) -> rusqlite::Result<()> {
  local.execute(
    "INSERT INTO intent_restore_marks
     VALUES (?1, coalesce((SELECT run_id FROM restore_receipt), X'00'))",
    [operation],
  )?;
  Ok(())
}
