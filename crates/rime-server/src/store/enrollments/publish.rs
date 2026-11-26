use rime_core::sync::{MemberRoles, PublishRegistry, RecoveryFacts};

use anyhow::{Result, ensure};
use rime_api::DeviceKind;
use rime_core::{PairId, PublicKey, server::LookupError};

use super::{
  CounterKind, Database, Device, Enrollment, Id, Phase, Scope, core_purpose, counter, kits,
};

struct RegistryAt<'a> {
  db: &'a Database,
  now: u64,
}

impl Database {
  // P4b will borrow the writer for the check and commit without yielding.
  #[allow(dead_code, reason = "publish endpoints are implemented in P4b")]
  pub(crate) fn publish_registry(&self, now: u64) -> impl PublishRegistry + '_ {
    RegistryAt { db: self, now }
  }
}

impl RegistryAt<'_> {
  fn read_roles(&self, account: &Id, member_version: u64) -> Result<MemberRoles> {
    let scope = Scope {
      subject: *account,
      kind: CounterKind::Membership,
    };
    ensure!(!self.db.scopes_closed(&[scope])?, "membership unavailable");
    ensure!(
      u64::try_from(counter(&self.db.main, scope)?)? == member_version,
      "membership version is stale"
    );
    let mut stmt = self.db.main.prepare(
      "SELECT device_key, kit_generation FROM devices
      WHERE account_id = ?1 AND state IN ('active', 'revocation_pending') ORDER BY device_key",
    )?;
    let mut rows = stmt.query([account])?;
    let mut roles = MemberRoles::default();
    while let Some(row) = rows.next()? {
      let key = row.get(0)?;
      let generation: Option<u64> = row.get(1)?;
      match (generation, self.db.device(&key, self.now)?) {
        (None, Device::Active) => roles.browsers.push(PublicKey::from_bytes(key)?),
        (Some(_), Device::Active | Device::RevocationPending) => {
          roles.kits.push(PublicKey::from_bytes(key)?);
        }
        _ => anyhow::bail!("membership revocation has not been applied"),
      }
    }
    Ok(roles)
  }

  fn read_recovery(&self, id: &Id) -> Result<Option<RecoveryFacts>> {
    let Some(row) = Enrollment::load(&self.db.main, id)? else {
      return Ok(None);
    };
    let (Some(source), Some(result)) = (row.source, row.pair) else {
      return Ok(None);
    };
    let (recovered, completed): (bool, bool) = self.db.main.query_row(
      "SELECT recovery_source, phase = 'active' OR revoked_share IS NOT NULL FROM enrollments WHERE id = ?1",
      [id], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !completed {
      return Ok(None);
    }
    let result_active = row.phase == Phase::Active
      && self.db.device(&row.recipient, self.now)? != Device::Revoked
      && !self
        .db
        .pair_revoked(&row.account, &row.recipient, &result)?
      && !self.db.scopes_closed(&row.scopes())?;
    Ok(Some(RecoveryFacts {
      account: row.account,
      purpose: core_purpose(row.purpose),
      source_device: PublicKey::from_bytes(row.initiator)?,
      source_pair: PairId::from_bytes(source),
      new_device: PublicKey::from_bytes(row.recipient)?,
      result_pair: PairId::from_bytes(result),
      result_active,
      source_could_recover_at_activation: recovered,
      new_device_is_browser: kits::kind(&self.db.main, &row.recipient)? == DeviceKind::Browser,
    }))
  }
}

impl PublishRegistry for RegistryAt<'_> {
  fn roles(&self, account: &Id, member_version: u64) -> Result<MemberRoles, LookupError> {
    self
      .read_roles(account, member_version)
      .map_err(|_| LookupError)
  }

  fn recovery(&self, enrollment_id: &Id) -> Result<Option<RecoveryFacts>, LookupError> {
    self.read_recovery(enrollment_id).map_err(|_| LookupError)
  }
}
