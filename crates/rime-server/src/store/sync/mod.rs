mod recovery;
pub(super) mod repair;
mod staging;

pub(super) use recovery::isolate_unverified_logs;
pub(super) use repair::RepairWrite;

use anyhow::{Context as _, Result, ensure};
use rime_api::{
  AppendSyncRecord, AppendSyncReply, CheckpointInfo, EpochPart, EpochWraps, ErrorCode, Hex32,
  LogRepairControl, MAX_EPOCH_PARTS, MAX_EPOCH_WRAPS, PublishEpoch, PushMessage, SyncEntry,
  SyncHead, SyncKeyWrap, SyncKeyWraps, SyncRecords,
};
use rime_core::{
  PublicKey,
  device::{TrustAnchor, Wire as _},
  server::{ciphertext_hash, head_of, verify_header},
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde::{Serialize, de::DeserializeOwned};

use super::{
  Clock, CounterKind, CounterUpdate, Database, Device, Id, Operation, Rejection, Scope,
  accounts::{insert_operation, matching_operation},
  enrollments::{account, counter, publish::SqlPublishRegistry},
  recovery::point,
};
use crate::config::JobProtocol;
use staging::Candidate;

pub(crate) enum SyncRequest {
  Repair(LogRepairControl, Operation),
  Append(AppendSyncRecord, Operation),
  Publish(PublishEpoch, Operation),
  Part(u64, EpochPart),
  Wraps(u64, EpochWraps),
  Records(u64),
  ReadPart(u64, u32),
  ReadWraps(u64),
  SelfKeys,
}

struct Session {
  account: Id,
  key: Id,
  now: u64,
  repair: Option<repair::OccupiedRound>,
}

impl Database {
  pub(crate) fn sync_request(
    &mut self,
    key: Id,
    request: SyncRequest,
    clock: &dyn Clock,
  ) -> Result<serde_json::Value> {
    let now = clock.now();
    require(!self.safe_mode, ErrorCode::Unavailable)?;
    if let SyncRequest::Repair(body, op) = request {
      return json(self.log_repair(key, body, &op, now)?);
    }
    let active_only = matches!(
      request,
      SyncRequest::Append(..)
        | SyncRequest::Publish(..)
        | SyncRequest::Part(..)
        | SyncRequest::Wraps(..)
    );
    let (account, device) = self.sync_device(key, now)?;
    let chain_read = matches!(
      request,
      SyncRequest::Records(..) | SyncRequest::ReadPart(..) | SyncRequest::ReadWraps(..)
    );
    if self.repair_publish_pending(account)? {
      require(chain_read, ErrorCode::Unavailable)?;
      self.check_held_repair_reader(account, key, now)?;
      return self.read_repair_chain(account, &request);
    }
    let repair_read = device == Device::Enrolling && chain_read;
    match device {
      Device::Active | Device::RepairBrowser { pairs_ready: true } => {}
      Device::RevocationPending | Device::RepairBrowser { pairs_ready: false } if !active_only => {}
      Device::Creator | Device::Enrolling if matches!(request, SyncRequest::SelfKeys) => {}
      Device::Enrolling if repair_read => {}
      _ => return Err(rejection(ErrorCode::Forbidden).into()),
    }
    if active_only {
      if self.needs_tombstone_retry {
        self.retry_tombstones()?;
      }
      self.expire_kit_revocations(now)?;
      require(
        matches!(
          self.device(&key, now)?,
          Device::Active | Device::RepairBrowser { pairs_ready: true }
        ),
        ErrorCode::Forbidden,
      )?;
    }
    require(
      !self.scopes_closed(&[scope(account, CounterKind::Account)])?,
      ErrorCode::Unavailable,
    )?;
    self.expire_log_repair(account, now)?;
    require(
      self.device(&key, now)? != Device::Revoked,
      ErrorCode::Forbidden,
    )?;
    let repair = self.occupied_repair(account)?;
    if let Some(active) = &repair {
      self.check_repair_scopes(account)?;
      self.check_repair_sync_actor(active, key, &request, now)?;
    } else if repair_read || matches!(device, Device::RepairBrowser { .. }) {
      return Err(rejection(ErrorCode::Forbidden).into());
    }
    let session = Session {
      account,
      key,
      now,
      repair,
    };
    let isolated = self.scopes_closed(&[scope(account, CounterKind::LogHead)])?;
    match request {
      SyncRequest::Repair(..) => unreachable!(),
      SyncRequest::Append(body, op) => json(self.append_sync(&session, body, &op, isolated)?),
      _ if isolated => Err(rejection(ErrorCode::Unavailable).into()),
      SyncRequest::Publish(body, op) => json(self.publish_epoch(&session, body, &op, clock)?),
      SyncRequest::Part(epoch, body) => json(self.stage_part(&session, epoch, &body)?),
      SyncRequest::Wraps(epoch, body) => json(self.stage_wraps(&session, epoch, &body)?),
      SyncRequest::Records(..) | SyncRequest::ReadPart(..) | SyncRequest::ReadWraps(..) => {
        self.read_repair_chain(account, &request)
      }
      SyncRequest::SelfKeys => json(SyncKeyWraps {
        wraps: read_many(
          &self.main,
          "SELECT body FROM sync_wraps WHERE account_id = ?1 AND recipient = ?2 ORDER BY seq",
          params![account, key],
        )?,
      }),
    }
  }

  fn read_repair_chain(&self, account: Id, request: &SyncRequest) -> Result<serde_json::Value> {
    match request {
      SyncRequest::Records(seq) => json(records_after(&self.main, account, *seq)?),
      SyncRequest::ReadPart(seq, index) => json(fetch_part(
        &self.main,
        account,
        checkpoint_seq(*seq)?,
        *index,
      )?),
      SyncRequest::ReadWraps(seq) => {
        let seq = checkpoint_seq(*seq)?;
        require(
          self.main.query_row(
            "SELECT EXISTS (SELECT 1 FROM sync_epochs WHERE account_id = ?1 AND seq = ?2)",
            params![account, seq],
            |r| r.get(0),
          )?,
          ErrorCode::NotFound,
        )?;
        json(SyncKeyWraps {
          wraps: checkpoint_wraps(&self.main, account, seq)?,
        })
      }
      _ => Err(rejection(ErrorCode::Unavailable).into()),
    }
  }

  fn sync_device(&self, key: Id, now: u64) -> Result<(Id, Device)> {
    let device = self.device(&key, now)?;
    require(device != Device::Unknown, ErrorCode::Unauthorized)?;
    require(device != Device::Revoked, ErrorCode::Forbidden)?;
    let account = account(&self.main, &key)?;
    Ok((account, device))
  }

  fn check_write_rule(&self, rule: Option<&Hex32>) -> Result<()> {
    require(
      self.job_protocol != JobProtocol::Shared
        || rule.is_some_and(|rule| *rule == rime_core::sync::current_sync_rules().rules_id),
      ErrorCode::Conflict,
    )
  }

  fn append_sync(
    &mut self,
    session: &Session,
    body: AppendSyncRecord,
    op: &Operation,
    isolated: bool,
  ) -> Result<AppendSyncReply> {
    let Session { account, key, .. } = *session;
    let shared = self.job_protocol == JobProtocol::Shared;
    require(
      shared || body.suppress_push.is_none(),
      ErrorCode::BadRequest,
    )?;
    let suppress_push = body.suppress_push.unwrap_or(false);
    let membership = scope(account, CounterKind::Membership);
    let member_version = u64::try_from(counter(&self.main, membership)?)?;
    let rotation = AppendSyncReply::RotationRequired { member_version };
    if isolated || self.scopes_closed(&[membership])? {
      return Ok(rotation);
    }
    let op_id = body.op_id.to_bytes();
    if let Some(reply) = previous(&self.main, key, op_id, op)? {
      return Ok(reply);
    }
    let record = body.record;
    let header = &record.header;
    self.check_write_rule(header.rules_id.as_ref())?;
    require(
      header.account_id.to_bytes() == account && header.author_key.to_bytes() == key,
      ErrorCode::Forbidden,
    )?;
    require(
      verify_header(header).is_ok()
        && ciphertext_hash(&record.ciphertext).ok() == Some(header.ciphertext_hash.to_bytes()),
      ErrorCode::BadRequest,
    )?;
    let current_head = head(&self.main, account)?;
    let state = epoch_state(&self.main, account)?;
    let reply = if state
      .as_ref()
      .is_none_or(|state| state.epoch != header.epoch || state.member_version != member_version)
    {
      rotation
    } else if let Some(seq) = taken(&self.main, account, &header.unique_tags)? {
      AppendSyncReply::TagTaken { seq }
    } else if current_head.seq.checked_add(1) != Some(header.seq)
      || current_head.hash != header.prev_hash
    {
      AppendSyncReply::Behind {
        head: current_head.seq,
      }
    } else {
      let next = head_of(header);
      let tags = header.unique_tags.clone();
      require(!has_duplicate(&tags), ErrorCode::BadRequest)?;
      let entry = SyncEntry::Record { record };
      let reply = AppendSyncReply::Appended { seq: next.seq };
      let update = log_update(account, &next)?;
      let epoch = state.context("missing epoch")?.epoch;
      self.tracked_with_local(&[update], |tx, local| {
        require(
          Self::device_in(tx, local, &key, session.now)? == Device::Active,
          ErrorCode::Forbidden,
        )?;
        insert_record(
          tx,
          account,
          &next,
          &current_head,
          epoch,
          member_version,
          &entry,
          &tags,
        )?;
        finish_entry(
          tx,
          account,
          &next,
          &tags,
          (!suppress_push).then_some(session.now),
        )?;
        remember(tx, key, op_id, op, &reply)
      })?;
      return Ok(reply);
    };
    remember(&self.main, key, op_id, op, &reply)?;
    Ok(reply)
  }

  fn publish_epoch(
    &mut self,
    session: &Session,
    body: PublishEpoch,
    op: &Operation,
    clock: &dyn Clock,
  ) -> Result<SyncHead> {
    let Session {
      account, key, now, ..
    } = *session;
    require(
      !self.scopes_closed(&[scope(account, CounterKind::Membership)])?,
      ErrorCode::Unavailable,
    )?;
    let op_id = body.op_id.to_bytes();
    if let Some(reply) = previous(&self.main, key, op_id, op)? {
      return Ok(reply);
    }
    require(
      body.checkpoint.author_key.to_bytes() == key
        && body.checkpoint.account_id.to_bytes() == account,
      ErrorCode::Forbidden,
    )?;
    require(
      body.part_count > 0
        && body.part_count <= MAX_EPOCH_PARTS
        && body.wrap_count > 0
        && body.wrap_count <= MAX_EPOCH_WRAPS
        && body.parts_root == body.checkpoint.ciphertext_hash,
      ErrorCode::BadRequest,
    )?;
    let candidate = Candidate::new(
      session,
      body.candidate.to_bytes(),
      body.epoch,
      body.member_version,
      &body.base,
    );
    self.check_write_rule(body.checkpoint.rules_id.as_ref())?;
    if let Some(active) = &session.repair {
      return self.publish_log_repair(session, active, body, op, clock);
    }
    let next = head_of(&body.checkpoint);
    let update = log_update(account, &next)?;
    candidate.check_next(&self.main)?;
    require(candidate.exists(&self.main)?, ErrorCode::Conflict)?;
    let info = checkpoint_info(&body);
    self.tracked_with_local(&[update], |tx, local| {
      require(
        Self::device_in(tx, local, &key, now)? == Device::Active,
        ErrorCode::Forbidden,
      )?;
      candidate.check_next(tx)?;
      let (parts, wraps) = candidate.pieces(tx)?;
      let anchor = match epoch_state(tx, account)? {
        Some(state) => TrustAnchor::from_bytes(&state.anchor)?,
        None => first_anchor(tx, account)?,
      };
      let anchor = anchor
        .check_publish(
          &head(tx, account)?,
          &body.checkpoint,
          &info,
          &parts,
          &wraps,
          &SqlPublishRegistry::new(tx, local, now),
        )
        .map_err(|error| {
          rejection(match error {
            rime_core::Error::Lookup => ErrorCode::Unavailable,
            _ => ErrorCode::Conflict,
          })
        })?;
      let tags: Vec<_> = parts
        .iter()
        .flat_map(|part| part.unique_tags.iter().cloned())
        .collect();
      require(
        !has_duplicate(&tags) && taken(tx, account, &tags)?.is_none(),
        ErrorCode::Conflict,
      )?;
      let entry = SyncEntry::Checkpoint {
        header: body.checkpoint,
        checkpoint: info,
      };
      tx.execute(
        "INSERT INTO sync_entries VALUES (?1, ?2, ?3)",
        params![account, next.seq, serde_json::to_vec(&entry)?],
      )?;
      tx.execute(
        "INSERT INTO sync_epochs VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
          account,
          next.seq,
          body.epoch,
          body.member_version,
          anchor.to_bytes()?.as_slice()
        ],
      )?;
      candidate.promote(tx, next.seq)?;
      finish_entry(tx, account, &next, &tags, Some(session.now))?;
      remember(tx, key, op_id, op, &next)
    })?;
    Ok(next)
  }
}

fn checkpoint_info(body: &PublishEpoch) -> CheckpointInfo {
  CheckpointInfo {
    epoch: body.epoch,
    member_version: body.member_version,
    base: body.base.clone(),
    candidate: body.candidate.clone(),
    part_count: body.part_count,
    wrap_count: body.wrap_count,
    wraps_root: body.wraps_root.clone(),
  }
}

struct EpochState {
  epoch: u64,
  member_version: u64,
  anchor: Vec<u8>,
}

fn epoch_state(db: &Connection, account: Id) -> Result<Option<EpochState>> {
  Ok(db.query_row(
    "SELECT epoch, member_version, anchor FROM sync_epochs WHERE account_id = ?1 ORDER BY seq DESC LIMIT 1",
    [account],
    |r| Ok(EpochState { epoch: r.get(0)?, member_version: r.get(1)?, anchor: r.get(2)? }),
  ).optional()?)
}

pub(super) fn published_membership(db: &Connection, account: Id) -> Result<Option<u64>> {
  Ok(epoch_state(db, account)?.map(|state| state.member_version))
}

pub(super) fn head(db: &Connection, account: Id) -> Result<SyncHead> {
  match point(db, scope(account, CounterKind::LogHead))? {
    None => Ok(SyncHead {
      seq: 0,
      hash: Hex32::from_bytes(&[0; 32]),
    }),
    Some((seq, hash)) => Ok(SyncHead {
      seq: seq.try_into()?,
      hash: Hex32::from_bytes(&hash.as_slice().try_into()?),
    }),
  }
}

fn first_anchor(db: &Connection, id: Id) -> Result<TrustAnchor> {
  let creator = db.query_row(
    "SELECT device_key FROM devices WHERE account_id = ?1 AND initial_creator = 1",
    [id],
    |r| r.get(0),
  )?;
  Ok(TrustAnchor::first(id, PublicKey::from_bytes(creator)?))
}

fn scope(subject: Id, kind: CounterKind) -> Scope {
  Scope { subject, kind }
}

fn log_update(account: Id, next: &SyncHead) -> Result<CounterUpdate> {
  require(next.seq > 0, ErrorCode::BadRequest)?;
  Ok(CounterUpdate {
    scope: scope(account, CounterKind::LogHead),
    version: sql_seq(next.seq)?,
    value: next.hash.to_bytes().to_vec(),
  })
}

#[allow(
  clippy::too_many_arguments,
  reason = "all predicates belong to the conditional insert"
)]
fn insert_record(
  tx: &Connection,
  account: Id,
  next: &SyncHead,
  base: &SyncHead,
  epoch: u64,
  member_version: u64,
  entry: &SyncEntry,
  tags: &[Hex32],
) -> Result<()> {
  let changed = tx.execute(
    "INSERT INTO sync_entries
     SELECT ?1, ?2, ?3
     WHERE EXISTS (SELECT 1 FROM counters
       WHERE subject = ?1 AND kind = ?4 AND version = ?2 - 1 AND value = ?5)
     AND EXISTS (SELECT 1 FROM counters WHERE subject = ?1 AND kind = ?6 AND version = ?7)
     AND EXISTS (SELECT 1 FROM sync_epochs WHERE account_id = ?1 AND epoch = ?8
       AND member_version = ?7 AND seq = (SELECT max(seq) FROM sync_epochs WHERE account_id = ?1))
     AND NOT EXISTS (SELECT 1 FROM sync_tags JOIN json_each(?9) ON tag = json_each.value
       WHERE account_id = ?1)",
    params![
      account,
      next.seq,
      serde_json::to_vec(entry)?,
      CounterKind::LogHead as i64,
      base.hash.to_bytes(),
      CounterKind::Membership as i64,
      member_version,
      epoch,
      serde_json::to_string(tags)?,
    ],
  )?;
  ensure!(changed == 1, "serialized log preconditions changed");
  Ok(())
}

fn finish_entry(
  tx: &Connection,
  account: Id,
  next: &SyncHead,
  tags: &[Hex32],
  push_at: Option<u64>,
) -> Result<()> {
  tx.execute(
    "INSERT INTO sync_tags SELECT ?1, value, ?2 FROM json_each(?3)",
    params![account, next.seq, serde_json::to_string(tags)?],
  )?;
  if let Some(now) = push_at {
    let message = PushMessage::Sync {
      account_id: Hex32::from_bytes(&account),
      head: next.seq,
    };
    tx.execute(
      "INSERT INTO sync_push_outbox (account_id, seq, message, created_at) VALUES (?1, ?2, ?3, ?4)",
      params![account, next.seq, serde_json::to_vec(&message)?, now],
    )?;
  }
  tx.execute(
    "DELETE FROM sync_candidates WHERE account_id = ?1",
    [account],
  )?;
  Ok(())
}

fn taken(db: &Connection, account: Id, tags: &[Hex32]) -> Result<Option<u64>> {
  Ok(db.query_row(
    "SELECT min(seq) FROM sync_tags JOIN json_each(?2) ON tag = json_each.value
     WHERE account_id = ?1",
    params![account, serde_json::to_string(tags)?],
    |r| r.get(0),
  )?)
}

fn has_duplicate(tags: &[Hex32]) -> bool {
  let mut seen = std::collections::HashSet::with_capacity(tags.len());
  tags.iter().any(|tag| !seen.insert(tag.as_str()))
}

fn records_after(db: &Connection, account: Id, seq: u64) -> Result<SyncRecords> {
  let records = read_many(
    db,
    "SELECT entry FROM sync_entries WHERE account_id = ?1 AND seq > ?2 ORDER BY seq LIMIT 256",
    params![account, i64::try_from(seq).unwrap_or(i64::MAX)],
  )?;
  Ok(SyncRecords {
    records,
    head: head(db, account)?,
  })
}

fn fetch_part(db: &Connection, account: Id, seq: i64, index: u32) -> Result<EpochPart> {
  let body: Vec<u8> = db
    .query_row(
      "SELECT body FROM sync_parts WHERE account_id = ?1 AND seq = ?2 AND part_index = ?3",
      params![account, seq, index],
      |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| rejection(ErrorCode::NotFound))?;
  Ok(serde_json::from_slice(&body)?)
}

fn checkpoint_wraps(db: &Connection, account: Id, seq: i64) -> Result<Vec<SyncKeyWrap>> {
  read_many(
    db,
    "SELECT body FROM sync_wraps WHERE account_id = ?1 AND seq = ?2 ORDER BY recipient",
    params![account, seq],
  )
}

fn read_many<T: DeserializeOwned>(
  db: &Connection,
  query: &str,
  args: impl rusqlite::Params,
) -> Result<Vec<T>> {
  let mut stmt = db.prepare(query)?;
  let mut rows = stmt.query(args)?;
  let mut values = Vec::new();
  while let Some(row) = rows.next()? {
    values.push(serde_json::from_slice(row.get_ref(0)?.as_blob()?)?);
  }
  Ok(values)
}

fn previous<T: DeserializeOwned>(
  db: &Connection,
  key: Id,
  id: Id,
  op: &Operation,
) -> Result<Option<T>> {
  matching_operation(db, &key, &id, op)?
    .map_err(rejection)?
    .map(|bytes| serde_json::from_slice(&bytes))
    .transpose()
    .map_err(Into::into)
}

fn remember(
  db: &Connection,
  key: Id,
  id: Id,
  op: &Operation,
  result: &impl Serialize,
) -> Result<()> {
  insert_operation(db, &key, &id, op, &serde_json::to_vec(result)?)
}

fn json(value: impl Serialize) -> Result<serde_json::Value> {
  Ok(serde_json::to_value(value)?)
}

fn sql_seq(seq: u64) -> Result<i64> {
  i64::try_from(seq).map_err(|_| rejection(ErrorCode::BadRequest).into())
}

fn checkpoint_seq(seq: u64) -> Result<i64> {
  i64::try_from(seq).map_err(|_| rejection(ErrorCode::NotFound).into())
}

fn rejection(code: ErrorCode) -> Rejection {
  Rejection(code, None)
}

fn require(condition: bool, code: ErrorCode) -> Result<()> {
  if condition {
    Ok(())
  } else {
    Err(rejection(code).into())
  }
}
