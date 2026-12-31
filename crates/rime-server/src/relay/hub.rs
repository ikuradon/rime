use std::{
  collections::{BTreeMap, HashMap},
  sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, Weak},
};

use axum::Router;
use futures_util::future::join_all;
use nostr::prelude::{Event, Kind, PublicKey};
use tokio::{
  runtime::Handle,
  sync::{mpsc, oneshot},
  time::{Instant, timeout_at},
};
use url::Url;

use crate::ports::{KnownClients, PublishOutcome, RelayRef, Watch, WatchId, WatchOutcome};

use super::{
  ConnectTickets, Relay, RelayConfig, RelayDestinationPolicy, RelayRequest, SignerKeys,
  destination::{normalize, normalize_url},
  external::{OPERATION_TIMEOUT, Peer, Pool, Readiness},
};

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;

const MAX_ACCOUNT_RELAYS: usize = 16;

/// The built-in WebSocket relay and shared external relay pool.
pub struct RelayHub {
  relay: Arc<Relay>,
  signers: Arc<SignerSnapshot>,
  pool: Pool,
  state: Mutex<HubState>,
  runtime: Handle,
}

impl std::fmt::Debug for RelayHub {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("RelayHub").finish_non_exhaustive()
  }
}

impl Drop for RelayHub {
  fn drop(&mut self) {
    self
      .signers
      .0
      .write()
      .unwrap_or_else(PoisonError::into_inner)
      .clear();
  }
}

#[derive(Default)]
pub(super) struct SignerSnapshot(RwLock<BTreeMap<PublicKey, u64>>);

impl SignerSnapshot {
  pub(super) fn since(&self, key: &PublicKey) -> Option<u64> {
    self
      .0
      .read()
      .unwrap_or_else(PoisonError::into_inner)
      .get(key)
      .copied()
  }

  fn set(&self, key: PublicKey, since: Option<u64>) {
    let mut signers = self.0.write().unwrap_or_else(PoisonError::into_inner);
    if let Some(since) = since {
      signers.insert(key, since);
    } else {
      signers.remove(&key);
    }
  }
}

impl SignerKeys for SignerSnapshot {
  fn contains(&self, key: &PublicKey) -> bool {
    self.since(key).is_some()
  }
}

#[derive(Default)]
struct HubState {
  next_id: u64,
  watches: BTreeMap<WatchId, ActiveWatch>,
  accounts: HashMap<PublicKey, Account>,
  peers: HashMap<String, Weak<Peer>>,
}

#[derive(Default)]
struct Account {
  watches: BTreeMap<WatchId, u64>,
  relays: HashMap<String, Weak<AccountPeer>>,
}

impl Account {
  fn is_active(&self) -> bool {
    !self.watches.is_empty() || self.has_relays()
  }

  fn has_relays(&self) -> bool {
    self.relays.values().any(|peer| peer.strong_count() > 0)
  }
}

impl HubState {
  fn prune_accounts(&mut self, signer: PublicKey) {
    if !self.accounts.contains_key(&signer) {
      self.accounts.retain(|_, account| account.is_active());
    }
  }
}

struct AccountPeer(Arc<Peer>);

struct ActiveWatch {
  signer: PublicKey,
  since: u64,
  relays: Vec<Arc<AccountPeer>>,
}

impl RelayHub {
  /// Creates a hub on the current Tokio runtime. Pass the sending half of
  /// [`crate::ports::inbox`]; callers read directly from its receiving half.
  /// The configured connection limit independently bounds inbound and outbound sockets.
  ///
  /// # Errors
  /// Returns an error for invalid limits or when called outside a Tokio runtime.
  pub fn new(
    config: RelayConfig,
    destinations: RelayDestinationPolicy,
    requests: mpsc::Sender<RelayRequest>,
    known: Arc<dyn KnownClients>,
    tickets: Arc<ConnectTickets>,
  ) -> anyhow::Result<Self> {
    config.validate()?;
    anyhow::ensure!(
      config.signer_requests_total_per_second >= 2,
      "the hub requires at least two global requests per second to reserve known-client intake"
    );
    let runtime = Handle::try_current()?;
    let signers = Arc::new(SignerSnapshot::default());
    let relay = Relay::with_hub(config, signers.clone(), requests, known, tickets);
    let relay = Arc::new(relay);
    let pool = Pool::new(relay.clone(), destinations)?;
    Ok(Self {
      relay,
      signers,
      pool,
      state: Mutex::default(),
      runtime,
    })
  }

  /// The built-in `/relay` router with the same inbox and fan-out as this hub.
  /// Serve it with TCP peer connection metadata.
  pub fn router(&self) -> Router {
    self.relay.clone().router()
  }

  fn lock(&self) -> MutexGuard<'_, HubState> {
    self.state.lock().unwrap_or_else(PoisonError::into_inner)
  }

  fn acquire(
    &self,
    state: &mut HubState,
    signer: PublicKey,
    url: &str,
  ) -> Option<Arc<AccountPeer>> {
    if !self.pool.allows_candidate(url) {
      return None;
    }
    state.prune_accounts(signer);
    if let Some(peer) = state
      .accounts
      .get(&signer)
      .and_then(|account| account.relays.get(url))
      .and_then(Weak::upgrade)
    {
      return Some(peer);
    }
    let active = state
      .accounts
      .values()
      .filter(|account| account.has_relays())
      .count();
    let account = state.accounts.entry(signer).or_default();
    account.relays.retain(|_, peer| peer.strong_count() > 0);
    if account.relays.len() >= MAX_ACCOUNT_RELAYS {
      return None;
    }
    let peer = if let Some(peer) = state.peers.get(url).and_then(Weak::upgrade) {
      peer
    } else {
      state.peers.retain(|_, peer| peer.strong_count() > 0);
      let capacity = self.pool.capacity();
      let first = account.relays.is_empty();
      let share = (capacity / (active + 1)).max(1);
      // Additional sockets cannot consume the slots reserved for first routes.
      // Keeping live leases also keeps established sessions reachable.
      let additional_limit = capacity - capacity.div_ceil(4);
      let candidate = Url::parse(url).ok()?;
      let host = candidate.host_str()?;
      let on_host = state
        .peers
        .keys()
        .filter(|other| Url::parse(other).is_ok_and(|other| other.host_str() == Some(host)))
        .count();
      if state.peers.len() >= capacity
        || (!first && (state.peers.len() >= additional_limit || account.relays.len() >= share))
        || on_host >= self.relay.config.max_connections_per_ip
      {
        return None;
      }
      let peer = self.pool.start(&self.runtime, url.to_owned());
      state.peers.insert(url.to_owned(), Arc::downgrade(&peer));
      peer
    };
    let lease = Arc::new(AccountPeer(peer));
    account
      .relays
      .insert(url.to_owned(), Arc::downgrade(&lease));
    Some(lease)
  }

  fn remove_watch(&self, state: &mut HubState, id: WatchId) {
    let Some(watch) = state.watches.remove(&id) else {
      return;
    };
    if let Some(account) = state.accounts.get_mut(&watch.signer) {
      account.watches.remove(&id);
      self
        .signers
        .set(watch.signer, account.watches.values().copied().min());
    }
    for peer in watch.relays {
      peer.0.remove(watch.signer, id, watch.since);
    }
    if state
      .accounts
      .get(&watch.signer)
      .is_some_and(|account| !account.is_active())
    {
      state.accounts.remove(&watch.signer);
    }
  }
}

impl crate::ports::RelayHub for RelayHub {
  fn watch(&self, watch: Watch) -> (WatchId, oneshot::Receiver<Vec<WatchOutcome>>) {
    let mut state = self.lock();
    let id = WatchId(state.next_id);
    state.next_id += 1;
    let signer = watch.signer_key;
    state.prune_accounts(signer);
    let account = state.accounts.entry(signer).or_default();
    account.watches.insert(id, watch.since);
    self
      .signers
      .set(signer, account.watches.values().copied().min());

    let prepared = normalize(&watch.external_relays);
    let (candidates, rejected) = prepared.map_or_else(
      |_| (Vec::new(), watch.external_relays),
      |result| (result.allowed, result.rejected),
    );
    let mut relays = Vec::new();
    let mut waits = Vec::new();
    for url in candidates {
      let ready = self.acquire(&mut state, signer, &url).and_then(|peer| {
        let ready = peer.0.add(signer, id, watch.since)?;
        relays.push(peer);
        Some(ready)
      });
      waits.push((url, ready));
    }
    waits.extend(rejected.into_iter().map(|url| (url, None)));
    state.watches.insert(
      id,
      ActiveWatch {
        signer,
        since: watch.since,
        relays,
      },
    );
    drop(state);

    let mut outcomes = vec![WatchOutcome {
      relay: RelayRef::BuiltIn,
      ready: true,
    }];
    let (send, receive) = oneshot::channel();
    if waits.is_empty() {
      let _ = send.send(outcomes);
    } else {
      let deadline = Instant::now() + OPERATION_TIMEOUT;
      self.runtime.spawn(async move {
        outcomes.extend(
          join_all(waits.into_iter().map(|(url, ready)| async move {
            let ready = if let Some(mut ready) = ready {
              timeout_at(
                deadline,
                ready.wait_for(|state| match *state {
                  Readiness::Ready(since) => since <= watch.since,
                  Readiness::Pending => false,
                  Readiness::Failed => true,
                }),
              )
              .await
              .is_ok_and(|result| result.is_ok_and(|state| matches!(*state, Readiness::Ready(_))))
            } else {
              false
            };
            WatchOutcome {
              relay: RelayRef::External(url),
              ready,
            }
          }))
          .await,
        );
        let _ = send.send(outcomes);
      });
    }
    (id, receive)
  }

  fn unwatch(&self, id: WatchId) {
    self.remove_watch(&mut self.lock(), id);
  }

  fn unwatch_key(&self, signer_key: &PublicKey) {
    let mut state = self.lock();
    if let Some(account) = state.accounts.get(signer_key) {
      let ids: Vec<_> = account.watches.keys().copied().collect();
      for id in ids {
        self.remove_watch(&mut state, id);
      }
    }
  }

  fn publish(
    &self,
    event: Arc<Event>,
    targets: Vec<RelayRef>,
  ) -> oneshot::Receiver<Vec<PublishOutcome>> {
    let mut state = self.lock();
    let (send, receive) = oneshot::channel();
    let deadline = Instant::now() + OPERATION_TIMEOUT;
    let pending: Vec<_> = targets
      .into_iter()
      .map(|relay| {
        let result = match &relay {
          _ if event.kind != Kind::NostrConnect => Err("only kind 24133 can be published"),
          RelayRef::BuiltIn => {
            self.relay.connections.forward(&event);
            Ok(None)
          }
          RelayRef::External(url) => normalize_url(url)
            .and_then(|url| self.acquire(&mut state, event.pubkey, &url))
            .ok_or("external relay refused by policy or connection limit")
            .and_then(|peer| {
              let reply = peer.0.publish(event.clone(), deadline)?;
              Ok(Some((peer, reply)))
            }),
        };
        (relay, result)
      })
      .collect();
    drop(state);
    self.runtime.spawn(async move {
      let outcomes = join_all(pending.into_iter().map(|(relay, pending)| async move {
        let (accepted, message) = match pending {
          Ok(Some((_peer, reply))) => match timeout_at(deadline, reply).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => (false, "external relay disconnected".into()),
            Err(_) => (false, "external relay publish timed out".into()),
          },
          Ok(None) => (true, String::new()),
          Err(message) => (false, message.into()),
        };
        PublishOutcome {
          relay,
          accepted,
          message,
        }
      }))
      .await;
      let _ = send.send(outcomes);
    });
    receive
  }
}
