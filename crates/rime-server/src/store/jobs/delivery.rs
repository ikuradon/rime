use std::{collections::BTreeSet, sync::Arc};

use rime_api::{Hex32, Nip46Request, PushMessage};
use rusqlite::{OptionalExtension as _, params};

use super::{Clock, CounterKind, Database, Device, Id, IncomingJob, JobError, JobResult, Store};
use crate::store::push::PUSH;

const PUSH_INTERVAL: u64 = 15;
pub(super) const JOB_LIFETIME: u64 = 120;

impl Store {
  pub(crate) async fn set_job_built_in_relay(&self, url: String) -> anyhow::Result<()> {
    self
      .run(move |db| {
        db.job_built_in_relay = Some(url);
        Ok(())
      })
      .await
  }

  pub(crate) async fn relay_signers(&self) -> anyhow::Result<Vec<Id>> {
    self
      .run(|db| {
        Ok(
          db.relay_signers()?
            .into_iter()
            .map(|(_, signer)| signer)
            .collect(),
        )
      })
      .await
  }

  pub(crate) async fn intake_job(
    &self,
    signer: Id,
    request: Nip46Request,
    built_in_relay: Option<String>,
    clock: Arc<dyn Clock>,
  ) -> JobResult<()> {
    self
      .job_work(clock, move |db, now| {
        let account = db
          .main
          .query_row(
            "SELECT account_id FROM account_keys WHERE purpose = 'signer' AND public_key = ?1",
            [signer],
            |row| row.get(0),
          )
          .optional()?
          .ok_or(JobError::Forbidden)?;
        db.enqueue_job(
          IncomingJob {
            account,
            request,
            deadline: now.saturating_add(JOB_LIFETIME),
            next_push_at: now,
          },
          built_in_relay.as_deref(),
          now,
        )?;
        Ok(())
      })
      .await
  }

  pub(crate) async fn take_job_pushes(
    &self,
    limit: u32,
    clock: Arc<dyn Clock>,
  ) -> JobResult<Vec<(Hex32, PushMessage)>> {
    self
      .job_work(clock, move |db, now| db.take_job_pushes(limit, now))
      .await
  }
}

impl Database {
  pub(in crate::store) fn relay_signers(&self) -> anyhow::Result<Vec<(Id, Id)>> {
    if self.in_safe_mode() {
      return Ok(Vec::new());
    }
    let mut statement = self.main.prepare(
      "SELECT account_id, public_key FROM account_keys
       WHERE purpose = 'signer' GROUP BY public_key HAVING count(*) = 1",
    )?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let mut signers = Vec::new();
    for row in rows {
      let (account, signer) = row?;
      match self.check_job_scope(account, CounterKind::Account) {
        Ok(()) => signers.push((account, signer)),
        Err(JobError::Unavailable) => {}
        Err(error) => return Err(error.into()),
      }
    }
    Ok(signers)
  }

  fn take_job_pushes(&mut self, limit: u32, now: u64) -> JobResult<Vec<(Hex32, PushMessage)>> {
    if self.in_safe_mode() {
      return Err(JobError::Unavailable);
    }
    let candidates = {
      let mut statement = self.main.prepare(
        "SELECT j.id, j.account_id, j.deadline, d.device_key FROM jobs j
         JOIN devices d ON d.account_id = j.account_id AND d.state = 'active'
         JOIN push_subscriptions s ON s.device_key = d.device_key
         JOIN sealed_records sr ON sr.id = d.device_key AND sr.purpose = ?3
         LEFT JOIN job_push_attempts p ON p.job_id = j.id AND p.device_key = d.device_key
         WHERE j.outbound_device IS NULL AND j.deadline > ?1 AND j.state IN ('queued', 'leased')
           AND (
             (j.state = 'leased' AND p.sent_at IS NULL)
             OR (j.state = 'queued' AND j.next_push_at <= ?1
               AND (p.sent_at IS NULL OR p.sent_at + ?2 <= ?1))
           )
         ORDER BY coalesce(j.next_push_at, j.deadline), p.sent_at, j.id, d.device_key",
      )?;
      let mut rows = statement.query(params![now, PUSH_INTERVAL, PUSH])?;
      let mut candidates = Vec::<(Id, Id, u64, Id)>::new();
      while candidates.len() < limit as usize {
        let Some(row) = rows.next()? else { break };
        let (job, account, deadline, device) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        match self.check_job_scope(account, CounterKind::Account) {
          Ok(()) if self.device(&device, now)? == Device::Active => {
            candidates.push((job, account, deadline, device));
          }
          Ok(()) | Err(JobError::Unavailable) => {}
          Err(error) => return Err(error),
        }
      }
      candidates
    };
    let tx = self.main.transaction()?;
    let mut touched = BTreeSet::new();
    let mut pushes = Vec::with_capacity(candidates.len());
    for (job, account, deadline, device) in candidates {
      tx.execute(
        "INSERT INTO job_push_attempts VALUES (?1, ?2, ?3)
         ON CONFLICT (job_id, device_key) DO UPDATE SET sent_at = excluded.sent_at",
        params![job, device, now],
      )?;
      touched.insert(job);
      pushes.push((
        Hex32::from_bytes(&device),
        PushMessage::Job {
          job_id: Hex32::from_bytes(&job),
          account_id: Hex32::from_bytes(&account),
          deadline,
        },
      ));
    }
    for job in touched {
      // Unsent devices stay due now. Once reached, each device has its own
      // cooldown even when a lease release overwrites next_push_at.
      tx.execute(
        "UPDATE jobs SET next_push_at = (
           SELECT coalesce(min(coalesce(p.sent_at + ?2, ?3)), ?3)
           FROM devices d JOIN push_subscriptions s USING (device_key)
           JOIN sealed_records sr ON sr.id = d.device_key AND sr.purpose = ?4
           LEFT JOIN job_push_attempts p ON p.job_id = jobs.id AND p.device_key = d.device_key
           WHERE d.account_id = jobs.account_id AND d.state = 'active'
         ) WHERE id = ?1 AND state = 'queued'",
        params![job, PUSH_INTERVAL, now, PUSH],
      )?;
    }
    tx.commit()?;
    Ok(pushes)
  }
}
