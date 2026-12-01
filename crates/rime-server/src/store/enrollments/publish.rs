use anyhow::{Result, ensure};
use rime_api::DeviceKind;
use rime_core::{
  PairId, PublicKey,
  server::LookupError,
  sync::{MemberRoles, PublishRegistry, RecoveryFacts},
};
use rusqlite::Connection;

use super::{
  CounterKind, Database, Device, Enrollment, Id, Phase, Scope, core_purpose, counter, kits,
};

/// Reads the account registry on the writer's publish transaction after its restore gate.
pub(in crate::store) struct SqlPublishRegistry<'a> {
  main: &'a Connection,
  local: &'a Connection,
  now: u64,
  excluded_kit: Option<Id>,
  staged_browser: Option<Id>,
}

impl<'a> SqlPublishRegistry<'a> {
  pub(in crate::store) fn new(main: &'a Connection, local: &'a Connection, now: u64) -> Self {
    Self {
      main,
      local,
      now,
      excluded_kit: None,
      staged_browser: None,
    }
  }

  pub(in crate::store) fn for_repair(mut self, kit: Id, browser: Id) -> Self {
    self.excluded_kit = Some(kit);
    self.staged_browser = Some(browser);
    self
  }

  fn read_roles(&self, account: &Id, member_version: u64) -> Result<MemberRoles> {
    let scope = Scope {
      subject: *account,
      kind: CounterKind::Membership,
    };
    ensure!(
      !Database::scopes_closed_in(self.local, &[scope])?,
      "membership unavailable"
    );
    ensure!(
      u64::try_from(counter(self.main, scope)?)?
        .checked_add(u64::from(self.excluded_kit.is_some()))
        == Some(member_version),
      "membership version is stale"
    );
    let mut stmt = self.main.prepare(
      "SELECT device_key, kit_generation FROM devices
      WHERE account_id = ?1 AND state IN ('active', 'revocation_pending') ORDER BY device_key",
    )?;
    let mut rows = stmt.query([account])?;
    let mut roles = MemberRoles::default();
    while let Some(row) = rows.next()? {
      let key = row.get(0)?;
      if self.excluded_kit == Some(key) {
        continue;
      }
      let generation: Option<u64> = row.get(1)?;
      match (
        generation,
        Database::device_in(self.main, self.local, &key, self.now)?,
      ) {
        (None, Device::Active) => roles.browsers.push(PublicKey::from_bytes(key)?),
        (None, Device::RepairBrowser { pairs_ready: true }) if self.staged_browser == Some(key) => {
          roles.browsers.push(PublicKey::from_bytes(key)?);
        }
        (Some(_), Device::Active | Device::RevocationPending) => {
          roles.kits.push(PublicKey::from_bytes(key)?);
        }
        _ => anyhow::bail!("membership revocation has not been applied"),
      }
    }
    Ok(roles)
  }

  fn read_recovery(&self, id: &Id) -> Result<Option<RecoveryFacts>> {
    let Some(row) = Enrollment::load(self.main, id)? else {
      return Ok(None);
    };
    let (Some(source), Some(result)) = (row.source, row.pair) else {
      return Ok(None);
    };
    let (recovered, completed): (bool, bool) = self.main.query_row(
      "SELECT recovery_source, phase = 'active' OR revoked_share IS NOT NULL FROM enrollments WHERE id = ?1",
      [id], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !completed {
      return Ok(None);
    }
    let result_active = row.phase == Phase::Active
      && Database::device_in(self.main, self.local, &row.recipient, self.now)? != Device::Revoked
      && !Database::pair_revoked_in(self.local, &row.account, &row.recipient, &result)?
      && !Database::scopes_closed_in(self.local, &row.scopes())?;
    Ok(Some(RecoveryFacts {
      account: row.account,
      purpose: core_purpose(row.purpose),
      source_device: PublicKey::from_bytes(row.initiator)?,
      source_pair: PairId::from_bytes(source),
      new_device: PublicKey::from_bytes(row.recipient)?,
      result_pair: PairId::from_bytes(result),
      result_active,
      source_could_recover_at_activation: recovered,
      new_device_is_browser: kits::kind(self.main, &row.recipient)? == DeviceKind::Browser,
    }))
  }
}

impl PublishRegistry for SqlPublishRegistry<'_> {
  fn roles(&self, account: &Id, member_version: u64) -> Result<MemberRoles, LookupError> {
    self
      .read_roles(account, member_version)
      .map_err(|_| LookupError)
  }

  fn recovery(&self, enrollment_id: &Id) -> Result<Option<RecoveryFacts>, LookupError> {
    self.read_recovery(enrollment_id).map_err(|_| LookupError)
  }
}
