use std::{collections::BTreeSet, sync::Arc};

use rusqlite::params;

use super::{Clock, Id, JobAccess, JobResult, Store};

#[derive(Clone, Copy)]
pub(crate) struct RelayLease {
  pub signer: Id,
  pub client: Id,
  pub outbound: bool,
  pub prepare_seconds: Option<u64>,
}

impl Store {
  pub(crate) async fn job_relay_lease(
    &self,
    access: JobAccess,
    clock: Arc<dyn Clock>,
  ) -> JobResult<RelayLease> {
    self
      .job_work(clock, move |db, now| {
        let (job, lease) = db.current_lease(&access, now)?;
        db.check_job_owner(&job, lease)?;
        db.check_job_authorization(&job, lease, now)?;
        Ok(RelayLease {
          signer: job.signer,
          client: job.client,
          outbound: job.outbound_device.is_some(),
          prepare_seconds: (job.shared && job.outbound_device.is_none()).then(|| {
            lease
              .expires_at
              .min(job.deadline)
              .saturating_sub(now)
              .saturating_sub(2)
              .min(8)
          }),
        })
      })
      .await
  }

  pub(crate) async fn session_relay_watches(&self) -> anyhow::Result<Vec<(Id, Id, Vec<String>)>> {
    self
      .run(|db| {
        let signers: BTreeSet<_> = db
          .relay_signers()?
          .into_iter()
          .map(|(_, key)| key)
          .collect();
        let mut statement = db.main.prepare(
          "SELECT signer_key, client_key, relays FROM job_client_sessions
         WHERE relays IS NOT NULL AND state <> 'blocked' ORDER BY signer_key, client_key",
        )?;
        let mut rows = statement.query([])?;
        let mut watches = Vec::new();
        while let Some(row) = rows.next()? {
          let signer: Id = row.get(0)?;
          if signers.contains(&signer) {
            watches.push((
              signer,
              row.get(1)?,
              serde_json::from_slice(&row.get::<_, Vec<u8>>(2)?)?,
            ));
          }
        }
        Ok(watches)
      })
      .await
  }

  pub(crate) async fn relay_watch_lifecycle(
    &self,
    preparations: Vec<JobAccess>,
    retired: Vec<(Id, Id, Vec<String>)>,
    clock: Arc<dyn Clock>,
  ) -> anyhow::Result<(BTreeSet<Id>, BTreeSet<Id>)> {
    self.run(move |db| {
      let now = clock.now();
      let mut live = BTreeSet::new();
      for access in preparations {
        if db.current_lease(&access, now).is_ok() {
          live.insert(access.lease.lease_id.to_bytes());
        }
      }
      let signers: BTreeSet<_> = db.relay_signers()?.into_iter().map(|(_, key)| key).collect();
      let mut publishing = BTreeSet::new();
      let mut pending = db.main.prepare(
        "SELECT EXISTS(SELECT 1 FROM job_outbox WHERE event_id = ?1 AND relay = ?2 AND expires_at > ?3)",
      )?;
      for (event, signer, relays) in retired {
        if signers.contains(&signer) {
          for relay in relays {
            if pending.query_row(params![event, relay, now], |row| row.get::<_, bool>(0))? {
              publishing.insert(event);
              break;
            }
          }
        }
      }
      Ok((live, publishing))
    }).await
  }
}
