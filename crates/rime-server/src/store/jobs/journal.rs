use std::time::{Duration, Instant};

use anyhow::Result;
use rime_api::Hex32;
use rusqlite::{Connection, OptionalExtension as _, params, params_from_iter, types::Value};

use super::{Database, Id, JobError, JobRow, clear_lease, drop_rounds, random, shared::applied};
use crate::store::{
  record_commit,
  storage::{mark_intent, unrestored},
};

const INTENT_CHECK_INTERVAL: Duration = Duration::from_secs(60);

#[derive(PartialEq, Eq)]
struct BindingRow {
  account: Id,
  signer: Id,
  client: Id,
  key: Id,
  digest: Id,
  operation: Id,
}

fn binding(db: &Connection, table: &str, job: Id) -> rusqlite::Result<Option<BindingRow>> {
  db.query_row(
    &format!(
      "SELECT account_id, signer_key, client_key, request_key, request_digest, operation
       FROM {table} WHERE owner_job_id = ?1"
    ),
    [job],
    |row| {
      Ok(BindingRow {
        account: row.get(0)?,
        signer: row.get(1)?,
        client: row.get(2)?,
        key: row.get(3)?,
        digest: row.get(4)?,
        operation: row.get(5)?,
      })
    },
  )
  .optional()
}

/// What an interrupted write left open.
enum Unfinished {
  /// The job has ended without a response, but the main database does not have its binding.
  Binding(BindingRow),
  Job(Box<Closing>),
}

/// What it takes to close a job without a response.
struct Closing {
  id: Id,
  account: Id,
  signer: Id,
  client: Id,
  binding: Option<BindingRow>,
  /// The main database does not have the binding.
  bind: bool,
  /// The job still exists there.
  job: Option<JobRow>,
  open: bool,
  state: &'static str,
  /// The terminal intent already exists.
  intended: bool,
  operation: Id,
}

/// The part of a terminal intent that settling needs.
struct TerminalRow {
  account: Id,
  signer: Id,
  client: Id,
  key: Option<Id>,
  state: String,
  operation: Id,
  answered: bool,
  /// An older version wrote the intent.
  unmarked: bool,
}

fn terminal(local: &Connection, job: Id) -> rusqlite::Result<Option<TerminalRow>> {
  local
    .query_row(
      "SELECT account_id, signer_key, client_key, request_key, state, operation,
              event_id IS NOT NULL OR response_fence IS NOT NULL,
              operation NOT IN (SELECT operation FROM intent_restore_marks)
       FROM job_terminal_intents WHERE job_id = ?1",
      [job],
      |row| {
        Ok(TerminalRow {
          account: row.get(0)?,
          signer: row.get(1)?,
          client: row.get(2)?,
          key: row.get(3)?,
          state: row.get(4)?,
          operation: row.get(5)?,
          answered: row.get(6)?,
          unmarked: row.get(7)?,
        })
      },
    )
    .optional()
}

/// Stores the binding as its intent has it.
fn insert_binding(tx: &Connection, owner: Id, row: &BindingRow) -> Result<i64> {
  tx.execute(
    "INSERT INTO job_request_bindings VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    params![
      row.account,
      row.signer,
      row.client,
      row.key,
      row.digest,
      owner,
      row.operation
    ],
  )?;
  record_commit(tx, &row.operation)
}

impl Database {
  pub(in crate::store) fn warn_unreconciled_job_intents(&mut self) {
    let now = Instant::now();
    if self
      .last_job_intent_check
      .is_some_and(|last| now.duration_since(last) < INTENT_CHECK_INTERVAL)
    {
      return;
    }
    self.last_job_intent_check = Some(now);
    if self
      .job_intent_diagnostics(|kind, ids| {
        if !ids.is_empty() {
          tracing::warn!(
            intent = kind,
            count = ids.len(),
            job_ids = ?ids,
            "unreconciled shared job intents"
          );
        }
      })
      .is_err()
    {
      tracing::warn!("could not check shared job intent reconciliation");
    }
  }

  pub(in crate::store) fn job_intent_diagnostics(
    &self,
    mut report: impl FnMut(&str, &[String]),
  ) -> rusqlite::Result<()> {
    let bindings = self.unreconciled_job_ids(
      "SELECT owner_job_id, operation, account_id, signer_key, client_key, request_key, request_digest
       FROM job_binding_intents ORDER BY owner_job_id",
      "SELECT EXISTS (SELECT 1 FROM job_request_bindings b JOIN applied_ops a ON a.op_uuid = b.operation
       WHERE b.owner_job_id = ?1 AND b.operation = ?2 AND b.account_id = ?3 AND b.signer_key = ?4
         AND b.client_key = ?5 AND b.request_key = ?6 AND b.request_digest = ?7
         AND (EXISTS (SELECT 1 FROM jobs j WHERE j.id = b.owner_job_id AND j.shared
                      AND j.account_id = b.account_id AND j.signer_key = b.signer_key AND j.client_key = b.client_key)
           OR EXISTS (SELECT 1 FROM job_terminal_choices t JOIN applied_ops p ON p.op_uuid = t.operation
                      WHERE t.job_id = b.owner_job_id)))",
    )?;
    report("binding", &bindings);
    // Terminal choices and their applied operation survive normal job retention.
    // When the job still exists, its terminal state must also agree.
    let terminals = self.unreconciled_job_ids(
      "SELECT job_id, operation, account_id, signer_key, client_key, state, event_id, response_fence
       FROM job_terminal_intents ORDER BY job_id",
      "SELECT EXISTS (
        SELECT 1 FROM job_terminal_choices t JOIN applied_ops a ON a.op_uuid = t.operation
        LEFT JOIN jobs j ON j.id = t.job_id WHERE t.job_id = ?1 AND t.operation = ?2
        AND (j.id IS NULL OR (j.account_id = ?3 AND j.signer_key = ?4 AND j.client_key = ?5
         AND j.state = ?6 AND j.response_id IS ?7 AND j.response_fence IS ?8))
       )",
    )?;
    report("terminal", &terminals);
    Ok(())
  }

  /// Jobs whose intents do not match the main database, if no restore can have undone their writes.
  pub(in crate::store) fn unfinished_jobs(&self) -> Result<Vec<Id>> {
    let mut jobs = Vec::new();
    self.job_intent_diagnostics(|_, ids| {
      jobs.extend(ids.iter().filter_map(|id| Hex32::try_from(id.clone()).ok()));
    })?;
    jobs.sort_unstable_by_key(Hex32::to_bytes);
    jobs.dedup();
    let mut unfinished = Vec::new();
    for job in jobs {
      let job = job.to_bytes();
      let operations = self
        .local
        .prepare(
          "SELECT operation FROM job_binding_intents WHERE owner_job_id = ?1
           UNION ALL SELECT operation FROM job_terminal_intents WHERE job_id = ?1",
        )?
        .query_map([job], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<Id>>>()?;
      let mut provable = true;
      for operation in operations {
        provable &= unrestored(&self.local, operation)?;
      }
      if provable {
        unfinished.push(job);
      }
    }
    Ok(unfinished)
  }

  /// Settles, without a response, the jobs whose write to the main database never completed.
  ///
  /// A response and its delivery are in the same main transaction as the terminal choice, and leave
  /// only after `local.db` has confirmed it. So a job without a choice has sent nothing, and is
  /// closed. Older versions did not wait for `local.db`: their intents that name a response stay.
  /// A job can also end, by its deadline for example, before its lost binding is settled. Then only
  /// the binding is stored.
  /// The request stays bound to the job, and is never answered.
  /// The caller has made a commit on the main database.
  pub(in crate::store) fn close_unfinished_jobs(&mut self, now: u64) -> Result<Vec<String>> {
    let mut closed = Vec::new();
    for job in self.unfinished_jobs()? {
      match self.check_unfinished_job(job)? {
        Some(Unfinished::Binding(row)) => {
          let tx = self.main.transaction()?;
          let seq = insert_binding(&tx, job, &row)?;
          tx.commit()?;
          self.confirm_terminal_choice(Some(seq))?;
        }
        Some(Unfinished::Job(closing)) => self.close_unfinished_job(&closing, now)?,
        None => continue,
      }
      closed.push(Hex32::from_bytes(&job).as_str().to_owned());
    }
    Ok(closed)
  }

  /// Returns nothing if the rows contradict each other.
  fn check_unfinished_job(&self, id: Id) -> Result<Option<Unfinished>> {
    let bound = binding(&self.local, "job_binding_intents", id)?;
    let intent = terminal(&self.local, id)?;
    let Some((account, signer, client)) = bound
      .as_ref()
      .map(|row| (row.account, row.signer, row.client))
      .or_else(|| {
        intent
          .as_ref()
          .map(|row| (row.account, row.signer, row.client))
      })
    else {
      return Ok(None);
    };
    let job = match JobRow::load(&self.main, id, account) {
      Ok(job) => Some(job),
      Err(JobError::NotFound) => {
        let elsewhere: bool = self.main.query_row(
          "SELECT EXISTS (SELECT 1 FROM jobs WHERE id = ?1)",
          [id],
          |row| row.get(0),
        )?;
        if elsewhere {
          return Ok(None);
        }
        None
      }
      Err(error) => return Err(error.into()),
    };
    let choice: Option<Id> = self
      .main
      .query_row(
        "SELECT operation FROM job_terminal_choices WHERE job_id = ?1",
        [id],
        |row| row.get(0),
      )
      .optional()?;
    let Some(bind) = self.binding_missing(id, bound.as_ref())? else {
      return Ok(None);
    };
    if job.as_ref().is_some_and(|job| {
      !job.shared
        || job.signer != signer
        || job.client != client
        || job.response.is_some()
        || job.response_fence.is_some()
        || !matches!(
          job.state.as_str(),
          "queued" | "leased" | "awaiting_approval" | "cancelled" | "expired"
        )
    }) || intent.as_ref().is_some_and(|row| {
      (row.account, row.signer, row.client) != (account, signer, client)
        || row
          .key
          .zip(bound.as_ref())
          .is_some_and(|(key, bound)| key != bound.key)
    }) {
      return Ok(None);
    }
    if let Some(choice) = choice {
      let ended = match &intent {
        Some(row) => {
          row.operation == choice
            && !row.answered
            && job.as_ref().is_none_or(|job| job.state == row.state)
            && applied(&self.main, choice)?
        }
        None => false,
      };
      return Ok(bound.filter(|_| bind && ended).map(Unfinished::Binding));
    }
    let operation = match &intent {
      Some(row) if row.answered && row.unmarked => return Ok(None),
      Some(row) if applied(&self.main, row.operation)? => return Ok(None),
      Some(row) => row.operation,
      None => random()?,
    };
    let state = |job: &JobRow| match job.state.as_str() {
      "queued" | "leased" | "awaiting_approval" => None,
      "expired" => Some("expired"),
      _ => Some("cancelled"),
    };
    let ended = job.as_ref().and_then(state);
    let intended = match &intent {
      Some(row) if row.state == "expired" => "expired",
      _ => "cancelled",
    };
    Ok(Some(Unfinished::Job(Box::new(Closing {
      id,
      account,
      signer,
      client,
      binding: bound,
      bind,
      open: job.is_some() && ended.is_none(),
      job,
      state: ended.unwrap_or(intended),
      intended: intent.is_some(),
      operation,
    }))))
  }

  /// Whether the main database lacks this binding. Returns nothing if the rows contradict each other.
  fn binding_missing(&self, job: Id, local: Option<&BindingRow>) -> Result<Option<bool>> {
    Ok(
      match (local, binding(&self.main, "job_request_bindings", job)?) {
        (Some(local), None) => {
          let taken: bool = self.main.query_row(
            "SELECT EXISTS (SELECT 1 FROM job_request_bindings WHERE account_id = ?1
             AND signer_key = ?2 AND client_key = ?3 AND request_key = ?4)",
            params![local.account, local.signer, local.client, local.key],
            |row| row.get(0),
          )?;
          (!taken && !applied(&self.main, local.operation)?).then_some(true)
        }
        (Some(local), Some(main)) if *local == main => {
          applied(&self.main, main.operation)?.then_some(false)
        }
        (None, None) => Some(false),
        _ => None,
      },
    )
  }

  fn close_unfinished_job(&mut self, closing: &Closing, now: u64) -> Result<()> {
    let Closing {
      id,
      state,
      operation,
      ..
    } = *closing;
    let local = self.local.transaction()?;
    if closing.intended {
      local.execute(
        "UPDATE job_terminal_intents SET state = ?2, event_id = NULL, response_fence = NULL
         WHERE job_id = ?1",
        params![id, state],
      )?;
    } else {
      local.execute(
        "INSERT INTO job_terminal_intents VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, ?7)",
        params![
          id,
          closing.account,
          closing.signer,
          closing.client,
          closing.binding.as_ref().map(|row| row.key),
          state,
          operation
        ],
      )?;
      mark_intent(&local, operation)?;
    }
    local.commit()?;

    let tx = self.main.transaction()?;
    if closing.bind
      && let Some(row) = &closing.binding
    {
      insert_binding(&tx, id, row)?;
    }
    let open = closing.job.as_ref().filter(|_| closing.open);
    let lease = open.and_then(|job| job.lease);
    if open.is_some() {
      if let Some(lease) = lease {
        drop_rounds(&tx, &lease.id)?;
      }
      clear_lease(&tx, id, state, Some(now))?;
    }
    let seq = super::shared::record_terminal_choice(&tx, id, Some(operation))?;
    tx.commit()?;
    if let (Some(job), Some(metrics)) = (open, crate::observability::metrics()) {
      metrics.job_ended(id, None, None, job.approval_wait(now));
    }
    self.confirm_terminal_choice(seq)?;
    if let Some(lease) = lease {
      self.prune_job_nonces(lease.id)?;
    }
    Ok(())
  }

  fn unreconciled_job_ids(&self, local_sql: &str, main_sql: &str) -> rusqlite::Result<Vec<String>> {
    let mut local = self.local.prepare(local_sql)?;
    let mut main = self.main.prepare(main_sql)?;
    let mut rows = local.query([])?;
    let mut ids = Vec::new();
    while let Some(row) = rows.next()? {
      let bindings = (0..main.parameter_count())
        .map(|index| row.get::<_, Value>(index))
        .collect::<rusqlite::Result<Vec<_>>>()?;
      let applied: bool = main.query_row(params_from_iter(bindings), |row| row.get(0))?;
      if !applied {
        let job: Id = row.get(0)?;
        ids.push(Hex32::from_bytes(&job).as_str().to_owned());
      }
    }
    Ok(ids)
  }
}
