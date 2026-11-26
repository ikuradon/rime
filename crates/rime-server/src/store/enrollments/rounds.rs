use std::collections::HashMap;

use rime_api::SealedBox;
use rime_core::{
  Zeroizing,
  server::{
    Part2State, ServerCommitState, accept_import, dkg_part1, dkg_part2, dkg_part3, reshare_respond,
  },
};

use super::*;

#[derive(Default)]
pub(in crate::store) struct Rounds(HashMap<Id, (u64, Round)>);

enum Round {
  Dkg(Box<DkgRound>),
  Reshare(Box<ServerCommitState>),
  Bundle(SealedBox, Zeroizing<Vec<u8>>),
}

struct DkgRound {
  first_hash: Id,
  first_reply: EnrollmentReply,
  second_package: Zeroizing<Vec<u8>>,
  state: DkgState,
}

enum DkgState {
  Awaiting(Box<Part2State>),
  Complete(Id),
}

impl Rounds {
  pub(super) fn commit_reshare(&mut self, id: Id, expires: u64, state: ServerCommitState) {
    self
      .0
      .insert(id, (expires, Round::Reshare(Box::new(state))));
  }

  pub(super) fn require_capacity(&self) -> Result<()> {
    if self.0.len() >= GLOBAL_LIMIT as usize {
      return Err(Rejection(ErrorCode::RateLimited, Some(LIFETIME * 1000)).into());
    }
    Ok(())
  }

  pub(super) fn expire(&mut self, now: u64) {
    self.0.retain(|_, (expires, _)| *expires > now);
  }

  pub(super) fn remove(&mut self, id: &Id) {
    self.0.remove(id);
  }

  pub(super) fn contains(&self, id: &Id) -> bool {
    self.0.contains_key(id)
  }

  pub(super) fn bundle(&self, id: Id) -> Result<NewDeviceBundle> {
    let Some((_, Round::Bundle(sealed, from_server))) = self.0.get(&id) else {
      return reject(ErrorCode::EnrollmentClosed);
    };
    Ok(NewDeviceBundle {
      enrollment_id: hex(id),
      sealed_from_source: sealed.clone(),
      from_server: B64::try_from(URL_SAFE_NO_PAD.encode(&**from_server))?,
    })
  }
}

impl Database {
  pub(super) fn dkg_round1(
    &mut self,
    row: &Enrollment,
    package: &B64,
    hash: Id,
  ) -> Result<EnrollmentReply> {
    if row.kind != Kind::Dkg {
      return reject(ErrorCode::Conflict);
    }
    if let Some((_, Round::Dkg(round))) = self.enrollment_rounds.0.get(&row.id) {
      return if round.first_hash == hash {
        Ok(round.first_reply.clone())
      } else {
        reject(ErrorCode::Conflict)
      };
    }
    if row.phase != Phase::Protocol || row.step_hash.is_some() {
      return reject(ErrorCode::EnrollmentClosed);
    }
    self.enrollment_rounds.require_capacity()?;
    let package = input(package)?;
    let ctx = DkgContext {
      account: row.account,
      enrollment_id: row.id,
      purpose: core_purpose(row.purpose),
    };
    let (part1, first) = dkg_part1(&ctx, Role::Server, &mut OsRng)?;
    let (part2, second) =
      dkg_part2(part1, &package).map_err(|_| Rejection(ErrorCode::CheckFailed, None))?;
    let first_reply = EnrollmentReply::DkgRound1 {
      server_package: output(&first)?,
    };
    // The marker prevents another round from starting if the writer loses
    // the in-memory state after exposing the package.
    self.main.execute(
      "UPDATE enrollments SET step_hash = ?2 WHERE id = ?1",
      params![row.id, hash],
    )?;
    let round = DkgRound {
      first_hash: hash,
      first_reply: first_reply.clone(),
      second_package: second.to_bytes()?,
      state: DkgState::Awaiting(Box::new(part2)),
    };
    self
      .enrollment_rounds
      .0
      .insert(row.id, (row.expires, Round::Dkg(Box::new(round))));
    Ok(first_reply)
  }

  pub(super) fn dkg_round2(
    &mut self,
    row: &Enrollment,
    package: &B64,
    hash: Id,
  ) -> Result<EnrollmentReply> {
    if row.kind != Kind::Dkg {
      return reject(ErrorCode::Conflict);
    }
    let package = input(package)?;
    let Some((expires, Round::Dkg(round))) = self.enrollment_rounds.0.remove(&row.id) else {
      return reject(if row.phase == Phase::Protocol && row.step_hash.is_none() {
        ErrorCode::Conflict
      } else {
        ErrorCode::EnrollmentClosed
      });
    };
    let DkgRound {
      first_hash,
      first_reply,
      second_package,
      state,
    } = *round;
    let result = match state {
      DkgState::Awaiting(part2) => {
        let stored = (|| {
          let record =
            dkg_part3(*part2, &package).map_err(|_| Rejection(ErrorCode::CheckFailed, None))?;
          self.persist_pending(row, &record, hash)
        })();
        if let Err(error) = stored {
          self.close_enrollment(&row.id)?;
          return Err(error);
        }
        Ok(())
      }
      DkgState::Complete(previous) if previous == hash => Ok(()),
      DkgState::Complete(_) => reject(ErrorCode::Conflict),
    };
    let reply = EnrollmentReply::DkgRound2 {
      server_package: B64::try_from(URL_SAFE_NO_PAD.encode(&*second_package))?,
    };
    let round = DkgRound {
      first_hash,
      first_reply,
      second_package,
      state: DkgState::Complete(if row.phase == Phase::Protocol {
        hash
      } else {
        row.step_hash.unwrap_or(hash)
      }),
    };
    self
      .enrollment_rounds
      .0
      .insert(row.id, (expires, Round::Dkg(Box::new(round))));
    result?;
    Ok(reply)
  }

  pub(super) fn import_shares(
    &mut self,
    row: &Enrollment,
    payload: &B64,
    hash: Id,
  ) -> Result<EnrollmentReply> {
    if row.kind != Kind::Import {
      return reject(ErrorCode::Conflict);
    }
    if let Some(reply) = accepted_retry(row, hash)? {
      return Ok(reply);
    }
    let record = accept_import(&row.account, &row.id, input(payload)?)
      .map_err(|_| Rejection(ErrorCode::CheckFailed, None))?;
    self.persist_pending(row, &record, hash)
  }

  pub(super) fn reshare_contribution(
    &mut self,
    row: &Enrollment,
    payload: &B64,
    sealed_from_source: SealedBox,
    hash: Id,
  ) -> Result<EnrollmentReply> {
    if row.kind != Kind::Reshare {
      return reject(ErrorCode::Conflict);
    }
    if let Some(reply) = accepted_retry(row, hash)? {
      return Ok(reply);
    }
    if sealed_from_source.sender_key.to_bytes() != row.initiator || sealed_from_source.v != 1 {
      return reject(ErrorCode::BadRequest);
    }
    let delta = input(payload)?;
    let source = row
      .source
      .ok_or_else(|| anyhow::anyhow!("reshare source is absent"))?;
    let old = self.source_share(row, &source)?;
    let Some((_, Round::Reshare(state))) = self.enrollment_rounds.0.remove(&row.id) else {
      self.close_enrollment(&row.id)?;
      return reject(ErrorCode::EnrollmentClosed);
    };
    let result = (|| {
      let (record, for_new) = reshare_respond(&old, *state, delta)
        .map_err(|_| Rejection(ErrorCode::CheckFailed, None))?;
      let bundle = Round::Bundle(sealed_from_source, for_new.to_bytes()?);
      let reply = self.persist_pending(row, &record, hash)?;
      self
        .enrollment_rounds
        .0
        .insert(row.id, (row.expires, bundle));
      Ok(reply)
    })();
    if result.is_err() {
      // The core consumes the commitment state. A new contribution requires a new enrollment.
      self.close_enrollment(&row.id)?;
    }
    result
  }

  fn persist_pending(
    &mut self,
    row: &Enrollment,
    record: &ServerEnrollment,
    hash: Id,
  ) -> Result<EnrollmentReply> {
    let pair = record.info().result_pair.to_bytes();
    let tx = self.main.transaction()?;
    ensure!(tx.execute(
      "UPDATE enrollments SET phase = 'pending', pair_id = ?2, step_hash = ?3 WHERE id = ?1 AND phase = 'protocol'",
      params![row.id, pair, hash],
    )? == 1, "enrollment protocol is no longer open");
    super::super::secrets::put(
      &tx,
      &self.keys,
      &row.id,
      PENDING_RECORD,
      &record.to_bytes()?,
    )?;
    tx.commit()?;
    Ok(EnrollmentReply::Accepted { pair_id: hex(pair) })
  }
}

fn accepted_retry(row: &Enrollment, hash: Id) -> Result<Option<EnrollmentReply>> {
  if row.phase == Phase::Protocol {
    return Ok(None);
  }
  if row.step_hash == Some(hash)
    && let Some(pair) = row.pair
  {
    return Ok(Some(EnrollmentReply::Accepted { pair_id: hex(pair) }));
  }
  reject(ErrorCode::Conflict)
}
