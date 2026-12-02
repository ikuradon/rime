use anyhow::{Result, ensure};
use rime_api::{Hex32, PushMessage, WebPushSubscription};
use rusqlite::{Connection, OptionalExtension as _, Row, params};

use super::{CounterKind, Database, Device, Id, Scope, Store, enrollments, secrets};
use crate::ports::PushTarget;

pub(super) const PUSH: &str = "device-push";
pub(super) const REVOKE_PUSH: &str = "device-revoke-push";
const REPAIR_PUSH: &str = "log-repair-start-push";
const RETENTION: u64 = 24 * 3600;
const RETRY: u64 = 30;
const BATCH: u32 = 16;

pub(crate) enum PushGuard {
  Job(Id, bool),
  Probe(String),
  Sync(Id),
}

#[derive(Clone, Debug)]
pub(crate) struct PushDelivery {
  // For a revocation the device key identifies the source; for account-wide
  // events the source ID is the devices_changed ID or sync sequence.
  kind: String,
  account: Id,
  source: u64,
  device: Id,
  expires: u64,
}

impl PushDelivery {
  fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
    Ok(Self {
      kind: row.get(0)?,
      account: row.get(1)?,
      source: row.get(2)?,
      device: row.get(3)?,
      expires: row.get(4)?,
    })
  }

  pub(crate) fn expires(&self) -> u64 {
    self.expires
  }

  fn finish(&self, tx: &Connection) -> Result<()> {
    tx.execute(
      "DELETE FROM push_deliveries
       WHERE kind = ?1 AND account_id = ?2 AND source = ?3 AND device_key = ?4",
      params![self.kind, self.account, self.source, self.device],
    )?;
    let has_pending = tx.query_row(
      "SELECT EXISTS (SELECT 1 FROM push_deliveries
       WHERE kind = ?1 AND account_id = ?2 AND source = ?3
         AND (?1 <> 'revocation' OR device_key = ?4))",
      params![self.kind, self.account, self.source, self.device],
      |row| row.get::<_, bool>(0),
    )?;
    if !has_pending {
      self.delete_source(tx)?;
    }
    Ok(())
  }

  fn delete_source(&self, tx: &Connection) -> Result<()> {
    match self.kind.as_str() {
      "revocation" => {
        tx.execute(
          "DELETE FROM revocation_push WHERE device_key = ?1",
          [self.device],
        )?;
        tx.execute(
          "DELETE FROM sealed_records WHERE id = ?1 AND purpose = ?2",
          params![self.device, REVOKE_PUSH],
        )?;
      }
      "devices" => {
        tx.execute(
          "DELETE FROM sealed_records WHERE purpose = ?2
           AND id IN (SELECT snapshot_id FROM repair_push_snapshots WHERE source = ?1)",
          params![self.source, REPAIR_PUSH],
        )?;
        tx.execute(
          "DELETE FROM devices_changed WHERE id = ?1 AND account_id = ?2",
          params![self.source, self.account],
        )?;
      }
      "sync" => {
        tx.execute(
          "DELETE FROM sync_push_outbox WHERE account_id = ?1 AND seq = ?2",
          params![self.account, self.source],
        )?;
      }
      "probe" => {
        tx.execute("DELETE FROM push_probes WHERE source = ?1", [self.source])?;
      }
      _ => anyhow::bail!("invalid push source"),
    }
    Ok(())
  }
}

impl Store {
  #[cfg(test)]
  pub(crate) async fn queue_test_repair_start(&self, account: Id, now: u64) -> Result<()> {
    self
      .run(move |db| {
        let snapshots = db.repair_push_snapshots(account, now)?;
        let tx = db.main.transaction()?;
        queue_repair_start(&tx, account, 2, now, &snapshots)?;
        tx.commit()?;
        Ok(())
      })
      .await
  }

  pub(crate) async fn push_subscription(
    &self,
    key: Id,
    now: u64,
    active_only: bool,
  ) -> Result<Option<(u64, WebPushSubscription)>> {
    self
      .run(move |db| {
        let Some(version) = db.eligible_push_version(&key, now, active_only)? else {
          return Ok(None);
        };
        let bytes = secrets::get(&db.main, &db.keys, &key, PUSH)?;
        Ok(Some((version, serde_json::from_slice(&bytes)?)))
      })
      .await
  }

  /// Hand off the POST inside the writer job that checks the live subscription.
  /// The callback queues a request synchronously and does no network I/O.
  pub(crate) async fn start_device_push<T: Send + 'static>(
    &self,
    key: Id,
    version: u64,
    active_only: bool,
    guard: Option<PushGuard>,
    clock: std::sync::Arc<dyn super::Clock>,
    start: impl FnOnce(u64) -> Option<T> + Send + 'static,
  ) -> Result<Option<T>> {
    self
      .run(move |db| {
        let now = clock.now();
        if let Some(PushGuard::Sync(account)) = guard {
          db.check_sync_push(account)?;
        }
        let Some(current) = db.eligible_push_version(&key, now, active_only)? else {
          return Ok(None);
        };
        ensure!(current == version, "push subscription changed before POST");
        let ready = match &guard {
          Some(PushGuard::Job(job, approval)) => {
            db.check_job_push(*job, key, version, *approval, now)?
          }
          Some(PushGuard::Probe(id)) => db.main.query_row(
            "SELECT EXISTS (SELECT 1 FROM push_probes
             WHERE device_key = ?1 AND reservation_id = ?2)",
            params![key, id],
            |row| row.get(0),
          )?,
          Some(PushGuard::Sync(_)) | None => true,
        };
        if !ready {
          return Ok(None);
        }
        let started = start(now);
        if let (Some(_), Some(PushGuard::Job(job, _)), Some(metrics)) =
          (&started, guard, crate::observability::metrics())
        {
          metrics.push_started(job, std::time::Instant::now());
        }
        Ok(started)
      })
      .await
  }

  pub(crate) async fn clear_gone_push(&self, key: Id, version: u64) -> Result<()> {
    self
      .run(move |db| {
        ensure!(!db.in_safe_mode(), "push unavailable during restore");
        db.main.execute(
          "DELETE FROM sealed_records WHERE id = ?1 AND purpose = ?2
           AND EXISTS (SELECT 1 FROM push_subscriptions WHERE device_key = ?1 AND version = ?3)",
          params![key, PUSH, version],
        )?;
        Ok(())
      })
      .await
  }

  pub(crate) async fn due_push(&self, now: u64, probes: bool) -> Result<Vec<PushDelivery>> {
    self.run(move |db| db.due_push(now, probes)).await
  }

  pub(crate) async fn push_payload(
    &self,
    delivery: PushDelivery,
  ) -> Result<Option<(PushTarget, PushMessage)>> {
    self
      .run(move |db| {
        ensure!(!db.in_safe_mode(), "push unavailable during restore");
        let account = Hex32::from_bytes(&delivery.account);
        let device = Hex32::from_bytes(&delivery.device);
        let target = PushTarget::Device(device.clone());
        match delivery.kind.as_str() {
          "revocation" => {
            let version = db.main.query_row(
              "SELECT version FROM revocation_push WHERE device_key = ?1",
              [delivery.device],
              |row| row.get(0),
            )?;
            let bytes = secrets::get(&db.main, &db.keys, &delivery.device, REVOKE_PUSH)?;
            Ok(Some((
              PushTarget::Snapshot {
                device_key: device.clone(),
                subscription_version: version,
                subscription: serde_json::from_slice(&bytes)?,
              },
              PushMessage::Revoked {
                account_id: account,
                device_key: device,
              },
            )))
          }
          "devices" => {
            let count = db.main.query_row(
              "SELECT repair_target_count FROM devices_changed WHERE account_id = ?1 AND id = ?2",
              params![delivery.account, delivery.source],
              |row| row.get::<_, Option<u64>>(0),
            )?;
            let target = if count.is_some() {
              db.check_repair_scopes(delivery.account)?;
              let (version, snapshot_id): (u64, Id) = db.main.query_row(
                "SELECT version, snapshot_id FROM repair_push_snapshots WHERE source = ?1 AND device_key = ?2",
                params![delivery.source, delivery.device],
                |row| Ok((row.get(0)?, row.get(1)?)),
              )?;
              let bytes = secrets::get(&db.main, &db.keys, &snapshot_id, REPAIR_PUSH)?;
              PushTarget::Snapshot {
                device_key: device,
                subscription_version: version,
                subscription: serde_json::from_slice(&bytes)?,
              }
            } else {
              target
            };
            Ok(Some((target, PushMessage::DevicesChanged {
              account_id: account,
              repair_target_count: count,
            })))
          }
          "sync" => {
            db.check_sync_push(delivery.account)?;
            let message: Vec<u8> = db.main.query_row(
              "SELECT message FROM sync_push_outbox WHERE account_id = ?1 AND seq = ?2",
              params![delivery.account, delivery.source],
              |row| row.get(0),
            )?;
            Ok(Some((target, serde_json::from_slice(&message)?)))
          }
          "probe" => {
            let row = db
              .main
              .query_row(
                "SELECT reservation_id, variant FROM push_probes WHERE source = ?1",
                [delivery.source],
                |row| Ok((row.get(0)?, row.get::<_, String>(1)?)),
              )
              .optional()?;
            let Some((reservation_id, variant)) = row else {
              return Ok(None);
            };
            Ok(Some((
              target,
              PushMessage::NotificationProbe {
                reservation_id,
                variant: serde_json::from_str(&variant)?,
              },
            )))
          }
          _ => anyhow::bail!("invalid push source"),
        }
      })
      .await
  }

  pub(crate) async fn finish_push(&self, delivery: PushDelivery) -> Result<()> {
    self
      .run(move |db| {
        ensure!(!db.in_safe_mode(), "push unavailable during restore");
        let tx = db.main.transaction()?;
        delivery.finish(&tx)?;
        tx.commit()?;
        Ok(())
      })
      .await
  }
}

pub(super) fn subscription_version(main: &Connection, key: &Id) -> Result<Option<u64>> {
  Ok(
    main
      .query_row(
        "SELECT version FROM push_subscriptions WHERE device_key = ?1
     AND EXISTS (SELECT 1 FROM sealed_records WHERE id = ?1 AND purpose = ?2)",
        params![key, PUSH],
        |row| row.get(0),
      )
      .optional()?,
  )
}

impl Database {
  fn check_sync_push(&self, account: Id) -> Result<()> {
    ensure!(
      !self.repair_publish_pending(account)?
        && !self.scopes_closed(&[Scope {
          subject: account,
          kind: CounterKind::LogHead,
        }])?,
      "push log is unavailable"
    );
    Ok(())
  }

  pub(super) fn repair_push_snapshots(
    &self,
    account: Id,
    now: u64,
  ) -> Result<Vec<RepairPushSnapshot>> {
    let mut stmt = self.main.prepare(
      "SELECT d.device_key, s.version FROM devices d JOIN push_subscriptions s USING (device_key)
       JOIN sealed_records r ON r.id = d.device_key AND r.purpose = ?2
       WHERE d.account_id = ?1 AND d.state IN ('active', 'revocation_pending')",
    )?;
    let mut snapshots = Vec::new();
    for row in stmt.query_map(params![account, PUSH], |row| {
      Ok((row.get::<_, Id>(0)?, row.get::<_, u64>(1)?))
    })? {
      let (key, version) = row?;
      if matches!(
        self.device(&key, now)?,
        Device::Active | Device::RevocationPending
      ) {
        let body = secrets::get(&self.main, &self.keys, &key, PUSH)?;
        let id = super::random()?;
        snapshots.push(RepairPushSnapshot {
          device: key,
          version,
          id,
          envelope: secrets::seal(&self.keys, &id, REPAIR_PUSH, &body)?,
        });
      }
    }
    Ok(snapshots)
  }
}

pub(super) struct RepairPushSnapshot {
  device: Id,
  version: u64,
  id: Id,
  envelope: Vec<u8>,
}

pub(super) fn queue_repair_start(
  tx: &Connection,
  account: Id,
  count: u64,
  now: u64,
  snapshots: &[RepairPushSnapshot],
) -> Result<()> {
  if snapshots.is_empty() {
    return Ok(());
  }
  let source: u64 = tx.query_row(
    "INSERT INTO devices_changed (account_id, created_at, repair_target_count)
     VALUES (?1, ?2, ?3) RETURNING id",
    params![account, now, count],
    |row| row.get(0),
  )?;
  for RepairPushSnapshot {
    device,
    version,
    id,
    envelope,
  } in snapshots
  {
    secrets::put_envelope(tx, id, REPAIR_PUSH, envelope)?;
    tx.execute(
      "INSERT INTO repair_push_snapshots VALUES (?1, ?2, ?3, ?4)",
      params![source, device, version, id],
    )?;
    tx.execute(
      "INSERT INTO push_deliveries VALUES ('devices', ?1, ?2, ?3, ?4, ?5)",
      params![account, source, device, now.saturating_add(RETENTION), now],
    )?;
  }
  Ok(())
}

impl Database {
  pub(super) fn eligible_push_version(
    &self,
    key: &Id,
    now: u64,
    active_only: bool,
  ) -> Result<Option<u64>> {
    ensure!(!self.in_safe_mode(), "push unavailable during restore");
    let device = self.device(key, now)?;
    if matches!(
      device,
      Device::Revoked | Device::Unknown | Device::RepairBrowser { .. }
    ) || active_only && device != Device::Active
    {
      return Ok(None);
    }
    let account = enrollments::account(&self.main, key)?;
    ensure!(
      !self.scopes_closed(&[Scope {
        subject: account,
        kind: CounterKind::Account,
      }])?,
      "push account is isolated"
    );
    subscription_version(&self.main, key)
  }

  pub(super) fn enrollment_push_recipient(
    &self,
    actor: Id,
    enrollment: Id,
    cancel: bool,
  ) -> Result<Option<Id>> {
    Ok(
      self
        .main
        .query_row(
          "SELECT CASE WHEN initiator = ?1 THEN recipient ELSE initiator END
       FROM enrollments WHERE id = ?2 AND kind = 'reshare'
         AND (initiator = ?1 OR recipient = ?1) AND initiator <> recipient
         AND (phase = 'protocol' OR (?3 AND phase = 'pending'))",
          params![actor, enrollment, cancel],
          |row| row.get(0),
        )
        .optional()?,
    )
  }

  fn due_push(&mut self, now: u64, probes: bool) -> Result<Vec<PushDelivery>> {
    if self.in_safe_mode() {
      return Ok(Vec::new());
    }
    let tx = self.main.transaction()?;
    seed_deliveries(&tx, now)?;
    let due = tx
      .prepare(
        "SELECT kind, account_id, source, device_key, expires_at FROM push_deliveries
       WHERE next_attempt_at <= ?1 AND (?3 OR kind <> 'probe' OR expires_at <= ?1)
       ORDER BY next_attempt_at, kind, account_id, source, device_key LIMIT ?2",
      )?
      .query_map(params![now, BATCH, probes], PushDelivery::read)?
      .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut pending = Vec::new();
    for delivery in due {
      if delivery.expires <= now {
        delivery.finish(&tx)?;
      } else {
        tx.execute(
          "UPDATE push_deliveries SET next_attempt_at = ?5
           WHERE kind = ?1 AND account_id = ?2 AND source = ?3 AND device_key = ?4",
          params![
            delivery.kind,
            delivery.account,
            delivery.source,
            delivery.device,
            delivery.expires.min(now.saturating_add(RETRY))
          ],
        )?;
        pending.push(delivery);
      }
    }
    tx.commit()?;
    Ok(pending)
  }
}

fn seed_deliveries(tx: &Connection, now: u64) -> Result<()> {
  let sources = tx
    .prepare(
      "SELECT p.kind, p.account_id, p.source, coalesce(p.device_key, zeroblob(32)),
            coalesce(p.created_at, 0) + ?1
     FROM push_sources p WHERE NOT EXISTS (
       SELECT 1 FROM push_deliveries q WHERE q.kind = p.kind AND q.account_id = p.account_id
         AND q.source = p.source AND (p.device_key IS NULL OR q.device_key = p.device_key)
     ) ORDER BY p.created_at, p.kind, p.account_id, p.source, p.device_key LIMIT ?2",
    )?
    .query_map(params![RETENTION, BATCH], PushDelivery::read)?
    .collect::<rusqlite::Result<Vec<_>>>()?;
  for source in sources {
    let count = if source.expires <= now {
      0
    } else if source.kind == "revocation" {
      tx.execute(
        "INSERT INTO push_deliveries VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
          source.kind,
          source.account,
          source.source,
          source.device,
          source.expires,
          now
        ],
      )?
    } else {
      tx.execute(
        "INSERT INTO push_deliveries
         SELECT ?1, ?2, ?3, d.device_key, ?4, ?5 FROM devices d
         JOIN push_subscriptions s USING (device_key)
         JOIN sealed_records r ON r.id = d.device_key AND r.purpose = ?6
         WHERE d.account_id = ?2 AND d.state = 'active' AND d.kit_generation IS NULL",
        params![
          source.kind,
          source.account,
          source.source,
          source.expires,
          now,
          PUSH
        ],
      )?
    };
    if count == 0 {
      source.delete_source(tx)?;
    }
  }
  Ok(())
}
