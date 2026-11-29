use anyhow::Result;
use rime_api::{ErrorCode, Hex, PushProbeReservation, PushProbeStatus, PutPushProbe};
use rusqlite::{Connection, OptionalExtension as _, params};

use super::{Database, Device, Id, Rejection, enrollments};
use crate::kms::random;

const DELIVERY_WINDOW: u64 = 5 * 60;

impl Database {
  pub(crate) fn schedule_push_probe(
    &mut self,
    device: Id,
    request: PutPushProbe,
    now: u64,
  ) -> Result<PushProbeReservation> {
    self.require_probe_device(&device, now)?;
    if self.eligible_push_version(&device, now, true)?.is_none() {
      return Err(Rejection(ErrorCode::Conflict, None).into());
    }
    let account = enrollments::account(&self.main, &device)?;
    let send_at = now.saturating_add(u64::from(request.delay_minutes) * 60);
    let reservation = PushProbeReservation {
      reservation_id: reservation_id()?,
      variant: request.variant,
      reserved_at: now,
      send_at,
      expires_at: send_at.saturating_add(DELIVERY_WINDOW),
    };
    let tx = self.main.transaction()?;
    cancel(&tx, &device)?;
    tx.execute(
      "INSERT INTO push_probes (device_key, reservation_id, variant, reserved_at, send_at)
       VALUES (?1, ?2, ?3, ?4, ?5)",
      params![
        device,
        reservation.reservation_id,
        serde_json::to_string(&request.variant)?,
        now,
        send_at
      ],
    )?;
    tx.execute(
      "INSERT INTO push_deliveries VALUES ('probe', ?1, ?2, ?3, ?4, ?5)",
      params![
        account,
        tx.last_insert_rowid(),
        device,
        reservation.expires_at,
        send_at
      ],
    )?;
    tx.commit()?;
    Ok(reservation)
  }

  pub(crate) fn push_probe_status(&self, device: Id, now: u64) -> Result<PushProbeStatus> {
    self.require_probe_device(&device, now)?;
    let row = self
      .main
      .query_row(
        "SELECT p.reservation_id, p.variant, p.reserved_at, p.send_at, q.expires_at
     FROM push_probes p JOIN devices d USING (device_key) JOIN push_deliveries q
     ON q.kind = 'probe' AND q.account_id = d.account_id
       AND q.source = p.source AND q.device_key = p.device_key
       WHERE p.device_key = ?1 AND q.expires_at > ?2",
        params![device, now],
        |row| {
          Ok((
            row.get(0)?,
            row.get::<_, String>(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
          ))
        },
      )
      .optional()?;
    let Some((reservation_id, variant, reserved_at, send_at, expires_at)) = row else {
      return Ok(PushProbeStatus { reservation: None });
    };
    Ok(PushProbeStatus {
      reservation: Some(PushProbeReservation {
        reservation_id,
        variant: serde_json::from_str(&variant)?,
        reserved_at,
        send_at,
        expires_at,
      }),
    })
  }

  pub(crate) fn cancel_push_probe(&mut self, device: Id, now: u64) -> Result<()> {
    self.require_probe_device(&device, now)?;
    let tx = self.main.transaction()?;
    cancel(&tx, &device)?;
    tx.commit()?;
    Ok(())
  }

  fn require_probe_device(&self, key: &Id, now: u64) -> Result<()> {
    match self.device(key, now)? {
      Device::Active => Ok(()),
      Device::Unknown => Err(Rejection(ErrorCode::Unauthorized, None).into()),
      _ => Err(Rejection(ErrorCode::Forbidden, None).into()),
    }
  }
}

fn cancel(tx: &Connection, device: &Id) -> Result<()> {
  tx.execute(
    "DELETE FROM push_deliveries WHERE kind = 'probe' AND device_key = ?1
       AND account_id = (SELECT account_id FROM devices WHERE device_key = ?1)
       AND source = (SELECT source FROM push_probes WHERE device_key = ?1)",
    [device],
  )?;
  tx.execute("DELETE FROM push_probes WHERE device_key = ?1", [device])?;
  Ok(())
}

fn reservation_id() -> Result<String> {
  let mut bytes = random::<16>()?;
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = Hex::from_bytes(&bytes);
  let hex = hex.as_str();
  Ok(format!(
    "{}-{}-{}-{}-{}",
    &hex[..8],
    &hex[8..12],
    &hex[12..16],
    &hex[16..20],
    &hex[20..]
  ))
}
