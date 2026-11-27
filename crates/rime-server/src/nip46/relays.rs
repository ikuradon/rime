use std::{
  collections::{BTreeMap, BTreeSet},
  sync::{Arc, Mutex, MutexGuard, PoisonError},
  time::Duration,
};

use nostr::prelude::PublicKey;
use rime_api::{JobStepReply, SessionUpdate};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncGuard, oneshot};

use crate::{
  ports::{RelayHub, RelayRef, Watch, WatchId, WatchOutcome},
  relay::{RelayDestinationPolicy, normalize_relay_candidates},
  store::{
    Clock, Id, Store,
    jobs::{JobAccess, JobError, JobResult, RelayLease},
  },
};

const PREPARE_TIMEOUT: Duration = Duration::from_secs(10);
const ATTEMPT_WINDOW: u64 = 10;
const ACCOUNT_RELAYS: usize = 16;
const ACCOUNT_PREPARATIONS: usize = 2;

type Session = (Id, Id);

/// Shared relay preparation and subscription state for the API and NIP-46 service.
pub struct JobRelays {
  hub: Arc<dyn RelayHub>,
  policy: RelayDestinationPolicy,
  // Serializes watch changes with lease checks, durable completion and
  // reconciliation. DNS, EOSE and publication never hold this lock.
  operations: AsyncMutex<()>,
  state: Mutex<State>,
}

impl std::fmt::Debug for JobRelays {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("JobRelays").finish_non_exhaustive()
  }
}

#[derive(Default)]
struct State {
  preparing: BTreeMap<Id, Preparation>,
  prepared: BTreeMap<Id, (JobAccess, HeldWatch)>,
  confirmed: BTreeMap<Session, HeldWatch>,
  retired: BTreeMap<Id, Vec<HeldWatch>>,
  attempts: BTreeMap<(Id, String), Vec<u64>>,
}

struct Preparation {
  access: JobAccess,
  signer: PublicKey,
  candidates: Vec<String>,
  watch: Option<HeldWatch>,
}

struct HeldWatch {
  hub: Arc<dyn RelayHub>,
  id: WatchId,
  signer: PublicKey,
  since: u64,
  relays: Vec<String>,
}

impl Drop for HeldWatch {
  fn drop(&mut self) {
    self.hub.unwatch(self.id);
  }
}

struct InFlight<'a> {
  runtime: &'a JobRelays,
  job: Id,
}

impl Drop for InFlight<'_> {
  fn drop(&mut self) {
    self.runtime.state().preparing.remove(&self.job);
  }
}

impl JobRelays {
  pub(super) fn new(hub: Arc<dyn RelayHub>, policy: RelayDestinationPolicy) -> Self {
    Self {
      hub,
      policy,
      operations: AsyncMutex::new(()),
      state: Mutex::default(),
    }
  }

  pub(crate) async fn lock(&self) -> AsyncGuard<'_, ()> {
    self.operations.lock().await
  }

  fn state(&self) -> MutexGuard<'_, State> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  fn watch(
    &self,
    signer: PublicKey,
    since: u64,
    relays: Vec<String>,
  ) -> (HeldWatch, oneshot::Receiver<Vec<WatchOutcome>>) {
    let (id, receiver) = self.hub.watch(Watch {
      signer_key: signer,
      since,
      external_relays: relays.clone(),
    });
    (
      HeldWatch {
        hub: self.hub.clone(),
        id,
        signer,
        since,
        relays,
      },
      receiver,
    )
  }

  pub(crate) async fn prepare(
    &self,
    store: &Store,
    clock: Arc<dyn Clock>,
    access: JobAccess,
    candidates: &[String],
  ) -> JobResult<JobStepReply> {
    let job = access.job;
    let candidates = normalize_relay_candidates(candidates).map_err(|_| JobError::Invalid)?;
    let allowed = candidates
      .allowed
      .iter()
      .filter(|url| self.policy.allows_candidate(url))
      .cloned()
      .collect::<Vec<_>>();
    let _flight = {
      let _operation = self.lock().await;
      let lease = store.job_relay_lease(access.clone(), clock.clone()).await?;
      if lease.prepare_seconds == Some(0) {
        return Err(JobError::LeaseLost);
      }
      let signer = PublicKey::from_slice(&lease.signer).map_err(|_| JobError::Invalid)?;
      let now = clock.now();
      let mut state = self.state();
      if state.preparing.contains_key(&job)
        || state
          .preparing
          .values()
          .filter(|pending| pending.access.account == access.account)
          .count()
          >= ACCOUNT_PREPARATIONS
      {
        return Err(JobError::RateLimited(now.saturating_add(1)));
      }
      state.admit(&access, signer, &allowed, now)?;
      state.preparing.insert(
        job,
        Preparation {
          access: access.clone(),
          signer,
          candidates: allowed,
          watch: None,
        },
      );
      InFlight { runtime: self, job }
    };
    let destinations = self.policy.resolve_candidates(candidates).await;
    let (receiver, timeout) = {
      let _operation = self.lock().await;
      let lease = store.job_relay_lease(access.clone(), clock.clone()).await?;
      if lease.prepare_seconds == Some(0) {
        return Err(JobError::LeaseLost);
      }
      let timeout = lease
        .prepare_seconds
        .map_or(PREPARE_TIMEOUT, Duration::from_secs);
      let now = clock.now();
      let mut state = self.state();
      state.prepared.remove(&job);
      let pending = state.preparing.get_mut(&job).ok_or(JobError::LeaseLost)?;
      pending.candidates.clone_from(&destinations.allowed);
      let receiver = if destinations.allowed.is_empty() {
        None
      } else {
        let (watch, receiver) = self.watch(pending.signer, now, destinations.allowed.clone());
        pending.watch = Some(watch);
        Some(receiver)
      };
      (receiver, timeout)
    };
    let outcomes = if let Some(receiver) = receiver {
      tokio::time::timeout(timeout, receiver)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
    } else {
      Vec::new()
    };
    let (ready, failed): (Vec<_>, Vec<_>) = destinations.allowed.into_iter().partition(|url| {
      outcomes.iter().any(|outcome| {
        outcome.ready && matches!(&outcome.relay, RelayRef::External(relay) if relay == url)
      })
    });
    let _operation = self.lock().await;
    store.job_relay_lease(access.clone(), clock).await?;
    let mut state = self.state();
    let watch = state
      .preparing
      .get_mut(&job)
      .and_then(|pending| pending.watch.take());
    if !ready.is_empty() {
      let watch = watch.ok_or(JobError::LeaseLost)?;
      let watch = self.restrict(watch, &ready);
      state.prepared.insert(job, (access, watch));
    }
    Ok(JobStepReply::PrepareRelays {
      ready,
      failed,
      rejected: destinations.rejected,
    })
  }

  fn restrict(&self, watch: HeldWatch, relays: &[String]) -> HeldWatch {
    if watch.relays.len() == relays.len() {
      return watch;
    }
    // Acquire the subset while the original watch is still in place.
    // The hub reuses the live subscriptions, including their since value.
    self.watch(watch.signer, watch.since, relays.to_vec()).0
  }

  pub(crate) fn validate(&self, access: &JobAccess, relays: &[String]) -> JobResult<()> {
    let state = self.state();
    let Some((prepared, watch)) = state.prepared.get(&access.job) else {
      return Err(JobError::Invalid);
    };
    if prepared.lease != access.lease
      || prepared.device != access.device
      || relays.is_empty()
      || relays.iter().collect::<BTreeSet<_>>().len() != relays.len()
      || !relays.iter().all(|url| watch.relays.contains(url))
    {
      return Err(JobError::Invalid);
    }
    Ok(())
  }

  pub(crate) fn discard(&self, job: Id) {
    self.state().discard(job);
  }

  pub(crate) fn completed(
    &self,
    job: Id,
    event: Id,
    lease: RelayLease,
    update: Option<&SessionUpdate>,
  ) {
    let mut state = self.state();
    let session = (lease.signer, lease.client);
    if let Some(update) = update
      && (update.relays.is_some() || update.end.is_some())
    {
      if let Some(old) = state.confirmed.remove(&session) {
        state.retired.entry(event).or_default().push(old);
      }
      if let Some(relays) = &update.relays {
        if let Some((_, watch)) = state.prepared.remove(&job) {
          state
            .confirmed
            .insert(session, self.restrict(watch, relays));
        } else {
          // Validation and completion share the operations lock. If a watch
          // is ever missing here, the committed session remains authoritative.
          tracing::warn!(
            "prepared NIP-46 watch missing after completion; reconciling from storage"
          );
        }
      }
    }
    state.discard(job);
  }

  pub(super) async fn reconcile(&self, store: &Store, clock: Arc<dyn Clock>) -> anyhow::Result<()> {
    let _operation = self.lock().await;
    let desired = store.session_relay_watches().await?;
    let (preparations, retired) = {
      let state = self.state();
      let preparations = state
        .prepared
        .values()
        .map(|(access, _)| access.clone())
        .chain(
          state
            .preparing
            .values()
            .map(|pending| pending.access.clone()),
        )
        .collect();
      let retired = state
        .retired
        .iter()
        .flat_map(|(event, watches)| {
          watches
            .iter()
            .map(move |watch| (*event, watch.signer.to_bytes(), watch.relays.clone()))
        })
        .collect();
      (preparations, retired)
    };
    let (live, publishing) = store
      .relay_watch_lifecycle(preparations, retired, clock.clone())
      .await?;
    let now = clock.now();
    let mut state = self.state();
    state
      .prepared
      .retain(|_, (access, _)| live.contains(&access.lease.lease_id.to_bytes()));
    for pending in state.preparing.values_mut() {
      if !live.contains(&pending.access.lease.lease_id.to_bytes()) {
        pending.watch = None;
        pending.candidates.clear();
      }
    }
    state.retired.retain(|event, _| publishing.contains(event));
    state.prune_attempts(now);
    let mut sessions = BTreeSet::new();
    for (signer, client, relays) in desired {
      if relays.is_empty() {
        continue;
      }
      let session = (signer, client);
      sessions.insert(session);
      if state.confirmed.get(&session).is_some_and(|watch| {
        watch.relays.iter().collect::<BTreeSet<_>>() == relays.iter().collect()
      }) {
        continue;
      }
      let (watch, _) = self.watch(PublicKey::from_slice(&signer)?, now, relays);
      state.confirmed.insert(session, watch);
    }
    state
      .confirmed
      .retain(|session, _| sessions.contains(session));
    Ok(())
  }
}

impl State {
  fn discard(&mut self, job: Id) {
    self.prepared.remove(&job);
    if let Some(pending) = self.preparing.get_mut(&job) {
      pending.watch = None;
      pending.candidates.clear();
    }
  }

  fn admit(
    &mut self,
    access: &JobAccess,
    signer: PublicKey,
    candidates: &[String],
    now: u64,
  ) -> JobResult<()> {
    let occupied: BTreeSet<_> = self
      .confirmed
      .values()
      .chain(self.retired.values().flatten())
      .chain(
        self
          .prepared
          .iter()
          .filter(|(job, _)| **job != access.job)
          .map(|(_, (_, watch))| watch),
      )
      .filter(|watch| watch.signer == signer)
      .flat_map(|watch| watch.relays.iter())
      .chain(
        self
          .preparing
          .values()
          .filter(|pending| pending.signer == signer)
          .flat_map(|pending| &pending.candidates),
      )
      .chain(candidates)
      .collect();
    if occupied.len() > ACCOUNT_RELAYS {
      return Err(JobError::RateLimited(now.saturating_add(1)));
    }
    self.prune_attempts(now);
    let retry = candidates
      .iter()
      .filter_map(|candidate| {
        let attempts = self.attempts.get(&(access.account, candidate.clone()))?;
        (attempts.len() >= 2).then(|| attempts[0] + ATTEMPT_WINDOW)
      })
      .max();
    if let Some(retry) = retry {
      return Err(JobError::RateLimited(retry));
    }
    for candidate in candidates {
      self
        .attempts
        .entry((access.account, candidate.clone()))
        .or_default()
        .push(now);
    }
    Ok(())
  }

  fn prune_attempts(&mut self, now: u64) {
    self.attempts.retain(|_, times| {
      times.retain(|at| at.saturating_add(ATTEMPT_WINDOW) > now);
      !times.is_empty()
    });
  }
}
