use std::time::{Duration, Instant};

use rime_api::Hex32;
use rusqlite::{params_from_iter, types::Value};

use super::{Database, Id};

const INTENT_CHECK_INTERVAL: Duration = Duration::from_secs(60);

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
