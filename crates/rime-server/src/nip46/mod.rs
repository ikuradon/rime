//! Durable NIP-46 intake, device delivery and response publication.

mod relays;
mod snapshot;
#[cfg(test)]
pub(crate) mod tests;

pub use relays::JobRelays;
pub(crate) use snapshot::SessionSnapshot;

use std::{
  collections::{BTreeMap, BTreeSet},
  sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
  },
  time::Duration,
};

use axum::Router;
use futures_util::future::join_all;
use nostr::prelude::{Event, PublicKey};
use rime_api::Nip46Request;
use tokio::{
  sync::Notify,
  task::JoinHandle,
  time::{self, MissedTickBehavior},
};

use crate::{
  observability::{ErrorType, report},
  ports::{self, Inbox, PushSender, PushTarget, RelayHub, RelayRef, Watch, WatchId},
  relay::{self, RelayConfig, RelayDestinationPolicy},
  store::{Clock, Store, jobs::JobError},
};

const INBOX_CAPACITY: usize = 64;
const DELIVERY_BATCH: u32 = 16;

/// Starts the NIP-46 service and returns its router, API relay state and
/// supervised background task.
///
/// # Errors
/// Returns an error if the relay configuration or initial watches cannot load.
pub async fn start(
  store: Store,
  clock: Arc<dyn Clock>,
  sender: Arc<dyn PushSender>,
  config: RelayConfig,
  built_in_url: String,
) -> anyhow::Result<(Router, Arc<JobRelays>, JoinHandle<()>)> {
  let (incoming, inbox) = ports::inbox(INBOX_CAPACITY);
  let policy = RelayDestinationPolicy::from_env()?;
  let hub = Arc::new(relay::RelayHub::new(
    config,
    policy.clone(),
    incoming,
    store.known_clients(),
    store.connect_tickets(),
  )?);
  let router = crate::health_routes().merge(hub.router());
  let relays = Arc::new(JobRelays::new(hub.clone(), policy));
  let service = Service::new(store, clock, hub, sender, built_in_url).await?;
  let mut watches = Watches {
    hub: service.hub.clone(),
    active: BTreeMap::new(),
  };
  service.refresh_watches(&mut watches).await?;
  relays
    .reconcile(&service.store, service.clock.clone())
    .await?;
  let shared = relays.clone();
  let task = tokio::spawn(async move {
    tokio::select! {
      () = service.intake(inbox) => {}
      () = service.maintain(watches, shared) => {}
      () = service.deliver() => {}
      () = service.publish() => {}
    }
  });
  Ok((router, relays, task))
}

struct Service {
  store: Store,
  clock: Arc<dyn Clock>,
  hub: Arc<dyn RelayHub>,
  sender: Arc<dyn PushSender>,
  built_in_url: String,
  nip04: AtomicU64,
  intake_failures: AtomicU64,
}

struct Watches {
  hub: Arc<dyn RelayHub>,
  active: BTreeMap<PublicKey, WatchId>,
}

impl Watches {
  fn reconcile(&mut self, desired: &BTreeSet<PublicKey>, now: u64) {
    self.active.retain(|key, id| {
      if desired.contains(key) {
        return true;
      }
      self.hub.unwatch(*id);
      false
    });
    for &signer_key in desired {
      self.active.entry(signer_key).or_insert_with(|| {
        let (id, _) = self.hub.watch(Watch {
          signer_key,
          external_relays: Vec::new(),
          since: now,
        });
        id
      });
    }
  }
}

impl Drop for Watches {
  fn drop(&mut self) {
    for id in self.active.values() {
      self.hub.unwatch(*id);
    }
  }
}

impl Service {
  async fn new(
    store: Store,
    clock: Arc<dyn Clock>,
    hub: Arc<dyn RelayHub>,
    sender: Arc<dyn PushSender>,
    built_in_url: String,
  ) -> anyhow::Result<Self> {
    // Prepared relays are stored normalized. Use the same spelling for our own relay, so that
    // a configured `/relay/` is still recognized when a session lists it.
    let built_in_url = relay::normalize_relay_candidates(std::slice::from_ref(&built_in_url))
      .ok()
      .and_then(|mut relays| relays.allowed.pop())
      .unwrap_or(built_in_url);
    store.set_job_built_in_relay(built_in_url.clone()).await?;
    Ok(Self {
      store,
      clock,
      hub,
      sender,
      built_in_url,
      nip04: AtomicU64::new(0),
      intake_failures: AtomicU64::new(0),
    })
  }

  async fn intake(&self, mut inbox: Inbox) {
    while let Some(request) = inbox.recv().await {
      let result = self
        .save_request(request.signer, &request.event, &request.relay)
        .await;
      drop(request);
      if matches!(result, Err(JobError::Storage(_) | JobError::Unavailable)) {
        report(ErrorType::JobStorage);
        let failures = self
          .intake_failures
          .fetch_add(1, Ordering::Relaxed)
          .saturating_add(1);
        if failures.is_power_of_two() {
          tracing::warn!(failures, "could not persist incoming NIP-46 requests");
        }
      }
    }
  }

  async fn save_request(
    &self,
    signer: PublicKey,
    event: &Event,
    relay: &RelayRef,
  ) -> Result<(), JobError> {
    if rime_core::nip46::is_nip04_content(&event.content) {
      let dropped = self.nip04.fetch_add(1, Ordering::Relaxed).saturating_add(1);
      if dropped.is_power_of_two() {
        tracing::info!(dropped, "discarded NIP-04-shaped NIP-46 requests");
      }
      return Ok(());
    }
    let url = match relay {
      RelayRef::BuiltIn => &self.built_in_url,
      RelayRef::External(url) => url,
    };
    let request = Nip46Request {
      event: serde_json::from_value(serde_json::to_value(event)?)?,
      relays: vec![url.clone()],
    };
    self
      .store
      .intake_job(
        *signer.as_bytes(),
        request,
        (*relay == RelayRef::BuiltIn).then(|| url.clone()),
        self.clock.clone(),
      )
      .await
  }

  async fn refresh_watches(&self, watches: &mut Watches) -> anyhow::Result<()> {
    let signers = self.store.relay_signers().await?;
    let desired = signers
      .iter()
      .map(|key| PublicKey::from_slice(key))
      .collect::<Result<BTreeSet<_>, _>>()?;
    watches.reconcile(&desired, self.clock.now());
    Ok(())
  }

  async fn maintain(&self, mut watches: Watches, relays: Arc<JobRelays>) {
    let mut interval = ticker();
    loop {
      interval.tick().await;
      if self.refresh_watches(&mut watches).await.is_err() {
        report(ErrorType::JobStorage);
        watches.reconcile(&BTreeSet::new(), self.clock.now());
        tracing::debug!("could not refresh NIP-46 watches");
      }
      // Before the jobs, so that their warnings cover only what stays open.
      if self
        .store
        .maintain_storage(self.clock.clone())
        .await
        .is_err()
      {
        report(ErrorType::JobStorage);
      }
      if self.store.maintain_jobs(self.clock.clone()).await.is_err() {
        report(ErrorType::JobStorage);
        tracing::debug!("could not maintain NIP-46 jobs");
      }
      if relays
        .reconcile(&self.store, self.clock.clone())
        .await
        .is_err()
      {
        report(ErrorType::JobStorage);
        tracing::debug!("could not reconcile NIP-46 session watches");
      }
    }
  }

  async fn deliver(&self) {
    let mut interval = ticker();
    loop {
      due(&mut interval, &self.store.job_wakes().pushes).await;
      self.deliver_once().await;
    }
  }

  async fn deliver_once(&self) {
    let Ok(pushes) = self
      .store
      .take_job_pushes(DELIVERY_BATCH, self.clock.clone())
      .await
    else {
      report(ErrorType::JobStorage);
      return;
    };
    // Creating send receivers starts the work. Keep at most one bounded
    // batch outstanding, including while WebPush waits for its semaphore.
    join_all(
      pushes
        .into_iter()
        .map(|(key, message)| self.sender.send(PushTarget::Device(key), message)),
    )
    .await;
  }

  async fn publish(&self) {
    let mut interval = ticker();
    loop {
      due(&mut interval, &self.store.job_wakes().answers).await;
      self.publish_once().await;
    }
  }

  async fn publish_once(&self) {
    let Ok(entries) = self
      .store
      .take_job_outbox(DELIVERY_BATCH, self.clock.clone())
      .await
    else {
      report(ErrorType::JobStorage);
      return;
    };
    join_all(entries.into_iter().map(|entry| async move {
      let Ok(event) = serde_json::to_value(&entry.event).and_then(serde_json::from_value::<Event>)
      else {
        report(ErrorType::JobStorage);
        tracing::warn!("could not decode stored NIP-46 response");
        return;
      };
      let relay = if entry.built_in || entry.relay == self.built_in_url {
        RelayRef::BuiltIn
      } else {
        RelayRef::External(entry.relay.clone())
      };
      if entry.expires_at <= self.clock.now() {
        return;
      }
      let accepted = self
        .hub
        .publish(Arc::new(event), vec![relay.clone()])
        .await
        .is_ok_and(|results| {
          results
            .iter()
            .any(|result| result.relay == relay && result.accepted)
        });
      if !accepted {
        report(ErrorType::JobPublish);
      } else if self
        .store
        .ack_job_delivery(entry, self.clock.clone())
        .await
        .is_err()
      {
        report(ErrorType::JobPublish);
        tracing::debug!("could not record NIP-46 publication acknowledgment");
      }
    }))
    .await;
  }
}

/// Waits for newly committed work or, as a fallback and for retries, the next tick.
async fn due(interval: &mut time::Interval, wake: &Notify) {
  tokio::select! {
    _ = interval.tick() => {}
    () = wake.notified() => {}
  }
}

fn ticker() -> time::Interval {
  let mut interval = time::interval(Duration::from_secs(1));
  interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
  interval
}
