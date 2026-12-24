use std::{collections::BTreeSet, sync::Arc};

use rime_api::{Hex32, Nip46Request, PushMessage};
use rusqlite::{Connection, OptionalExtension as _, params};
use tokio::sync::Notify;

use super::{Clock, CounterKind, Database, Device, Id, IncomingJob, JobError, JobResult, Store};
use crate::store::push::PUSH;

const PUSH_INTERVAL: u64 = 15;
pub(super) const JOB_LIFETIME: u64 = 120;

/// How often one wait (one fence) can be announced again because an attempt on it ended unfinished.
const APPROVAL_REPEATS: u32 = 5;

/// SQL for whether the sender of job `j` is connected to its signer.
macro_rules! connected {
  () => {
    "EXISTS (SELECT 1 FROM job_client_sessions c WHERE c.signer_key = j.signer_key
       AND c.client_key = j.client_key AND c.state = 'known')"
  };
}

/// SQL for the line in which the device lets job `j` wait: its app, or zeros for
/// every sender that is not connected. Otherwise a stranger with many keys would
/// get as many turns as many apps.
macro_rules! lane {
  () => {
    concat!("iif(", connected!(), ", j.client_key, zeroblob(32))")
  };
}

/// Wakes the device again whose attempt on a waiting approval ended unfinished.
///
/// Call this before clearing such a lease. A device takes a lease on a job with
/// a recorded wait to carry out a saved press, or to ask again after permissions
/// were narrowed. Nobody else would finish either, so only that device is woken.
/// Asking again records the wait under a new fence and starts a new count.
/// After a restart `now` is 0: a notice that is still stored then keeps its time.
pub(super) fn repeat_approval_push(tx: &Connection, job: Id, now: u64) -> rusqlite::Result<()> {
  let device = tx
    .query_row(
      "SELECT device_key FROM jobs WHERE id = ?1 AND state = 'leased'",
      [job],
      |row| row.get(0),
    )
    .optional()?;
  device.map_or(Ok(()), |device| {
    retry_refused_claim(tx, job, device, now, now)
  })
}

/// Wakes a device again whose claim on a waiting approval found the ECDH budget spent.
///
/// Such a claim takes no lease, so no end of a lease would wake the device.
/// `room_at` is when the budget has room again. [`repeat_approval_push`] follows
/// the same rule. A notice that still waits for its time stays as it is, so an
/// open page that keeps asking uses up nothing. One that is due may already be
/// on its way: one at least 15 seconds from now takes its place, which the end
/// of that delivery leaves alone. Nothing changes if that is too late.
pub(super) fn retry_refused_claim(
  tx: &Connection,
  job: Id,
  device: Id,
  room_at: u64,
  now: u64,
) -> rusqlite::Result<()> {
  let queued = tx.execute(
    "INSERT OR REPLACE INTO job_approval_pushes
     SELECT w.job_id, s.device_key, s.version,
       max(?3, iif(p.job_id IS NULL, coalesce(w.pushed_at, w.started_at), ?4) + ?5) AS due
     FROM job_approval_waits w JOIN jobs j ON j.id = w.job_id
     JOIN push_subscriptions s ON s.device_key = ?2
     LEFT JOIN job_approval_pushes p
       ON p.job_id = w.job_id AND p.device_key = s.device_key AND p.version = s.version
     WHERE w.job_id = ?1 AND w.repeats < ?6 AND coalesce(p.next_attempt_at, 0) <= ?4
       AND due < j.deadline",
    params![job, device, room_at, now, PUSH_INTERVAL, APPROVAL_REPEATS],
  )?;
  if queued == 1 {
    tx.execute(
      "UPDATE job_approval_waits SET repeats = repeats + 1 WHERE job_id = ?1",
      [job],
    )?;
  }
  Ok(())
}

/// Tells the NIP-46 loops that the writer committed new work for them.
///
/// Notify only after the commit. A wake during a batch is kept and starts one
/// more batch, and several wakes count as one. The loops also run every second,
/// so work without a wake is late but not lost.
#[derive(Default)]
pub(crate) struct JobWakes {
  pub pushes: Notify,
  pub answers: Notify,
}

pub(crate) struct ApprovalPush {
  pub job: Id,
  pub account: Id,
  pub device: Id,
  pub version: u64,
  pub deadline: u64,
  due: u64,
  pub lane: Id,
}

impl Store {
  pub(crate) async fn due_approval_pushes(&self, now: u64) -> anyhow::Result<Vec<ApprovalPush>> {
    self
      .run(move |db| {
        if db.in_safe_mode() {
          return Ok(Vec::new());
        }
        let mut statement = db.main.prepare(concat!(
          "SELECT j.id, j.account_id, p.device_key, p.version, j.deadline, p.next_attempt_at, ",
          lane!(),
          " FROM job_approval_pushes p JOIN jobs j ON j.id = p.job_id
         WHERE p.next_attempt_at <= ?1 AND j.deadline > ?1
           AND NOT (j.state = 'leased' AND j.device_key = p.device_key)
         ORDER BY p.next_attempt_at, j.id, p.device_key LIMIT 16",
        ))?;
        Ok(
          statement
            .query_map([now], |row| {
              Ok(ApprovalPush {
                job: row.get(0)?,
                account: row.get(1)?,
                device: row.get(2)?,
                version: row.get(3)?,
                deadline: row.get(4)?,
                due: row.get(5)?,
                lane: row.get(6)?,
              })
            })?
            .collect::<rusqlite::Result<_>>()?,
        )
      })
      .await
  }

  pub(crate) async fn finish_approval_push(
    &self,
    work: ApprovalPush,
    retry_at: Option<u64>,
    now: u64,
  ) -> anyhow::Result<()> {
    self.run(move |db| {
      let tx = db.main.transaction()?;
      // A row with another time was queued while this one was on its way.
      if let Some(retry_at) = retry_at {
        tx.execute(
          "UPDATE job_approval_pushes SET next_attempt_at = ?5 WHERE job_id = ?1 AND device_key = ?2 AND version = ?3 AND next_attempt_at = ?4",
          params![work.job, work.device, work.version, work.due, retry_at],
        )?;
      } else {
        tx.execute(
          "DELETE FROM job_approval_pushes WHERE job_id = ?1 AND device_key = ?2 AND version = ?3 AND next_attempt_at = ?4",
          params![work.job, work.device, work.version, work.due],
        )?;
        tx.execute(
          "UPDATE job_approval_waits SET pushed_at = ?2 WHERE job_id = ?1",
          params![work.job, now],
        )?;
      }
      Ok(tx.commit()?)
    }).await
  }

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
  pub(in crate::store) fn check_job_push(
    &self,
    id: Id,
    device: Id,
    version: u64,
    approval: bool,
    now: u64,
  ) -> anyhow::Result<bool> {
    let account = self
      .main
      .query_row(
        "SELECT account_id FROM jobs WHERE id = ?1 AND shared AND outbound_device IS NULL",
        [id],
        |row| row.get::<_, Id>(0),
      )
      .optional()?;
    let Some(account) = account else {
      return Ok(!approval);
    };
    let job = super::JobRow::load(&self.main, id, account)?;
    if job.closed(now)
      || self.check_job_journal(&job).is_err()
      || self
        .check_job_scope(job.account, CounterKind::Account)
        .is_err()
      || self.check_job_signer(job.account, job.signer).is_err()
    {
      return Ok(false);
    }
    if !approval {
      return Ok(job.approval_fence.is_none());
    }
    let eligible = self.main.query_row(
      "SELECT EXISTS(SELECT 1 FROM job_approval_pushes WHERE job_id = ?1 AND device_key = ?2 AND version = ?3)",
      params![id, device, version], |row| row.get::<_, bool>(0),
    )?;
    if !eligible || job.approval_fence.is_none() {
      return Ok(false);
    }
    for purpose in ["user", "signer"] {
      let pair = match self.active_job_pair(job.account, device, purpose, now) {
        Ok(pair) => pair,
        Err(JobError::Forbidden | JobError::NotFound) => return Ok(false),
        Err(error) => return Err(error.into()),
      };
      if self
        .check_job_pair(&job, device, pair, purpose == "user", now)
        .is_err()
      {
        return Ok(false);
      }
    }
    Ok(true)
  }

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
      // Pushes can overtake each other. A sender that is not connected gets them one request at a
      // time, so a device never judges what an app sent right after its `connect` before that. One
      // that waits for the user has been judged and holds back nothing.
      // The search for an older request must read the open jobs only, not two days of closed ones, so
      // it names the partial index. That one applies only if all three of its states are listed.
      let mut statement = self.main.prepare(concat!(
        "SELECT j.id, j.account_id, j.deadline, d.device_key, ",
        lane!(),
        " FROM jobs j
         JOIN devices d ON d.account_id = j.account_id AND d.state = 'active'
         JOIN push_subscriptions s ON s.device_key = d.device_key
         JOIN sealed_records sr ON sr.id = d.device_key AND sr.purpose = ?3
         LEFT JOIN job_push_attempts p ON p.job_id = j.id AND p.device_key = d.device_key
         WHERE j.outbound_device IS NULL AND j.deadline > ?1 AND j.state IN ('queued', 'leased')
           AND j.approval_deadline IS NULL
           AND (
             (j.state = 'leased' AND p.sent_at IS NULL)
             OR (j.state = 'queued' AND j.next_push_at <= ?1
               AND (p.sent_at IS NULL OR p.sent_at + ?2 <= ?1))
           )
           AND (",
        connected!(),
        " OR NOT EXISTS (
             SELECT 1 FROM jobs o INDEXED BY jobs_deadline
             WHERE o.signer_key = j.signer_key AND o.client_key = j.client_key AND o.rowid < j.rowid
               AND o.outbound_device IS NULL AND o.deadline > ?1
               AND o.state IN ('queued', 'leased', 'awaiting_approval') AND o.state <> 'awaiting_approval'
           ))
         ORDER BY coalesce(j.next_push_at, j.deadline), p.sent_at, j.id, d.device_key",
      ))?;
      let mut rows = statement.query(params![now, PUSH_INTERVAL, PUSH])?;
      let mut candidates = Vec::<(Id, Id, u64, Id, Id)>::new();
      while candidates.len() < limit as usize {
        let Some(row) = rows.next()? else { break };
        let (job, account, deadline) = (row.get(0)?, row.get(1)?, row.get(2)?);
        let (device, lane) = (row.get(3)?, row.get(4)?);
        match self.check_job_scope(account, CounterKind::Account) {
          Ok(()) if self.device(&device, now)? == Device::Active => {
            candidates.push((job, account, deadline, device, lane));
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
    for (job, account, deadline, device, lane) in candidates {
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
          lane: Some(Hex32::from_bytes(&lane)),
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
