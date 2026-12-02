mod activation;
pub(super) mod devices;
pub(super) mod kits;
#[allow(dead_code, reason = "the publish transaction is implemented in P4b")]
pub(in crate::store) mod publish;
mod rounds;
mod transfers;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;

use anyhow::{Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rime_api::{
  B64, DeviceKind, EnrollmentMessage, EnrollmentReply, EnrollmentSpec, EnrollmentStart,
  EnrollmentTicket, ErrorCode, Hex32, Hex33, KeyPurpose, NewDeviceBundle, PendingEnrollment,
  PendingEnrollments, PutPushSubscription, StartEnrollmentRequest,
};
use rime_core::{
  KeyPurpose as CorePurpose, OsRng, PairId, PairShare, PublicKey, Role,
  server::{
    DkgContext, EnrollmentContext, EnrollmentInfo, EnrollmentRegistry, LookupError,
    MAX_KNOWN_SHARES, RegistryStatus, ServerEnrollment, Wire, known_shares_digest, reshare_commit,
  },
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use super::{
  CounterKind, CounterUpdate, Database, Device, Id, Operation, Scope, Store,
  secrets::STORAGE_CHECK_NONCE,
};
use crate::kms::random;

pub(super) use rounds::Rounds;

const LIFETIME: u64 = 15 * 60;
const ACCOUNT_LIMIT: u32 = 16;
const GLOBAL_LIMIT: u32 = 256;
const PENDING_RECORD: &str = "enrollment-pending";
const ACTIVE_RECORD: &str = "enrollment-active";
const SHARE: &str = "enrollment-share";
const TRANSFER_RECORD: &str = "transfer-active";
const TRANSFER_SHARE: &str = "transfer-share";
const LOAD: &str = "SELECT id, account_id, initiator, recipient, purpose, kind, phase,
  expires_at, source_pair, list_version, pair_id, challenge_id, step_hash, failures FROM enrollments";
const DONOR_STATUS: &str =
  "SELECT recipient, pair_id FROM enrollments INDEXED BY active_reshares_by_donor
  WHERE initiator = ?1 AND account_id = ?2 AND id = ?3
    AND kind = 'reshare' AND phase = 'active' AND pair_id IS NOT NULL";

#[derive(Debug, thiserror::Error)]
#[error("enrollment or device operation rejected")]
pub(crate) struct Rejection(pub(crate) ErrorCode, pub(crate) Option<u64>);

fn reject<T>(code: ErrorCode) -> Result<T> {
  Err(Rejection(code, None).into())
}

pub(crate) enum EnrollmentRoute {
  Start(StartEnrollmentRequest, Operation, u64),
  Message(Id, EnrollmentMessage, Operation),
  Bundle(Id),
  Status(Id),
  Pending,
  Devices,
  Revoke(Id),
  CancelRevoke(Id),
  Revocation,
  SetPush(PutPushSubscription),
  DeletePush,
  Takeover(Id, rime_api::TakeoverRequest, Operation, String),
  Transfers,
  CancelTransfer(Id),
  Transfer(Id),
  CompleteTransfer(Id),
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum Reply {
  Ticket(EnrollmentTicket),
  Message(EnrollmentReply),
  Bundle(NewDeviceBundle),
  Pending(PendingEnrollments),
  Devices(rime_api::DeviceList),
  Revoked(rime_api::RevokeDeviceResponse),
  Notice(rime_api::RevocationNotice),
  Takeover(rime_api::TakeoverTicket),
  Transfers(rime_api::TransferList),
  Transfer(rime_api::TransferInfo),
  Empty,
}

// (recipient, enrollment ID). This wake-up is best effort and kept off disk.
type EnrollmentWake = (Id, Id);

impl Store {
  pub(crate) async fn enroll(
    &self,
    key: Id,
    route: EnrollmentRoute,
    clock: std::sync::Arc<dyn super::Clock>,
  ) -> Result<(Reply, Option<EnrollmentWake>)> {
    if let EnrollmentRoute::Message(
      enrollment,
      EnrollmentMessage::StorageCheck {
        challenge_id,
        check,
      },
      operation,
    ) = route
    {
      let start_clock = clock.clone();
      let work = self
        .run(move |db| {
          db.begin_storage_check(
            key,
            enrollment,
            challenge_id.to_bytes(),
            &check,
            operation.body_hash,
            start_clock.now(),
          )
        })
        .await?;
      return match work {
        activation::CheckWork::Decided(reply) => Ok((Reply::Message(reply), None)),
        activation::CheckWork::Verify(proof) => self
          .run(move |db| db.verify_storage_check(*proof, clock.as_ref()))
          .await
          .map(|reply| (Reply::Message(reply), None)),
      };
    }
    self
      .run(move |db| {
        let wake = db.enrollment_wake(key, &route);
        let reply = db.enrollment_route(key, route, clock.now())?;
        Ok((reply, wake))
      })
      .await
  }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
  Dkg,
  Import,
  Reshare,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
  Protocol,
  Pending,
  Active,
  Closed,
}

struct Enrollment {
  id: Id,
  account: Id,
  initiator: Id,
  recipient: Id,
  purpose: KeyPurpose,
  kind: Kind,
  phase: Phase,
  expires: u64,
  source: Option<Id>,
  version: i64,
  pair: Option<Id>,
  challenge: Option<Id>,
  step_hash: Option<Id>,
  failures: u32,
}

impl Enrollment {
  fn load(db: &Connection, id: &Id) -> Result<Option<Self>> {
    let query = format!("{LOAD} WHERE id = ?1");
    Ok(db.query_row(&query, [id], Self::row).optional()?)
  }

  fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
    Ok(Self {
      id: row.get(0)?,
      account: row.get(1)?,
      initiator: row.get(2)?,
      recipient: row.get(3)?,
      purpose: if row.get_ref(4)?.as_str()? == "user" {
        KeyPurpose::User
      } else {
        KeyPurpose::Signer
      },
      kind: match row.get_ref(5)?.as_str()? {
        "dkg" => Kind::Dkg,
        "import" => Kind::Import,
        _ => Kind::Reshare,
      },
      phase: match row.get_ref(6)?.as_str()? {
        "protocol" => Phase::Protocol,
        "pending" => Phase::Pending,
        "active" => Phase::Active,
        _ => Phase::Closed,
      },
      expires: row.get(7)?,
      source: row.get(8)?,
      version: row.get(9)?,
      pair: row.get(10)?,
      challenge: row.get(11)?,
      step_hash: row.get(12)?,
      failures: row.get(13)?,
    })
  }

  fn scopes(&self) -> Vec<Scope> {
    let mut scopes = vec![Scope {
      subject: self.account,
      kind: CounterKind::DeviceList,
    }];
    if self.purpose == KeyPurpose::User {
      scopes.push(Scope {
        subject: self.account,
        kind: CounterKind::Ownership,
      });
    }
    if self.kind != Kind::Reshare {
      scopes.push(Scope {
        subject: self.recipient,
        kind: CounterKind::Creator,
      });
    }
    scopes
  }
}

pub(super) fn purpose_name(purpose: KeyPurpose) -> &'static str {
  match purpose {
    KeyPurpose::User => "user",
    KeyPurpose::Signer => "signer",
  }
}

fn core_purpose(purpose: KeyPurpose) -> CorePurpose {
  match purpose {
    KeyPurpose::User => CorePurpose::User,
    KeyPurpose::Signer => CorePurpose::Signer,
  }
}

fn hex(id: Id) -> Hex32 {
  Hex32::from_bytes(&id)
}

fn input<T: Wire>(value: &B64) -> Result<T> {
  let bytes = rime_core::Zeroizing::new(
    URL_SAFE_NO_PAD
      .decode(value.as_str())
      .map_err(|_| Rejection(ErrorCode::BadRequest, None))?,
  );
  Ok(T::from_bytes(&bytes).map_err(|_| Rejection(ErrorCode::BadRequest, None))?)
}

fn output(value: &impl Wire) -> Result<B64> {
  Ok(B64::try_from(URL_SAFE_NO_PAD.encode(value.to_bytes()?))?)
}

pub(super) fn account(db: &Connection, key: &Id) -> Result<Id> {
  Ok(db.query_row(
    "SELECT account_id FROM devices WHERE device_key = ?1",
    [key],
    |r| r.get(0),
  )?)
}

pub(super) fn key_for(db: &Connection, account: &Id, purpose: KeyPurpose) -> Result<Option<Id>> {
  Ok(
    db.query_row(
      "SELECT public_key FROM account_keys WHERE account_id = ?1 AND purpose = ?2",
      params![account, purpose_name(purpose)],
      |r| r.get(0),
    )
    .optional()?,
  )
}

pub(super) fn counter(db: &Connection, scope: Scope) -> Result<i64> {
  Ok(
    db.query_row(
      "SELECT version FROM counters WHERE subject = ?1 AND kind = ?2",
      params![scope.subject, scope.kind as i64],
      |r| r.get(0),
    )
    .optional()?
    .unwrap_or_default(),
  )
}

pub(super) fn bump(
  db: &Connection,
  subject: Id,
  kind: CounterKind,
  value: Vec<u8>,
) -> Result<CounterUpdate> {
  let scope = Scope { subject, kind };
  let version = counter(db, scope)?
    .checked_add(1)
    .ok_or_else(|| anyhow::anyhow!("counter exhausted"))?;
  Ok(CounterUpdate {
    scope,
    version,
    value,
  })
}

fn retry<T: DeserializeOwned>(
  db: &Connection,
  key: &Id,
  op: &Id,
  operation: &Operation,
) -> Result<Option<T>> {
  let Some(value) = super::accounts::matching_operation(db, key, op, operation)?
    .map_err(|code| Rejection(code, None))?
  else {
    return Ok(None);
  };
  Ok(Some(serde_json::from_slice(&value)?))
}

fn remember(
  db: &Connection,
  key: &Id,
  op: &Id,
  operation: &Operation,
  result: &impl Serialize,
) -> Result<()> {
  super::accounts::insert_operation(db, key, op, operation, &serde_json::to_vec(result)?)
}

impl Database {
  fn enrollment_wake(&self, key: Id, route: &EnrollmentRoute) -> Option<EnrollmentWake> {
    let EnrollmentRoute::Message(id, message, _) = route else {
      return None;
    };
    let cancel = match message {
      EnrollmentMessage::ReshareContribution { .. } => false,
      EnrollmentMessage::Cancel {} => true,
      _ => return None,
    };
    // Read the phase in the same writer job as the operation. A replayed
    // contribution or cancellation can return success after the phase changed.
    let Ok(recipient) = self.enrollment_push_recipient(key, *id, cancel) else {
      tracing::debug!("Web Push enrollment recipient unavailable");
      return None;
    };
    recipient.map(|recipient| (recipient, *id))
  }

  fn enrollment_route(&mut self, key: Id, route: EnrollmentRoute, now: u64) -> Result<Reply> {
    if self.in_safe_mode() {
      return reject(ErrorCode::Unavailable);
    }
    if let EnrollmentRoute::Status(id) = route {
      return self.enrollment_status(&key, &id, now).map(Reply::Message);
    }
    if let EnrollmentRoute::Start(_, _, signed_at) = &route
      && !rime_api::auth::is_fresh(*signed_at, now)
    {
      return reject(ErrorCode::Unauthorized);
    }
    self.expire_kit_revocations(now)?;
    if !matches!(
      route,
      EnrollmentRoute::Revoke(_) | EnrollmentRoute::Revocation
    ) {
      self.expire_enrollments(now)?;
    }
    if self.device(&key, now)? == Device::Unknown {
      return reject(ErrorCode::Unauthorized);
    }
    let account = account(&self.main, &key)?;
    self.expire_log_repair(account, now)?;
    let device = self.device(&key, now)?;
    if device == Device::Revoked && !matches!(route, EnrollmentRoute::Revocation) {
      return reject(ErrorCode::Forbidden);
    }
    if !matches!(route, EnrollmentRoute::Revocation)
      && self.scopes_closed(&[Scope {
        subject: account,
        kind: CounterKind::Account,
      }])?
    {
      return reject(ErrorCode::Unavailable);
    }
    self.check_enrollment_repair_route(account, device, &route)?;
    if device == Device::RevocationPending && !self.pending_kit_route(key, &route)? {
      return reject(ErrorCode::Forbidden);
    }
    match route {
      EnrollmentRoute::Start(request, operation, _) => self
        .start_enrollment(key, device, request, &operation, now)
        .map(Reply::Ticket),
      EnrollmentRoute::Message(id, message, operation) => self
        .enrollment_message(key, id, message, &operation, now)
        .map(Reply::Message),
      EnrollmentRoute::Bundle(id) => self.new_device_bundle(key, id, now).map(Reply::Bundle),
      EnrollmentRoute::Pending => self.pending_enrollments(&key, now).map(Reply::Pending),
      EnrollmentRoute::Devices if matches!(device, Device::Active | Device::RevocationPending) => {
        self.list_devices(&key, now).map(Reply::Devices)
      }
      EnrollmentRoute::Revoke(target)
        if device == Device::Active || target == key && device == Device::RevocationPending =>
      {
        self.revoke_device(key, target, now).map(Reply::Revoked)
      }
      EnrollmentRoute::CancelRevoke(target)
        if device == Device::Active || target == key && device == Device::RevocationPending =>
      {
        self.cancel_kit_revocation(key, target, now)?;
        Ok(Reply::Empty)
      }
      EnrollmentRoute::Revocation if device == Device::Revoked => {
        self.revocation_notice(&key).map(Reply::Notice)
      }
      EnrollmentRoute::SetPush(push) => self.update_push(&key, Some(push.subscription)),
      EnrollmentRoute::DeletePush => self.update_push(&key, None),
      EnrollmentRoute::Takeover(id, request, operation, origin) => self
        .takeover(key, id, &request, &operation, &origin, now)
        .map(Reply::Takeover),
      EnrollmentRoute::Transfers if device == Device::Active => {
        self.transfers(&key).map(Reply::Transfers)
      }
      EnrollmentRoute::CancelTransfer(id) if device == Device::Active => {
        self.cancel_transfer(&key, &id, now).map(Reply::Transfer)
      }
      EnrollmentRoute::Transfer(id) => self
        .enrollment_transfer(&key, &id, now, false)
        .map(Reply::Transfer),
      EnrollmentRoute::CompleteTransfer(id) => self
        .enrollment_transfer(&key, &id, now, true)
        .map(Reply::Transfer),
      _ => reject(ErrorCode::Forbidden),
    }
  }

  fn check_enrollment_repair_route(
    &self,
    account: Id,
    device: Device,
    route: &EnrollmentRoute,
  ) -> Result<()> {
    if matches!(route, EnrollmentRoute::Revocation) {
      if matches!(device, Device::RepairBrowser { .. }) {
        return reject(ErrorCode::Unavailable);
      }
      return Ok(());
    }
    if self.repair_publish_pending(account)? && !matches!(route, EnrollmentRoute::Devices) {
      return reject(ErrorCode::Unavailable);
    }
    let repair = self.repair_blocked(account)?;
    let bound_enrollment = matches!(
      route,
      EnrollmentRoute::Message(..) | EnrollmentRoute::Bundle(..) | EnrollmentRoute::Pending
    );
    if matches!(device, Device::RepairBrowser { .. }) && !(repair && bound_enrollment) {
      return reject(ErrorCode::Unavailable);
    }
    if !repair {
      return Ok(());
    }
    if matches!(route, EnrollmentRoute::Devices) {
      return self.check_repair_device_list(account);
    }
    if !bound_enrollment && !matches!(route, EnrollmentRoute::Start(..)) {
      return reject(ErrorCode::Unavailable);
    }
    self.check_repair_scopes(account)
  }

  fn enrollment_status(&self, key: &Id, id: &Id, now: u64) -> Result<EnrollmentReply> {
    if self.device(key, now)? != Device::Active {
      return reject(ErrorCode::NotFound);
    }
    let account = account(&self.main, key)?;
    if self.repair_publish_pending(account)? {
      return reject(ErrorCode::Unavailable);
    }
    let scopes = [
      CounterKind::Account,
      CounterKind::DeviceList,
      CounterKind::Ownership,
    ]
    .map(|kind| Scope {
      subject: account,
      kind,
    });
    if self.scopes_closed(&scopes)? {
      return reject(ErrorCode::Unavailable);
    }
    // Seek only within the caller's active reshares. A foreign ID and an
    // absent ID both miss in this covering index, without reading enrollments.
    let row: Option<(Id, Id)> = self
      .main
      .query_row(DONOR_STATUS, params![key, account, id], |row| {
        Ok((row.get(0)?, row.get(1)?))
      })
      .optional()?;
    // Every lookup takes both read paths. On a miss, use the caller's existing
    // device row and a placeholder pair, then require a matching enrollment.
    let (recipient, pair) = row.unwrap_or((*key, [0; 32]));
    let browser = kits::generation(&self.main, &recipient)?.is_none();
    let revoked = self.pair_revoked(&account, &recipient, &pair)?;
    let repair_allowed = self.repair_donor_status_allowed(account, *key, *id, now)?;
    match (row, browser, revoked, repair_allowed) {
      (Some((_, pair)), true, false, true) => Ok(EnrollmentReply::Active { pair_id: hex(pair) }),
      _ => reject(ErrorCode::NotFound),
    }
  }

  pub(in crate::store) fn maintain_enrollment_state(&mut self, now: u64) -> Result<()> {
    self.prune_audit(now)?;
    if self.in_safe_mode() {
      self.reconcile_repair_publications(now)?;
      return Ok(());
    }
    self.reconcile_intents(now)?;
    self.expire_kit_revocations(now)?;
    self.expire_log_repairs(now)?;
    self.expire_enrollments(now)?;
    self.maintain_transfers(now)
  }

  pub(in crate::store) fn expire_enrollments(&mut self, now: u64) -> Result<()> {
    self.enrollment_rounds.expire(now);
    if self.in_safe_mode() {
      return Ok(());
    }
    let expired = {
      let mut stmt = self.main.prepare(
        "SELECT id FROM enrollments WHERE phase IN ('protocol', 'pending') AND expires_at <= ?1",
      )?;
      stmt
        .query_map([now], |r| r.get::<_, Id>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    self.expire_partial_devices(now)?;
    self.close_enrollments(&expired)?;
    Ok(())
  }

  fn close_enrollment(&mut self, id: &Id) -> Result<()> {
    self.close_enrollments(std::slice::from_ref(id))
  }

  fn close_enrollments(&mut self, ids: &[Id]) -> Result<()> {
    if ids.is_empty() {
      return Ok(());
    }
    let tx = self.main.transaction()?;
    for id in ids {
      close(&tx, id)?;
    }
    tx.commit()?;
    for id in ids {
      self.enrollment_rounds.remove(id);
    }
    self.prune_nonces()?;
    Ok(())
  }

  pub(super) fn close_interrupted_enrollments(&mut self) -> Result<()> {
    let tx = self.main.transaction()?;
    // Keep the deadline on the exact active pair before D8 closes its
    // counterpart. The next sweep uses the same clock as normal requests.
    tx.execute(
      "UPDATE enrollments AS active
       SET interrupted_counterpart_expires_at = interrupted.expires_at
       FROM enrollments AS interrupted JOIN devices d ON d.device_key = interrupted.recipient
       WHERE active.recipient = interrupted.recipient AND active.purpose <> interrupted.purpose
       AND active.kind = 'reshare' AND active.phase = 'active' AND d.state = 'enrolling'
       AND interrupted.kind = 'reshare' AND interrupted.phase IN ('protocol', 'pending')",
      [],
    )?;
    let interrupted = {
      let mut stmt = tx.prepare(
        "SELECT id FROM enrollments WHERE (kind = 'dkg' AND phase = 'protocol')
         OR (kind = 'reshare' AND phase IN ('protocol', 'pending'))",
      )?;
      stmt
        .query_map([], |r| r.get::<_, Id>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in interrupted {
      close(&tx, &id)?;
    }
    tx.commit()?;
    self.prune_nonces()?;
    Ok(())
  }

  #[allow(
    clippy::too_many_lines,
    reason = "validate and bind the durable enrollment in the same writer turn"
  )]
  fn start_enrollment(
    &mut self,
    key: Id,
    device: Device,
    request: StartEnrollmentRequest,
    operation: &Operation,
    now: u64,
  ) -> Result<EnrollmentTicket> {
    if !matches!(
      device,
      Device::Creator | Device::Active | Device::RevocationPending
    ) {
      return reject(ErrorCode::Forbidden);
    }
    let account = account(&self.main, &key)?;
    let op = request.op_id.to_bytes();
    if let Some(id) = retry(&self.main, &key, &op, operation)? {
      let previous = self.find_enrollment(&id)?;
      if self.abandoned_dkg_round_one(&previous)
        || (previous.kind == Kind::Reshare
          && matches!(previous.phase, Phase::Protocol | Phase::Pending)
          && !self.enrollment_rounds.contains(&id))
      {
        self.close_enrollment(&id)?;
        return reject(ErrorCode::EnrollmentClosed);
      }
      self.enrollment_open(&previous, now)?;
      return Ok(serde_json::from_slice(&self.main.query_row(
        "SELECT ticket FROM enrollments WHERE id = ?1",
        [id],
        |r| r.get::<_, Vec<u8>>(0),
      )?)?);
    }
    self.enrollment_capacity(&account)?;
    let id = random()?;
    let mut row = Enrollment {
      id,
      account,
      initiator: key,
      recipient: key,
      purpose: KeyPurpose::User,
      kind: Kind::Import,
      phase: Phase::Protocol,
      expires: now.saturating_add(LIFETIME),
      source: None,
      version: 0,
      pair: None,
      challenge: None,
      step_hash: None,
      failures: 0,
    };
    let mut binding = None;
    let (start, memory, new_device) = match request.spec {
      EnrollmentSpec::Dkg { purpose } if device == Device::Creator => {
        row.purpose = purpose;
        row.kind = Kind::Dkg;
        (EnrollmentStart::Dkg {}, None, None)
      }
      EnrollmentSpec::Import {} if device == Device::Creator => {
        (EnrollmentStart::Import {}, None, None)
      }
      EnrollmentSpec::Reshare {
        purpose,
        source_pair,
        new_device_key,
        new_device_name,
        new_device_kind,
        known_shares_digest,
      } if matches!(device, Device::Active | Device::RevocationPending) => {
        self.enrollment_rounds.require_capacity()?;
        row.kind = Kind::Reshare;
        row.purpose = purpose;
        row.recipient = new_device_key.to_bytes();
        row.source = Some(source_pair.to_bytes());
        row.version = devices::purpose_version(&self.main, &account, purpose)?;
        binding = self.repair_enrollment_binding(
          account,
          key,
          row.recipient,
          new_device_kind == DeviceKind::Browser,
          now,
        )?;
        self.validate_recipient(
          &row,
          &new_device_name,
          new_device_kind,
          now,
          binding.is_some(),
        )?;
        let (start, state) =
          self.begin_reshare(&row, source_pair.to_bytes(), known_shares_digest.to_bytes())?;
        (start, Some(state), Some((new_device_name, new_device_kind)))
      }
      _ => return reject(ErrorCode::Forbidden),
    };
    if self.scopes_closed(&row.scopes())? {
      return reject(ErrorCode::Unavailable);
    }
    if row.kind != Kind::Reshare && self.repair_blocked(account)? {
      return reject(ErrorCode::Unavailable);
    }
    self.check_purpose_available(&row)?;
    let ticket = EnrollmentTicket {
      enrollment_id: hex(id),
      account_id: hex(account),
      purpose: row.purpose,
      expires_at: row.expires,
      start,
    };
    self.insert_enrollment(
      &row,
      &ticket,
      &op,
      operation,
      new_device
        .as_ref()
        .map(|(name, kind)| (name.as_str(), *kind)),
      now,
      binding,
    )?;
    if let Some(state) = memory {
      self
        .enrollment_rounds
        .commit_reshare(id, row.expires, state);
    }
    Ok(ticket)
  }

  fn validate_recipient(
    &self,
    row: &Enrollment,
    name: &str,
    kind: DeviceKind,
    now: u64,
    repair: bool,
  ) -> Result<()> {
    if name.is_empty() || name.len() > 256 {
      return reject(ErrorCode::BadRequest);
    }
    if kind == DeviceKind::RecoveryKit {
      self.check_kit_generation_scope(row.account)?;
    }
    kits::admit(&self.main, row, kind, now)?;
    match self.device(&row.recipient, now)? {
      Device::Unknown => Ok(()),
      device @ (Device::Enrolling | Device::RepairBrowser { pairs_ready: false })
        if (device == Device::Enrolling || repair)
          && account(&self.main, &row.recipient)? == row.account
          && kits::kind(&self.main, &row.recipient)? == kind =>
      {
        if kind == DeviceKind::RecoveryKit && self.main.query_row(
          "SELECT EXISTS (SELECT 1 FROM enrollments WHERE recipient = ?1 AND phase <> 'closed' AND initiator <> ?2)",
          params![row.recipient, row.initiator], |r| r.get::<_, bool>(0),
        )? {
          return reject(ErrorCode::Conflict);
        }
        Ok(())
      }
      _ => reject(ErrorCode::Forbidden),
    }
  }

  fn enrollment_capacity(&self, account: &Id) -> Result<()> {
    let (all, own): (u32, u32) = self.main.query_row(
      "SELECT count(*), count(*) FILTER (WHERE account_id = ?1)
       FROM enrollments WHERE phase IN ('protocol', 'pending')",
      [account],
      |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if all >= GLOBAL_LIMIT || own >= ACCOUNT_LIMIT {
      return Err(Rejection(ErrorCode::RateLimited, Some(LIFETIME * 1000)).into());
    }
    Ok(())
  }

  fn abandoned_dkg_round_one(&self, row: &Enrollment) -> bool {
    row.kind == Kind::Dkg
      && row.phase == Phase::Protocol
      && row.step_hash.is_some()
      && !self.enrollment_rounds.contains(&row.id)
  }

  fn check_purpose_available(&mut self, row: &Enrollment) -> Result<()> {
    let existing = self
      .main
      .query_row(
        &format!("{LOAD} WHERE recipient = ?1 AND purpose = ?2 AND phase <> 'closed'"),
        params![row.recipient, purpose_name(row.purpose)],
        Enrollment::row,
      )
      .optional()?;
    if let Some(existing) = existing {
      if !self.abandoned_dkg_round_one(&existing) {
        return reject(ErrorCode::Conflict);
      }
      // The reservation survived a failure to close the unusable round.
      self.close_enrollment(&existing.id)?;
    }
    if row.kind != Kind::Reshare && key_for(&self.main, &row.account, row.purpose)?.is_some() {
      return reject(ErrorCode::Conflict);
    }
    Ok(())
  }

  #[allow(clippy::too_many_arguments)]
  fn insert_enrollment(
    &mut self,
    row: &Enrollment,
    ticket: &EnrollmentTicket,
    op: &Id,
    operation: &Operation,
    new_device: Option<(&str, DeviceKind)>,
    now: u64,
    binding: Option<Id>,
  ) -> Result<()> {
    let generation = if matches!(new_device, Some((_, DeviceKind::RecoveryKit)))
      && kits::generation(&self.main, &row.recipient)?.is_none()
    {
      Some(bump(
        &self.main,
        row.account,
        CounterKind::KitGeneration,
        Vec::new(),
      )?)
    } else {
      None
    };
    let write = |tx: &Connection| {
      if let Some((name, _)) = new_device {
        tx.execute(
        "INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state, kit_generation)
         VALUES (?1, ?2, ?3, ?4, 0, 'enrolling', ?5) ON CONFLICT (device_key) DO NOTHING",
        params![row.recipient, row.account, name, now, generation.as_ref().map(|update| update.version)],
      )?;
        // A fresh counterpart started before the deadline replaces the
        // interrupted attempt. Expiration already ran before this start.
        tx.execute(
          "UPDATE enrollments SET interrupted_counterpart_expires_at = NULL
         WHERE recipient = ?1 AND purpose <> ?2 AND phase = 'active'
         AND interrupted_counterpart_expires_at IS NOT NULL",
          params![row.recipient, purpose_name(row.purpose)],
        )?;
      }
      let kind = match row.kind {
        Kind::Dkg => "dkg",
        Kind::Import => "import",
        Kind::Reshare => "reshare",
      };
      tx.execute(
      "INSERT INTO enrollments (id, account_id, initiator, recipient, purpose, kind, phase, expires_at,
       source_pair, list_version, ticket, log_repair_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'protocol', ?7, ?8, ?9, ?10, ?11)",
      params![row.id, row.account, row.initiator, row.recipient, purpose_name(row.purpose),
        kind, row.expires, row.source, row.version, serde_json::to_vec(ticket)?, binding],
    )?;
      remember(tx, &row.initiator, op, operation, &row.id)
    };
    if let Some(update) = generation.as_ref() {
      self.tracked(std::slice::from_ref(update), |tx| write(tx))?;
    } else {
      let tx = self.main.transaction()?;
      write(&tx)?;
      tx.commit()?;
    }
    Ok(())
  }

  fn begin_reshare(
    &self,
    row: &Enrollment,
    source: Id,
    digest: Id,
  ) -> Result<(EnrollmentStart, rime_core::server::ServerCommitState)> {
    let new_key =
      PublicKey::from_bytes(row.recipient).map_err(|_| Rejection(ErrorCode::BadRequest, None))?;
    let old = self.source_share(row, &source)?;
    let ledger = self.known_shares(&row.account, row.purpose)?;
    if ledger.len() >= MAX_KNOWN_SHARES {
      tracing::warn!("enrollment known-share limit reached");
      return reject(ErrorCode::Conflict);
    }
    if known_shares_digest(&ledger)? != digest {
      return reject(ErrorCode::CheckFailed);
    }
    let ctx = EnrollmentContext {
      account: row.account,
      purpose: core_purpose(row.purpose),
      group_key: old.public_key(),
      source_pair: PairId::from_bytes(source),
      enrollment_id: row.id,
      new_device_key: new_key,
      known_shares: digest,
    };
    let (state, commitment) = reshare_commit(&old, &ctx, &ledger, &mut OsRng)?;
    Ok((
      EnrollmentStart::Reshare {
        group_key: hex(ctx.group_key.to_bytes()),
        server_commitment: output(&commitment)?,
        known_device_shares: ledger.iter().map(Hex33::from_bytes).collect(),
      },
      state,
    ))
  }

  fn find_enrollment(&self, id: &Id) -> Result<Enrollment> {
    Enrollment::load(&self.main, id)?.ok_or_else(|| Rejection(ErrorCode::NotFound, None).into())
  }

  fn enrollment_open(&self, row: &Enrollment, now: u64) -> Result<()> {
    if !super::sync::repair::enrollment_allowed(&self.main, &self.local, row.account, row.id, now)?
    {
      return reject(ErrorCode::Unavailable);
    }
    if self.repair_blocked(row.account)? {
      self.check_repair_scopes(row.account)?;
    }
    self.enrollment_registry_open(row, now)
  }

  fn enrollment_registry_open(&self, row: &Enrollment, now: u64) -> Result<()> {
    if self.scopes_closed(&row.scopes())? {
      return reject(ErrorCode::Unavailable);
    }
    if row.kind == Kind::Reshare && kits::generation(&self.main, &row.recipient)?.is_some() {
      self.check_kit_generation_scope(row.account)?;
    }
    let status = Registry {
      local: &self.local,
      row,
      now,
    }
    .read()?;
    if status.result_revoked
      || (row.phase != Phase::Active && (status.enrollment_cancelled || status.source_revoked))
    {
      return reject(ErrorCode::EnrollmentClosed);
    }
    if row.phase != Phase::Active {
      kits::check_source(&self.main, &self.local, row, now)?;
    }
    Ok(())
  }

  fn enrollment_message(
    &mut self,
    key: Id,
    id: Id,
    message: EnrollmentMessage,
    operation: &Operation,
    now: u64,
  ) -> Result<EnrollmentReply> {
    let row = self.find_enrollment(&id)?;
    let allowed = match message {
      EnrollmentMessage::StorageChallenge { .. } | EnrollmentMessage::StorageCheck { .. } => {
        key == row.recipient
      }
      EnrollmentMessage::Cancel {} => key == row.initiator || key == row.recipient,
      _ => key == row.initiator,
    };
    if !allowed {
      return reject(ErrorCode::Forbidden);
    }
    self.enrollment_open(&row, now)?;
    match message {
      EnrollmentMessage::DkgRound1 { device_package } => {
        self.dkg_round1(&row, &device_package, operation.body_hash)
      }
      EnrollmentMessage::DkgRound2 { device_package } => {
        self.dkg_round2(&row, &device_package, operation.body_hash)
      }
      EnrollmentMessage::ImportShares { for_server } => {
        self.import_shares(&row, &for_server, operation.body_hash)
      }
      EnrollmentMessage::ReshareContribution {
        for_server,
        sealed_for_new_device,
      } => self.reshare_contribution(
        &row,
        &for_server,
        sealed_for_new_device,
        operation.body_hash,
      ),
      EnrollmentMessage::StorageChallenge { op_id } => {
        self.storage_challenge(&row, op_id.to_bytes(), operation, now)
      }
      EnrollmentMessage::StorageCheck { .. } => {
        anyhow::bail!("storage check must be routed through T1")
      }
      EnrollmentMessage::Cancel {} if row.phase != Phase::Active => {
        self.close_enrollment(&id)?;
        Ok(EnrollmentReply::Cancelled {})
      }
      EnrollmentMessage::Cancel {} => reject(ErrorCode::Conflict),
    }
  }

  fn pending_enrollments(&self, key: &Id, now: u64) -> Result<PendingEnrollments> {
    let mut stmt = self.main.prepare(&format!(
      "{LOAD} WHERE recipient = ?1 AND kind = 'reshare' AND phase IN ('protocol', 'pending') ORDER BY id",
    ))?;
    let mut enrollments = Vec::new();
    for row in stmt.query_map([key], Enrollment::row)? {
      let row = row?;
      if !(Registry {
        local: &self.local,
        row: &row,
        now,
      })
      .read()?
      .source_revoked
      {
        enrollments.push(PendingEnrollment {
          enrollment_id: hex(row.id),
          purpose: row.purpose,
          bundle_ready: row.phase == Phase::Pending,
          expires_at: row.expires,
          kit_generation: kits::generation(&self.main, key)?,
        });
      }
    }
    Ok(PendingEnrollments { enrollments })
  }

  fn new_device_bundle(&self, key: Id, id: Id, now: u64) -> Result<NewDeviceBundle> {
    let row = self.find_enrollment(&id)?;
    if row.recipient != key || row.kind != Kind::Reshare {
      return reject(ErrorCode::Forbidden);
    }
    self.enrollment_open(&row, now)?;
    if row.phase != Phase::Pending {
      return reject(ErrorCode::NotFound);
    }
    self.enrollment_rounds.bundle(id)
  }

  fn source_share(&self, row: &Enrollment, pair: &Id) -> Result<PairShare> {
    let Some(id) = self
      .main
      .query_row(
        "SELECT id FROM enrollments WHERE pair_id = ?1 AND account_id = ?2 AND recipient = ?3
       AND purpose = ?4 AND phase = 'active'",
        params![pair, row.account, row.initiator, purpose_name(row.purpose)],
        |r| r.get(0),
      )
      .optional()?
    else {
      return reject(ErrorCode::Forbidden);
    };
    let source = self.find_enrollment(&id)?;
    // The new enrollment has already passed its round gate. The active
    // source pair predates that round and is checked for its own tombstone.
    self.enrollment_registry_open(&source, 0)?;
    self.load_active_share(&source)
  }

  pub(super) fn load_job_share(&self, pair: Id) -> Result<PairShare> {
    let id = self.main.query_row(
      "SELECT id FROM enrollments WHERE pair_id = ?1 AND phase = 'active'",
      [pair],
      |r| r.get(0),
    )?;
    self.load_active_share(&self.find_enrollment(&id)?)
  }

  fn load_active_share(&self, row: &Enrollment) -> Result<PairShare> {
    ensure!(row.phase == Phase::Active, "pair is not active");
    let record = self.load_record(&row.id, ACTIVE_RECORD)?;
    let share = super::secrets::get(&self.main, &self.keys, &row.id, SHARE)?;
    Ok(record.open_stored(&share)?)
  }

  fn load_record(&self, id: &Id, purpose: &str) -> Result<ServerEnrollment> {
    Ok(ServerEnrollment::from_bytes(&super::secrets::get(
      &self.main, &self.keys, id, purpose,
    )?)?)
  }
}

struct Registry<'a> {
  local: &'a Connection,
  row: &'a Enrollment,
  now: u64,
}

impl Registry<'_> {
  fn read(&self) -> Result<RegistryStatus> {
    let Self { local, row, now } = self;
    Ok(RegistryStatus {
      enrollment_cancelled: row.phase == Phase::Closed || row.expires <= *now,
      source_revoked: row
        .source
        .map(|pair| Database::pair_revoked_in(local, &row.account, &row.initiator, &pair))
        .transpose()?
        .unwrap_or(false),
      result_revoked: Database::device_revoked_in(local, &row.recipient)?
        || row
          .pair
          .map(|pair| Database::pair_revoked_in(local, &row.account, &row.recipient, &pair))
          .transpose()?
          .unwrap_or(false),
    })
  }
}

impl EnrollmentRegistry for Registry<'_> {
  fn status(&self, info: &EnrollmentInfo) -> Result<RegistryStatus, LookupError> {
    let row = self.row;
    if info.enrollment_id != row.id
      || info.account != row.account
      || info.purpose != core_purpose(row.purpose)
      || info.source_pair.map(PairId::to_bytes) != row.source
      || Some(info.result_pair.to_bytes()) != row.pair
    {
      return Err(LookupError);
    }
    self.read().map_err(|_| LookupError)
  }
}

fn close(db: &Connection, id: &Id) -> Result<()> {
  db.execute(
    "UPDATE enrollments SET phase = 'closed', challenge_id = NULL,
     interrupted_counterpart_expires_at = NULL WHERE id = ?1",
    [id],
  )?;
  db.execute(
    "UPDATE transfers SET state = 'expired' WHERE enrollment_id = ?1 AND state = 'pending'",
    [id],
  )?;
  db.execute(
    "DELETE FROM sealed_records WHERE id = ?1 AND purpose IN (?2, ?3, ?4, ?5, ?6)",
    params![
      id,
      PENDING_RECORD,
      ACTIVE_RECORD,
      SHARE,
      TRANSFER_RECORD,
      TRANSFER_SHARE
    ],
  )?;
  db.execute(
    "DELETE FROM nonce_refs WHERE target = ?1 AND purpose = ?2",
    params![id, STORAGE_CHECK_NONCE],
  )?;
  Ok(())
}

fn delete_pending_records(db: &Connection, id: &Id) -> Result<()> {
  db.execute(
    "DELETE FROM sealed_records WHERE id = ?1 AND purpose IN (?2, ?3, ?4)",
    params![id, PENDING_RECORD, TRANSFER_RECORD, TRANSFER_SHARE],
  )?;
  Ok(())
}
