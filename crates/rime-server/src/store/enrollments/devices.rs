use anyhow::Context as _;
use rime_api::{
  DeviceInfo, DeviceList, DeviceState, PairInfo, PairState, RevocationNotice, RevokeDeviceResponse,
  WebPushSubscription,
};
use rime_core::Zeroizing;

use super::super::{Tombstone, secrets};
use super::*;

use super::super::push::{PUSH, REVOKE_PUSH};

pub(super) fn purpose_version(db: &Connection, account: &Id, purpose: KeyPurpose) -> Result<i64> {
  Ok(
    db.query_row(
      "SELECT list_version FROM account_keys WHERE account_id = ?1 AND purpose = ?2",
      params![account, purpose_name(purpose)],
      |r| r.get(0),
    )
    .optional()?
    .unwrap_or_default(),
  )
}

impl Database {
  pub(super) fn expire_partial_devices(&mut self, now: u64) -> Result<()> {
    let marks = {
      let mut stmt = self.main.prepare(
        "SELECT e.account_id, e.recipient, e.pair_id FROM enrollments e
         JOIN devices d ON d.device_key = e.recipient
         WHERE e.kind = 'reshare' AND e.phase = 'active' AND d.state = 'enrolling'
         AND (
           e.interrupted_counterpart_expires_at <= ?1
           OR EXISTS (SELECT 1 FROM enrollments other WHERE other.recipient = e.recipient
             AND other.purpose <> e.purpose AND other.phase IN ('protocol', 'pending')
             AND other.expires_at <= ?1)
           OR (e.expires_at <= ?1 AND e.interrupted_counterpart_expires_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM enrollments other
             WHERE other.recipient = e.recipient AND other.phase <> 'closed' AND other.expires_at > ?1))
         )",
      )?;
      stmt
        .query_map([now], |row| {
          Ok(Tombstone {
            account: row.get(0)?,
            device: row.get(1)?,
            pair: Some(row.get(2)?),
            at: now,
          })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for mark in marks {
      // Closing the pair also clears any retained deadline. Until the mark
      // is applied, the next sweep can derive it again.
      self.revoke(mark)?;
    }
    Ok(())
  }

  pub(super) fn known_shares(&self, account: &Id, purpose: KeyPurpose) -> Result<Vec<[u8; 33]>> {
    let mut stmt = self.main.prepare(&format!(
      "{LOAD} WHERE account_id = ?1 AND purpose = ?2 AND
       (phase = 'active' OR revoked_share IS NOT NULL) ORDER BY pair_id LIMIT ?3",
    ))?;
    let mut shares = Vec::new();
    for row in stmt.query_map(
      params![account, purpose_name(purpose), MAX_KNOWN_SHARES + 1],
      Enrollment::row,
    )? {
      if let Some(info) = self.pair_info(&row?)? {
        shares.push(info.device_share.to_bytes());
      }
    }
    Ok(shares)
  }

  fn pair_info(&self, row: &Enrollment) -> Result<Option<PairInfo>> {
    let Some(pair) = row.pair else {
      return Ok(None);
    };
    let (state, share) = if row.phase == Phase::Active {
      // Extract the public verification point even while reapplying a tombstone.
      // No share leaves this path.
      let point = self.load_active_share(row)?.verifying_share(Role::Device)?;
      let revoked = self.pair_revoked(&row.account, &row.recipient, &pair)?;
      (
        if revoked {
          PairState::Revoked
        } else {
          PairState::Active
        },
        point,
      )
    } else {
      let Some(point) = self.main.query_row(
        "SELECT revoked_share FROM enrollments WHERE id = ?1",
        [row.id],
        |r| r.get::<_, Option<Vec<u8>>>(0),
      )?
      else {
        return Ok(None);
      };
      (PairState::Revoked, point.as_slice().try_into()?)
    };
    Ok(Some(PairInfo {
      pair_id: hex(pair),
      purpose: row.purpose,
      state,
      device_share: Hex33::from_bytes(&share),
    }))
  }

  pub(super) fn list_devices(&self, key: &Id, now: u64) -> Result<DeviceList> {
    let account = account(&self.main, key)?;
    let scopes = [
      Scope {
        subject: account,
        kind: CounterKind::DeviceList,
      },
      Scope {
        subject: account,
        kind: CounterKind::Ownership,
      },
    ];
    if self.scopes_closed(&scopes)? {
      return reject(ErrorCode::Unavailable);
    }
    let user = match key_for(&self.main, &account, KeyPurpose::User)? {
      Some(key) => key,
      None => self.main.query_row(
        "SELECT value FROM counters WHERE subject = ?1 AND kind = ?2",
        params![account, CounterKind::Ownership as i64],
        |r| r.get(0),
      )?,
    };
    let signer =
      key_for(&self.main, &account, KeyPurpose::Signer)?.context("active account has no B")?;
    let mut stmt = self.main.prepare(
      "SELECT device_key, name, created_at, state, revocation_at, kit_generation
       FROM devices WHERE account_id = ?1 ORDER BY device_key",
    )?;
    let mut devices = Vec::new();
    let mut rows = stmt.query([account])?;
    while let Some(row) = rows.next()? {
      let id: Id = row.get(0)?;
      let mut related = self.main.prepare(&format!("{LOAD}
        WHERE recipient = ?1 AND (phase = 'active' OR revoked_share IS NOT NULL) ORDER BY purpose, pair_id"))?;
      let mut pairs = Vec::new();
      for pair in related.query_map([id], Enrollment::row)? {
        pairs.extend(self.pair_info(&pair?)?);
      }
      let revoked_at = self.local_revoked_at(&id)?;
      let state = if revoked_at.is_some() {
        DeviceState::Revoked
      } else {
        match row.get_ref(3)?.as_str()? {
          "active" => DeviceState::Active,
          "revoked" => DeviceState::Revoked,
          "revocation_pending" => DeviceState::RevocationPending,
          _ => DeviceState::Enrolling,
        }
      };
      let kit_generation = row.get::<_, Option<u64>>(5)?;
      // Every enrollment of this kit has closed: it holds no slot (`kits::admit`) and is not being
      // added any more. A kit with a revoked pair stays, because the share ledger needs that pair.
      if kit_generation.is_some()
        && state == DeviceState::Enrolling
        && pairs.is_empty()
        && !kits::enrollment_open(&self.main, &id, now)?
      {
        continue;
      }
      devices.push(DeviceInfo {
        device_key: hex(id),
        name: row.get(1)?,
        created_at: row.get(2)?,
        kind: if kit_generation.is_some() {
          DeviceKind::RecoveryKit
        } else {
          DeviceKind::Browser
        },
        state,
        kit_generation,
        revocation_at: revoked_at.or(row.get(4)?),
        pairs,
      });
    }
    let current_kit_generation = devices
      .iter()
      .filter(|d| d.state == DeviceState::Active)
      .filter_map(|d| d.kit_generation)
      .max();
    Ok(DeviceList {
      repair_target_count: self.repair_target_count(account, now)?,
      account_id: hex(account),
      user_key: hex(user),
      signer_key: hex(signer),
      current_kit_generation,
      devices,
    })
  }

  pub(super) fn revoke_device(
    &mut self,
    key: Id,
    target: Id,
    now: u64,
  ) -> Result<RevokeDeviceResponse> {
    let account = account(&self.main, &key)?;
    let target_account: Option<Id> = self
      .main
      .query_row(
        "SELECT account_id FROM devices WHERE device_key = ?1",
        [target],
        |r| r.get(0),
      )
      .optional()?;
    match target_account {
      Some(other) if other == account => {}
      Some(_) => return reject(ErrorCode::Forbidden),
      None => return reject(ErrorCode::NotFound),
    }
    if key != target
      && kits::kind(&self.main, &target)? == DeviceKind::RecoveryKit
      && matches!(
        self.device(&target, now)?,
        Device::Active | Device::RevocationPending
      )
    {
      return self.schedule_kit_revocation(account, target, now);
    }
    self.revoke_by(
      Tombstone {
        account,
        device: target,
        pair: None,
        at: now,
      },
      Some(key),
    )?;
    let notice = self.revocation_notice(&target)?;
    Ok(RevokeDeviceResponse {
      state: DeviceState::Revoked,
      effective_at: notice.revoked_at,
      revoked_pairs: notice.revoked_pairs,
    })
  }

  fn local_revoked_at(&self, key: &Id) -> Result<Option<u64>> {
    Ok(
      self
        .local
        .query_row(
          "SELECT revoked_at FROM tombstones WHERE device_key = ?1 AND pair_id = X''",
          [key],
          |r| r.get(0),
        )
        .optional()?,
    )
  }

  pub(super) fn revocation_notice(&self, key: &Id) -> Result<RevocationNotice> {
    let account = account(&self.main, key)?;
    let at = self
      .local_revoked_at(key)?
      .context("revocation time absent")?;
    let mut stmt = self.main.prepare(
      "SELECT pair_id FROM enrollments WHERE recipient = ?1 AND pair_id IS NOT NULL ORDER BY pair_id",
    )?;
    let pairs = stmt
      .query_map([key], |r| r.get::<_, Id>(0).map(hex))?
      .collect::<rusqlite::Result<_>>()?;
    Ok(RevocationNotice {
      account_id: hex(account),
      device_key: hex(*key),
      revoked_pairs: pairs,
      revoked_at: at,
    })
  }

  pub(super) fn update_push(
    &mut self,
    key: &Id,
    subscription: Option<WebPushSubscription>,
  ) -> Result<Reply> {
    if subscription
      .as_ref()
      .is_some_and(|value| !valid_subscription(value))
    {
      return reject(ErrorCode::BadRequest);
    }
    let tx = self.main.transaction()?;
    if let Some(subscription) = subscription {
      let bytes = Zeroizing::new(serde_json::to_vec(&subscription)?);
      secrets::put(&tx, &self.keys, key, PUSH, &bytes)?;
      tx.execute(
        "INSERT INTO push_subscriptions VALUES (?1, 1)
         ON CONFLICT (device_key) DO UPDATE SET version = version + 1",
        [key],
      )?;
    } else {
      tx.execute(
        "DELETE FROM sealed_records WHERE id = ?1 AND purpose = ?2",
        params![key, PUSH],
      )?;
      // Keep the version so a delayed Gone from the previous subscription cannot affect a new one.
    }
    tx.commit()?;
    Ok(Reply::Empty)
  }

  pub(in crate::store) fn apply_enrollment_tombstone(
    &mut self,
    operation: &Id,
    mark: Tombstone,
  ) -> Result<()> {
    let revocation = self.prepare_revocation(mark, None)?;
    let tx = self.main.transaction()?;
    tx.execute(
      "INSERT INTO tombstones VALUES (?1, ?2, ?3, ?4, ?5)",
      params![
        operation,
        mark.account,
        mark.device,
        mark.pair.as_ref().map_or(&[] as &[u8], |id| id.as_slice()),
        mark.at
      ],
    )?;
    revocation.apply(&tx, true)?;
    let has_account: bool = tx.query_row(
      "SELECT EXISTS (SELECT 1 FROM accounts WHERE id = ?1)",
      [mark.account],
      |r| r.get(0),
    )?;
    if has_account {
      tx.execute(
        "INSERT INTO counters (subject, kind, version) VALUES (?1, ?2, 1)
         ON CONFLICT (subject, kind) DO UPDATE SET version = version + 1",
        params![mark.account, CounterKind::DeviceList as i64],
      )?;
    }
    super::super::record_commit(&tx, operation)?;
    tx.commit()?;
    self.finish_revocation(&revocation)
  }

  pub(in crate::store) fn prepare_revocation(
    &self,
    mark: Tombstone,
    replacement: Option<&Id>,
  ) -> Result<Revocation> {
    let rows = self.affected_enrollments(&mark, replacement)?;
    let mut affected = Vec::with_capacity(rows.len());
    for row in rows {
      let public_share = if row.phase == Phase::Active {
        Some(
          self
            .load_active_share(&row)?
            .verifying_share(Role::Device)?,
        )
      } else {
        None
      };
      affected.push((row.id, row.purpose, public_share));
    }
    let snapshot = if mark.pair.is_none() {
      self.push_snapshot(&mark.device)?
    } else {
      None
    };
    Ok(Revocation {
      mark,
      affected,
      snapshot,
    })
  }

  pub(in crate::store) fn finish_revocation(&mut self, revocation: &Revocation) -> Result<()> {
    for (id, _, _) in &revocation.affected {
      self.enrollment_rounds.remove(id);
    }
    self.prune_nonces()
  }

  fn affected_enrollments(
    &self,
    mark: &Tombstone,
    replacement: Option<&Id>,
  ) -> Result<Vec<Enrollment>> {
    let query = format!(
      "{LOAD} WHERE account_id = ?1 AND phase <> 'closed' AND (
      (recipient = ?2 AND (?3 IS NULL OR pair_id = ?3)) OR
      (initiator = ?2 AND phase IN ('protocol', 'pending') AND source_pair IS NOT NULL
        AND (?3 IS NULL OR source_pair = ?3) AND (?4 IS NULL OR recipient <> ?4)))"
    );
    let mut stmt = self.main.prepare(&query)?;
    Ok(
      stmt
        .query_map(
          params![mark.account, mark.device, mark.pair, replacement],
          Enrollment::row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?,
    )
  }

  fn push_snapshot(&self, key: &Id) -> Result<Option<(u64, Vec<u8>)>> {
    let Some(subscription_version) = super::super::push::subscription_version(&self.main, key)?
    else {
      return Ok(None);
    };
    let bytes = secrets::get(&self.main, &self.keys, key, PUSH)?;
    let _: WebPushSubscription = serde_json::from_slice(&bytes)?;
    let envelope = secrets::seal(&self.keys, key, REVOKE_PUSH, &bytes)?;
    Ok(Some((subscription_version, envelope)))
  }
}

pub(in crate::store) struct Revocation {
  pub(in crate::store) mark: Tombstone,
  affected: Vec<(Id, KeyPurpose, Option<[u8; 33]>)>,
  snapshot: Option<(u64, Vec<u8>)>,
}

impl Revocation {
  pub(in crate::store) fn apply(&self, tx: &Connection, release: bool) -> Result<()> {
    let mark = self.mark;
    let mut changed = [false; 2];
    for (id, purpose, point) in &self.affected {
      if let Some(point) = point {
        tx.execute(
          "UPDATE enrollments SET revoked_share = ?2 WHERE id = ?1",
          params![id, point.as_slice()],
        )?;
        changed[usize::from(*purpose == KeyPurpose::Signer)] = true;
      }
      close(tx, id)?;
    }
    for (changed, purpose) in changed
      .into_iter()
      .zip([KeyPurpose::User, KeyPurpose::Signer])
    {
      if changed {
        tx.execute(
          "UPDATE account_keys SET list_version = list_version + 1 WHERE account_id = ?1 AND purpose = ?2",
          params![mark.account, purpose_name(purpose)],
        )?;
      }
    }
    if release && changed[0] {
      release_user_key(tx, &mark.account)?;
    }
    super::super::jobs::revoke_leases(tx, mark)?;
    if mark.pair.is_none() {
      if let Some((version, envelope)) = &self.snapshot {
        secrets::put_envelope(tx, &mark.device, REVOKE_PUSH, envelope)?;
        tx.execute(
          "INSERT INTO revocation_push VALUES (?1, ?2) ON CONFLICT (device_key) DO NOTHING",
          params![mark.device, version],
        )?;
      }
      tx.execute(
        "DELETE FROM sealed_records WHERE id = ?1 AND purpose = ?2",
        params![mark.device, PUSH],
      )?;
      let was_member: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM devices WHERE device_key = ?1 AND state IN ('active', 'revocation_pending'))",
        [mark.device], |r| r.get(0),
      )?;
      tx.execute(
        "UPDATE devices SET state = 'revoked', revocation_at = ?3
         WHERE account_id = ?1 AND device_key = ?2 AND state <> 'revoked'",
        params![mark.account, mark.device, mark.at],
      )?;
      if release && was_member {
        tx.execute(
          "INSERT INTO counters (subject, kind, version) VALUES (?1, ?2, 1)
           ON CONFLICT (subject, kind) DO UPDATE SET version = version + 1",
          params![mark.account, CounterKind::Membership as i64],
        )?;
        kits::devices_changed(tx, &mark.account, mark.at)?;
      }
    }
    Ok(())
  }
}

fn release_user_key(db: &Connection, account: &Id) -> Result<()> {
  let released: Option<Id> = db
    .query_row(
      "DELETE FROM account_keys WHERE account_id = ?1 AND purpose = 'user'
     AND NOT EXISTS (
       SELECT 1 FROM enrollments WHERE account_id = ?1 AND purpose = 'user' AND phase = 'active'
     ) RETURNING public_key",
      [account],
      |row| row.get(0),
    )
    .optional()?;
  if let Some(group) = released {
    db.execute(
      "INSERT INTO counters (subject, kind, version, value) VALUES (?1, ?2, 1, ?3)
       ON CONFLICT (subject, kind) DO UPDATE SET version = version + 1, value = excluded.value",
      params![account, CounterKind::Ownership as i64, group],
    )?;
  }
  Ok(())
}

fn valid_subscription(value: &WebPushSubscription) -> bool {
  let endpoint = url::Url::parse(&value.endpoint);
  value.endpoint.len() <= 2048
    && endpoint.is_ok_and(|url| {
      url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
    })
    && URL_SAFE_NO_PAD
      .decode(value.keys.auth.as_str())
      .is_ok_and(|bytes| bytes.len() == 16)
    && URL_SAFE_NO_PAD
      .decode(value.keys.p256dh.as_str())
      .is_ok_and(|bytes| {
        bytes.len() == 65 && bytes[0] == 4 && p256::PublicKey::from_sec1_bytes(&bytes).is_ok()
      })
}
