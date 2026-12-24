use std::{
  collections::{BTreeMap, BTreeSet, HashMap},
  net::IpAddr,
  sync::{Arc, Mutex, MutexGuard, PoisonError},
  time::Duration,
};

use futures_util::{SinkExt as _, StreamExt as _};
use nostr::prelude::{Event, EventId, PublicKey, Timestamp};
use rustls::{ClientConfig, RootCertStore, pki_types::ServerName};
use serde_json::{Value, json, value::RawValue};
use tokio::{
  net::TcpStream,
  runtime::Handle,
  sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
  task::JoinHandle,
  time::{Instant, interval, sleep_until, timeout},
};
use tokio_rustls::{TlsConnector, client::TlsStream};
use tokio_tungstenite::{
  WebSocketStream, client_async_with_config,
  tungstenite::{Message, protocol::WebSocketConfig},
};
use url::{Host, Url};

use crate::ports::WatchId;

use super::{Relay, RelayDestinationPolicy, protocol, rate::TokenBucket};

pub(super) const OPERATION_TIMEOUT: Duration = Duration::from_millis(9_500);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const RETRY_INTERVAL: Duration = Duration::from_secs(5);
const MAX_RETRY_INTERVAL: Duration = Duration::from_mins(5);
const INVALID_EVENT_COOLDOWN: Duration = Duration::from_secs(30);
const STABLE_CONNECTION: Duration = Duration::from_secs(30);
const RETRY_MEMORY: Duration = Duration::from_secs(30);
const INVALID_EVENT_LIMIT: u8 = 3;
/// For connected apps and for all other senders, each.
const VERIFICATION_BUDGET_MULTIPLIER: u32 = 8;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const PUBLISH_SLOTS: usize = 64;
const RETRY_SLOTS: usize = 65_536;
const PING_INTERVAL: Duration = Duration::from_secs(30);
const MIN_RECEIVE_LIMIT: usize = 4 * 1024 * 1024;
// Keep a spare subscription for replacing any batch on a relay limited to 20.
const BATCHES: usize = 19;
const SIGNERS_PER_BATCH: usize = 64;

type Socket = WebSocketStream<TlsStream<TcpStream>>;
type Desired = HashMap<PublicKey, Demand>;

pub(super) struct Pool {
  transport: Arc<Transport>,
  slots: Arc<Semaphore>,
}

struct Transport {
  relay: Arc<Relay>,
  policy: RelayDestinationPolicy,
  tls: TlsConnector,
  loopback_tls: Option<TlsConnector>,
  retries: Mutex<RetryBudget>,
}

#[derive(Default)]
struct RetryBudget {
  entries: HashMap<String, RetryEntry>,
  prune_at: Option<Instant>,
}

struct RetryEntry {
  next: Instant,
  backoff: Duration,
}

#[derive(Clone, Copy, Debug)]
struct Reservation {
  next: Instant,
  following: Duration,
}

impl RetryBudget {
  fn prune(&mut self, now: Instant) {
    if self.prune_at.is_none_or(|prune_at| prune_at <= now) {
      self
        .entries
        .retain(|_, entry| entry.next + RETRY_MEMORY > now);
      self.prune_at = Some(now + Duration::from_secs(1));
    }
  }

  fn reserve(&mut self, url: &str, now: Instant, jitter: u32) -> Result<Reservation, Instant> {
    self.prune(now);
    let mut backoff = RETRY_INTERVAL;
    if let Some(entry) = self.entries.get(url) {
      if entry.next > now {
        return Err(entry.next);
      }
      if entry.next + RETRY_MEMORY > now {
        backoff = entry.backoff;
      }
    }
    if self.entries.len() >= RETRY_SLOTS && !self.entries.contains_key(url) {
      return Err(now + Duration::from_secs(1));
    }
    // Record the full retry delay before dialing. Dropping the peer can cancel
    // the connect future without running any of the disconnect handling.
    let next = now + reconnect_delay(backoff, jitter);
    let following = (backoff * 2).min(MAX_RETRY_INTERVAL);
    self.entries.insert(
      url.to_owned(),
      RetryEntry {
        next,
        backoff: following,
      },
    );
    Ok(Reservation { next, following })
  }

  fn disconnected(
    &mut self,
    url: &str,
    now: Instant,
    reservation: Reservation,
    uptime: Duration,
    invalid_events: bool,
  ) -> Instant {
    let stable = uptime >= STABLE_CONNECTION;
    let cooldown = if invalid_events {
      INVALID_EVENT_COOLDOWN
    } else {
      Duration::ZERO
    };
    let (next, backoff) = if stable {
      (now + cooldown, RETRY_INTERVAL)
    } else {
      (reservation.next.max(now + cooldown), reservation.following)
    };
    // Only the attempt that scheduled a deadline may reset or extend it.
    if stable || invalid_events {
      self.prune(now);
      if let Some(entry) = self.entries.get_mut(url) {
        if entry.next == reservation.next {
          *entry = RetryEntry { next, backoff };
        }
      } else if self.entries.len() < RETRY_SLOTS {
        self
          .entries
          .insert(url.to_owned(), RetryEntry { next, backoff });
      }
    }
    next
  }
}

fn reconnect_delay(base: Duration, jitter: u32) -> Duration {
  // Leave room for jitter even at the cap. The longest delay is five minutes.
  let floor = base.min(MAX_RETRY_INTERVAL * 4 / 5);
  floor + floor / 4 * jitter / u32::MAX
}

impl Pool {
  pub(super) fn new(relay: Arc<Relay>, policy: RelayDestinationPolicy) -> anyhow::Result<Self> {
    anyhow::ensure!(
      relay.config.max_connections <= Semaphore::MAX_PERMITS,
      "external connection limit exceeds semaphore capacity"
    );
    let tls = tls_connector(RootCertStore::from_iter(
      webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
    ))?;
    let loopback_tls = policy
      .loopback_ca
      .as_ref()
      .map(|ca| {
        let mut roots = RootCertStore::empty();
        roots.add(ca.clone())?;
        tls_connector(roots)
      })
      .transpose()?;
    let slots = Arc::new(Semaphore::new(relay.config.max_connections));
    let transport = Arc::new(Transport {
      relay,
      policy,
      tls,
      loopback_tls,
      retries: Mutex::default(),
    });
    Ok(Self { transport, slots })
  }

  pub(super) fn allows_candidate(&self, url: &str) -> bool {
    self.transport.policy.allows_candidate(url)
  }

  pub(super) fn capacity(&self) -> usize {
    self.transport.relay.config.max_connections
  }

  pub(super) fn start(&self, runtime: &Handle, url: String) -> Arc<Peer> {
    let slots = self.slots.clone();
    let (desired, subscriptions) = watch::channel(Desired::new());
    let (publish, commands) = mpsc::channel(PUBLISH_SLOTS);
    let connection = Arc::new(PeerConnection {
      transport: self.transport.clone(),
      url,
      activity: Mutex::new(PeerActivity::Unconnected),
    });
    let active = connection.clone();
    let worker = runtime.spawn(async move {
      let Ok(_slot) = slots.acquire_owned().await else {
        return;
      };
      active.transport.run(&active, subscriptions, commands).await;
    });
    Arc::new(Peer {
      desired,
      publish,
      publish_slots: Arc::new(Semaphore::new(PUBLISH_SLOTS)),
      connection,
      worker,
    })
  }

  #[cfg(test)]
  #[allow(clippy::unwrap_used)]
  pub(super) fn use_test_root(&mut self, root: rustls::pki_types::CertificateDer<'static>) {
    let mut roots = RootCertStore::empty();
    roots.add(root).unwrap();
    Arc::get_mut(&mut self.transport).unwrap().tls = tls_connector(roots).unwrap();
  }
}

fn tls_connector(roots: RootCertStore) -> anyhow::Result<TlsConnector> {
  let config =
    ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
      .with_safe_default_protocol_versions()?
      .with_root_certificates(roots)
      .with_no_client_auth();
  Ok(TlsConnector::from(Arc::new(config)))
}

pub(super) struct Peer {
  desired: watch::Sender<Desired>,
  publish: mpsc::Sender<Publish>,
  publish_slots: Arc<Semaphore>,
  connection: Arc<PeerConnection>,
  worker: JoinHandle<()>,
}

impl Drop for Peer {
  fn drop(&mut self) {
    // Finish the reservation before the hub can start a replacement peer.
    // Aborting the task alone does not run the socket's disconnect path.
    self.connection.finish(PeerActivity::Stopped, false);
    self.worker.abort();
  }
}

struct PeerConnection {
  transport: Arc<Transport>,
  url: String,
  activity: Mutex<PeerActivity>,
}

enum PeerActivity {
  Unconnected,
  Connected {
    since: Instant,
    reservation: Reservation,
  },
  Stopped,
}

impl PeerConnection {
  fn activity(&self) -> MutexGuard<'_, PeerActivity> {
    self.activity.lock().unwrap_or_else(PoisonError::into_inner)
  }

  fn finish(&self, state: PeerActivity, invalid_events: bool) -> Option<Instant> {
    let mut activity = self.activity();
    if matches!(*activity, PeerActivity::Stopped) {
      return None;
    }
    let PeerActivity::Connected { since, reservation } = std::mem::replace(&mut *activity, state)
    else {
      return None;
    };
    let now = Instant::now();
    Some(
      self
        .transport
        .retries
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .disconnected(
          &self.url,
          now,
          reservation,
          now.duration_since(since),
          invalid_events,
        ),
    )
  }
}

#[derive(Clone, Copy)]
pub(super) enum Readiness {
  Pending,
  Ready(u64),
  Failed,
}

struct Demand {
  batch: usize,
  watches: BTreeSet<(u64, WatchId)>,
  ready: watch::Sender<Readiness>,
}

impl Demand {
  fn since(&self) -> Option<u64> {
    self.watches.first().map(|&(since, _)| since)
  }
}

struct Publish {
  event: Arc<Event>,
  expires: Instant,
  reply: oneshot::Sender<(bool, String)>,
  _slot: OwnedSemaphorePermit,
}

impl Peer {
  pub(super) fn add(
    &self,
    signer: PublicKey,
    id: WatchId,
    since: u64,
  ) -> Option<watch::Receiver<Readiness>> {
    // send_modify has no return value, so capture the receiver while the entry is locked.
    let mut receiver = None;
    self.desired.send_modify(|subscriptions| {
      let batch = if let Some(demand) = subscriptions.get(&signer) {
        demand.batch
      } else {
        let mut batches = [(0, false); BATCHES];
        for demand in subscriptions.values() {
          let (size, failed) = &mut batches[demand.batch];
          *size += 1;
          *failed |= matches!(*demand.ready.borrow(), Readiness::Failed);
        }
        let Some((batch, _)) = batches
          .iter()
          .enumerate()
          .filter(|(_, (size, _))| *size < SIGNERS_PER_BATCH)
          .min_by_key(|(_, (_, failed))| *failed)
        else {
          return;
        };
        batch
      };
      let demand = subscriptions.entry(signer).or_insert_with(|| Demand {
        batch,
        watches: BTreeSet::new(),
        ready: watch::Sender::new(Readiness::Pending),
      });
      demand.watches.insert((since, id));
      demand.ready.send_if_modified(|ready| {
        if matches!(ready, Readiness::Failed) {
          *ready = Readiness::Pending;
          true
        } else {
          false
        }
      });
      receiver = Some(demand.ready.subscribe());
    });
    receiver
  }

  pub(super) fn remove(&self, signer: PublicKey, id: WatchId, since: u64) {
    self.desired.send_modify(|subscriptions| {
      if let Some(demand) = subscriptions.get_mut(&signer) {
        demand.watches.remove(&(since, id));
        if demand.watches.is_empty() {
          subscriptions.remove(&signer);
        }
      }
    });
  }

  pub(super) fn publish(
    &self,
    event: Arc<Event>,
    expires: Instant,
  ) -> Result<oneshot::Receiver<(bool, String)>, &'static str> {
    let slot = self
      .publish_slots
      .clone()
      .try_acquire_owned()
      .map_err(|_| "external relay publish capacity reached")?;
    let (reply, receive) = oneshot::channel();
    self
      .publish
      .try_send(Publish {
        event,
        expires,
        reply,
        _slot: slot,
      })
      .map_err(|_| "external relay publish queue unavailable")?;
    Ok(receive)
  }
}

impl Transport {
  async fn connect(&self, url: &str, attempt: usize) -> anyhow::Result<(Socket, IpAddr)> {
    self
      .connect_with(url, attempt, crate::net::resolve_host)
      .await
  }

  async fn connect_with(
    &self,
    url: &str,
    attempt: usize,
    resolve: impl AsyncFnOnce(Host<&str>, u16) -> std::io::Result<Vec<std::net::SocketAddr>>,
  ) -> anyhow::Result<(Socket, IpAddr)> {
    let addresses = self.policy.addresses_with(url, resolve).await?;
    let addr = addresses[attempt % addresses.len()];
    let parsed = Url::parse(url)?;
    let host = parsed
      .host()
      .ok_or_else(|| anyhow::anyhow!("missing relay host"))?;
    let connector = if self.policy.uses_loopback_ca(&host) {
      self
        .loopback_tls
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("loopback Relay CA is disabled"))?
    } else {
      &self.tls
    };
    let name = match host {
      Host::Domain(name) => ServerName::try_from(name.to_owned())?,
      Host::Ipv4(ip) => ServerName::IpAddress(IpAddr::from(ip).into()),
      Host::Ipv6(ip) => ServerName::IpAddress(IpAddr::from(ip).into()),
    };
    // Connect to the checked address, but validate the certificate against the URL host.
    let tcp = TcpStream::connect(addr).await?;
    let tls = connector.connect(name, tcp).await?;
    // An external Relay adds its own EVENT envelope. Leave room for it
    // and for discarding larger events without losing the shared socket.
    let limit = MIN_RECEIVE_LIMIT.max(self.relay.config.max_message_bytes.saturating_add(128));
    let config = WebSocketConfig::default()
      .max_frame_size(Some(limit))
      .max_message_size(Some(limit));
    // The handshake on an existing stream never follows redirects.
    let (socket, _) = client_async_with_config(url, tls, Some(config)).await?;
    Ok((socket, addr.ip()))
  }

  async fn run(
    &self,
    peer: &PeerConnection,
    mut desired: watch::Receiver<Desired>,
    mut commands: mpsc::Receiver<Publish>,
  ) {
    let url = &peer.url;
    let mut attempt = 0;
    let mut consecutive_failures = 0;
    loop {
      let jitter = crate::kms::random().map_or(0, u32::from_ne_bytes);
      let reservation = {
        let activity = peer.activity();
        if matches!(*activity, PeerActivity::Stopped) {
          return;
        }
        self
          .retries
          .lock()
          .unwrap_or_else(PoisonError::into_inner)
          .reserve(url, Instant::now(), jitter)
      };
      let reservation = match reservation {
        Ok(reservation) => reservation,
        Err(next) => {
          sleep_until(next).await;
          continue;
        }
      };
      if let Ok(Ok((socket, ip))) = timeout(CONNECT_TIMEOUT, self.connect(url, attempt)).await {
        consecutive_failures = 0;
        {
          let mut activity = peer.activity();
          if matches!(*activity, PeerActivity::Stopped) {
            return;
          }
          *activity = PeerActivity::Connected {
            since: Instant::now(),
            reservation,
          };
        }
        let invalid_events = {
          let _connected =
            crate::observability::relay_connected(crate::observability::RelayDirection::Outbound);
          Connection::new(socket, ip, &self.relay.config)
            .run(self, url, &mut desired, &mut commands)
            .await
        };
        let Some(next) = peer.finish(PeerActivity::Unconnected, invalid_events) else {
          return;
        };
        if invalid_events {
          set_readiness(&desired, Readiness::Failed);
          sleep_until(next).await;
        }
        set_readiness(&desired, Readiness::Pending);
      } else {
        crate::observability::report(crate::observability::ErrorType::RelayConnect);
        while let Ok(command) = commands.try_recv() {
          let _ = command
            .reply
            .send((false, "external relay connection failed".into()));
        }
        consecutive_failures = (consecutive_failures + 1).min(2);
        if consecutive_failures >= 2 {
          set_readiness(&desired, Readiness::Failed);
        }
      }
      attempt = attempt.wrapping_add(1);
    }
  }
}

fn set_readiness(desired: &watch::Receiver<Desired>, state: Readiness) {
  for demand in desired.borrow().values() {
    demand.ready.send_replace(state);
  }
}

struct Connection {
  socket: Socket,
  ip: IpAddr,
  clock_skew: u32,
  next_id: u64,
  live: HashMap<usize, Subscription>,
  /// By signer and whether the author, as claimed, is connected to it. Senders that are not
  /// connected cannot use up what the connected apps need.
  event_rates: HashMap<(PublicKey, bool), TokenBucket>,
  verification_rates: [TokenBucket; 2],
  invalid_events: u8,
  pending: HashMap<EventId, Vec<Publish>>,
}

type Members = BTreeMap<PublicKey, (u64, watch::Sender<Readiness>)>;

struct Subscription {
  id: u64,
  since: u64,
  members: Members,
  previous: Option<(u64, Members)>,
  failures: u32,
  expedited: bool,
  status: SubscriptionStatus,
}

enum SubscriptionStatus {
  Awaiting(Instant),
  Ready,
  Retry(Instant),
}

impl Connection {
  fn new(socket: Socket, ip: IpAddr, config: &super::RelayConfig) -> Self {
    Self {
      socket,
      ip,
      clock_skew: config.signer_request_clock_skew_seconds,
      next_id: 0,
      live: HashMap::new(),
      event_rates: HashMap::new(),
      verification_rates: [(); 2].map(|()| {
        TokenBucket::new(
          Instant::now(),
          config
            .messages_per_second
            .saturating_mul(VERIFICATION_BUDGET_MULTIPLIER),
        )
      }),
      invalid_events: 0,
      pending: HashMap::new(),
    }
  }

  async fn run(
    mut self,
    transport: &Transport,
    url: &str,
    desired: &mut watch::Receiver<Desired>,
    commands: &mut mpsc::Receiver<Publish>,
  ) -> bool {
    let write_timeout = transport.relay.config.write_timeout();
    let mut tick = interval(Duration::from_millis(250));
    let mut next_ping = Instant::now() + PING_INTERVAL;
    let mut last_read = Instant::now();
    loop {
      let result = tokio::select! {
        incoming = self.socket.next() => {
          let Some(Ok(message)) = incoming else { break };
          last_read = Instant::now();
          match message {
            Message::Text(text) => {
              self.received(&transport.relay, url, desired, text.as_str());
              if self.invalid_events >= INVALID_EVENT_LIMIT {
                return true;
              }
              Ok(())
            }
            Message::Close(_) => break,
            Message::Ping(_) => timeout(write_timeout, self.socket.flush()).await.map_err(anyhow::Error::from).and_then(|result| result.map_err(anyhow::Error::from)),
            _ => Ok(()),
          }
        }
        changed = desired.changed() => {
          if changed.is_err() { break; }
          self.reconcile(desired, write_timeout).await
        }
        command = commands.recv() => {
          let Some(command) = command else { break };
          self.send_event(command, write_timeout).await
        }
        _ = tick.tick() => {
          let now = Instant::now();
          if now.duration_since(last_read) >= PING_INTERVAL * 3 { break; }
          self.maintain(desired, now, &mut next_ping, write_timeout).await
        }
      };
      if result.is_err() {
        break;
      }
    }
    false
  }

  async fn maintain(
    &mut self,
    desired: &watch::Receiver<Desired>,
    now: Instant,
    next_ping: &mut Instant,
    write_timeout: Duration,
  ) -> anyhow::Result<()> {
    self.pending.retain(|_, commands| {
      commands.retain(|command| command.expires > now);
      !commands.is_empty()
    });
    let mut timed_out = Vec::new();
    for subscription in self.live.values_mut() {
      if matches!(subscription.status, SubscriptionStatus::Awaiting(deadline) if deadline <= now) {
        subscription.mark_failed(desired, now);
        timed_out.push(subscription.id);
      }
    }
    for id in timed_out {
      self
        .send(json!(["CLOSE", id.to_string()]), write_timeout)
        .await?;
    }
    self.reconcile(desired, write_timeout).await?;
    if now >= *next_ping {
      *next_ping = now + PING_INTERVAL;
      timeout(
        write_timeout,
        self.socket.send(Message::Ping(Vec::new().into())),
      )
      .await??;
    }
    Ok(())
  }

  async fn reconcile(
    &mut self,
    desired: &watch::Receiver<Desired>,
    write_timeout: Duration,
  ) -> anyhow::Result<()> {
    let now = Instant::now();
    let mut batches: [Members; BATCHES] = std::array::from_fn(|_| BTreeMap::new());
    {
      let desired = desired.borrow();
      self
        .event_rates
        .retain(|(signer, _), _| desired.contains_key(signer));
      for (&signer, demand) in desired.iter() {
        if let Some(since) = demand.since() {
          batches[demand.batch].insert(signer, (since, demand.ready.clone()));
        }
      }
    }
    for (batch, members) in batches.into_iter().enumerate() {
      let Some(since) = members.values().map(|(since, _)| *since).min() else {
        if let Some(old) = self.live.remove(&batch)
          && !matches!(old.status, SubscriptionStatus::Retry(_))
        {
          self
            .send(json!(["CLOSE", old.id.to_string()]), write_timeout)
            .await?;
        }
        continue;
      };
      let mut expedite = false;
      if let Some(live) = self.live.get(&batch)
        && match live.status {
          SubscriptionStatus::Awaiting(_) => true,
          SubscriptionStatus::Retry(at) => {
            expedite = now < at
              && !live.expedited
              && members
                .keys()
                .any(|signer| !live.members.contains_key(signer));
            now < at && !expedite
          }
          SubscriptionStatus::Ready => live.covers(&members),
        }
      {
        continue;
      }
      self.next_id += 1;
      let id = self.next_id;
      let edge = Timestamp::now()
        .as_secs()
        .saturating_sub(u64::from(self.clock_skew));
      let signers: Vec<_> = members.keys().collect();
      self
        .send(
          json!(["REQ", id.to_string(), {
            "kinds": [24133], "#p": signers, "since": since.max(edge)
          }]),
          write_timeout,
        )
        .await?;
      let mut subscription = Subscription {
        id,
        since,
        members,
        previous: None,
        failures: 0,
        expedited: expedite,
        status: SubscriptionStatus::Awaiting(Instant::now() + REQUEST_TIMEOUT),
      };
      if let Some(old) = self.live.remove(&batch) {
        subscription.failures = old.failures;
        subscription.expedited |= old.expedited;
        if !matches!(old.status, SubscriptionStatus::Retry(_)) {
          self
            .send(json!(["CLOSE", old.id.to_string()]), write_timeout)
            .await?;
          // Events already queued under the old ID can arrive before the new EOSE.
          subscription.previous = Some((old.id, old.members));
        }
      }
      for (since, ready) in subscription.members.values() {
        ready.send_if_modified(|state| {
          if matches!(*state, Readiness::Ready(covered) if covered <= *since) {
            return false;
          }
          *state = Readiness::Pending;
          true
        });
      }
      self.live.insert(batch, subscription);
    }
    Ok(())
  }

  async fn send_event(&mut self, command: Publish, write_timeout: Duration) -> anyhow::Result<()> {
    if command.expires > Instant::now() {
      let id = command.event.id;
      if !self.pending.contains_key(&id) {
        self
          .send(json!(["EVENT", &*command.event]), write_timeout)
          .await?;
      }
      self.pending.entry(id).or_default().push(command);
    }
    Ok(())
  }

  async fn send(&mut self, message: Value, deadline: Duration) -> anyhow::Result<()> {
    timeout(
      deadline,
      self.socket.send(Message::text(message.to_string())),
    )
    .await??;
    Ok(())
  }

  fn received(&mut self, relay: &Relay, url: &str, desired: &watch::Receiver<Desired>, text: &str) {
    let Ok(parts) = serde_json::from_str::<Vec<&RawValue>>(text) else {
      return;
    };
    match parts.as_slice() {
      [command, id, event] if token(command, "EVENT") => {
        self.receive_event(relay, url, desired, id, event);
      }
      [command, id] if token(command, "EOSE") => {
        if let Some(subscription) = self.subscription(id)
          && matches!(subscription.status, SubscriptionStatus::Awaiting(_))
        {
          subscription.status = SubscriptionStatus::Ready;
          subscription.failures = 0;
          subscription.expedited = false;
          subscription.previous = None;
          subscription.set_readiness(desired, Readiness::Ready(subscription.since));
        }
      }
      [command, id, _] if token(command, "CLOSED") => {
        if let Some(subscription) = self.subscription(id) {
          subscription.mark_failed(desired, Instant::now());
        }
      }
      [command, id, accepted, message] if token(command, "OK") => {
        if let (Ok(id), Ok(accepted), Ok(message)) = (
          serde_json::from_str::<EventId>(id.get()),
          serde_json::from_str::<bool>(accepted.get()),
          serde_json::from_str::<String>(message.get()),
        ) && let Some(commands) = self.pending.remove(&id)
        {
          for command in commands {
            let _ = command.reply.send((accepted, message.clone()));
          }
        }
      }
      _ => {}
    }
  }

  fn subscription(&mut self, id: &RawValue) -> Option<&mut Subscription> {
    let id = subscription_id(id)?;
    self
      .live
      .values_mut()
      .find(|subscription| subscription.id == id)
  }

  fn receive_event(
    &mut self,
    relay: &Relay,
    url: &str,
    desired: &watch::Receiver<Desired>,
    id: &RawValue,
    event: &RawValue,
  ) {
    let Some(id) = subscription_id(id) else {
      return;
    };
    let Some(members) = self.live.values().find_map(|live| live.members_for(id)) else {
      return;
    };
    if event.get().len() > relay.config.max_message_bytes {
      super::warn_overload(
        &relay.oversized_external_events,
        "external relay event exceeds the configured size limit",
      );
      return;
    }
    let Ok(event) = protocol::parse_event(event) else {
      self.invalid_events += 1;
      return;
    };
    let Some(signer) = protocol::recipient(&event) else {
      return;
    };
    let Some((_, ready)) = members.get(&signer) else {
      return;
    };
    let desired = desired.borrow();
    if desired.get(&signer).is_none_or(|demand| {
      !ready.same_channel(&demand.ready)
        || demand
          .since()
          .is_none_or(|since| event.created_at.as_secs() < since)
    }) {
      return;
    }
    let Some(known) = relay
      .inbox
      .as_ref()
      .and_then(|inbox| inbox.screen(&relay.config, &signer, &event))
    else {
      return;
    };
    let rate = relay.config.messages_per_second;
    let now = Instant::now();
    if !self
      .event_rates
      .entry((signer, known))
      .or_insert_with(|| TokenBucket::new(now, rate))
      .take(now, rate)
      || !self.verification_rates[usize::from(known)]
        .take(now, rate.saturating_mul(VERIFICATION_BUDGET_MULTIPLIER))
    {
      return;
    }
    if event.verify().is_err() {
      self.invalid_events += 1;
      return;
    }
    self.invalid_events = 0;
    relay.accept_external(self.ip, signer, event, url);
  }
}

impl Subscription {
  fn covers(&self, members: &Members) -> bool {
    members.iter().all(|(key, (since, ready))| {
      self
        .members
        .get(key)
        .is_some_and(|(old_since, old_ready)| old_since <= since && old_ready.same_channel(ready))
    })
  }

  fn members_for(&self, id: u64) -> Option<&Members> {
    if self.id == id && !matches!(self.status, SubscriptionStatus::Retry(_)) {
      return Some(&self.members);
    }
    self
      .previous
      .as_ref()
      .filter(|(old, _)| *old == id)
      .map(|(_, members)| members)
  }

  fn set_readiness(&self, desired: &watch::Receiver<Desired>, state: Readiness) {
    let desired = desired.borrow();
    for (signer, (_, ready)) in &self.members {
      if desired
        .get(signer)
        .is_some_and(|demand| demand.ready.same_channel(ready))
      {
        ready.send_replace(state);
      }
    }
  }

  fn mark_failed(&mut self, desired: &watch::Receiver<Desired>, now: Instant) {
    if !matches!(self.status, SubscriptionStatus::Retry(_)) {
      let delay = (RETRY_INTERVAL * (1 << self.failures)).min(MAX_RETRY_INTERVAL);
      self.failures = (self.failures + 1).min(6);
      self.previous = None;
      self.status = SubscriptionStatus::Retry(now + delay);
      self.set_readiness(desired, Readiness::Failed);
    }
  }
}

fn subscription_id(raw: &RawValue) -> Option<u64> {
  serde_json::from_str::<&str>(raw.get()).ok()?.parse().ok()
}

fn token(raw: &RawValue, token: &str) -> bool {
  serde_json::from_str::<&str>(raw.get()).is_ok_and(|value| value == token)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use std::collections::BTreeSet;

  use futures_util::FutureExt as _;
  use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
  use tokio::{io::AsyncReadExt as _, net::TcpListener, time::advance};
  use tokio_rustls::TlsAcceptor;
  use tokio_tungstenite::accept_async;

  use crate::relay::RelayConfig;

  use super::*;

  #[test]
  fn reconnect_delay_doubles_with_jitter_and_stays_capped() {
    for (base, minimum, maximum) in [
      (5, 5_000, 6_250),
      (10, 10_000, 12_500),
      (20, 20_000, 25_000),
      (300, 240_000, 300_000),
    ] {
      let base = Duration::from_secs(base);
      assert_eq!(reconnect_delay(base, 0), Duration::from_millis(minimum));
      assert_eq!(
        reconnect_delay(base, u32::MAX),
        Duration::from_millis(maximum)
      );
    }
  }

  #[test]
  fn connection_attempts_are_bounded_per_normalized_destination() {
    let now = Instant::now();
    let mut retries = RetryBudget::default();
    let url = "wss://a.example";
    assert!(retries.reserve(url, now, 0).is_ok());
    assert_eq!(
      retries
        .reserve(url, now + Duration::from_secs(4), 0)
        .unwrap_err(),
      now + RETRY_INTERVAL
    );
    assert!(retries.reserve(url, now + RETRY_INTERVAL, 0).is_ok());
    assert_eq!(
      retries
        .reserve(url, now + Duration::from_secs(9), 0)
        .unwrap_err(),
      now + RETRY_INTERVAL * 3
    );
    assert!(
      retries
        .reserve("wss://b.example", now + Duration::from_secs(9), 0)
        .is_ok()
    );
    assert!(retries.reserve(url, now + RETRY_INTERVAL * 3, 0).is_ok());
  }

  #[test]
  fn invalid_event_cooldown_applies_even_to_a_new_peer_for_the_same_url() {
    let mut retries = RetryBudget::default();
    let url = "wss://relay.test";
    let now = Instant::now();
    let reservation = retries.reserve(url, now, 0).unwrap();
    let disconnected = now + Duration::from_secs(10);
    let next = retries.disconnected(url, disconnected, reservation, disconnected - now, true);
    assert_eq!(next, disconnected + INVALID_EVENT_COOLDOWN);
    assert_eq!(
      retries
        .reserve(url, disconnected + RETRY_INTERVAL, 0)
        .unwrap_err(),
      next
    );
    assert_eq!(
      retries.reserve(url, next, 0).unwrap().next,
      next + RETRY_INTERVAL * 2
    );
  }

  #[test]
  fn retry_budget_forgets_inactive_destinations() {
    let mut retries = RetryBudget::default();
    let url = "wss://relay.test";
    let first = retries.reserve(url, Instant::now(), 0).unwrap();
    assert_eq!(
      retries
        .reserve(url, first.next + RETRY_MEMORY, 0)
        .unwrap()
        .next,
      first.next + RETRY_MEMORY + RETRY_INTERVAL
    );
  }

  fn hold_clock() -> std::sync::mpsc::Sender<()> {
    // Keep paused Tokio time from advancing while the kernel is servicing the
    // loopback sockets. If the test stalls, a real-time deadline re-enables it.
    let (done, barrier) = std::sync::mpsc::channel();
    tokio::task::spawn_blocking(move || barrier.recv_timeout(Duration::from_secs(10)));
    done
  }

  async fn accept_attempt(listener: &TcpListener) -> TcpStream {
    timeout(Duration::from_secs(1), listener.accept())
      .await
      .unwrap()
      .unwrap()
      .0
  }

  async fn accept_retry(
    pool: &Pool,
    url: &str,
    listener: &TcpListener,
    bounds: std::ops::RangeInclusive<Duration>,
  ) -> TcpStream {
    let now = Instant::now();
    let next = pool.transport.retries.lock().unwrap().entries[url].next;
    assert!(
      bounds.contains(&(next - now)),
      "retry scheduled after {:?}",
      next - now
    );
    let tick = Duration::from_millis(1);
    advance((next - now).checked_sub(tick).unwrap()).await;
    assert!(listener.accept().now_or_never().is_none());
    // Tokio rounds timer deadlines up to its millisecond resolution.
    advance(tick * 2).await;
    let socket = accept_attempt(listener).await;
    assert_eq!(Instant::now(), next + tick);
    socket
  }

  fn loopback_pool(
    listener: &TcpListener,
    cert: rustls::pki_types::CertificateDer<'static>,
  ) -> (Pool, String) {
    let mut policy = RelayDestinationPolicy::default();
    policy.loopback_ca = Some(cert);
    let relay = Arc::new(Relay::new(
      RelayConfig::default(),
      Arc::new(BTreeSet::new()),
      None,
    ));
    let url = format!("wss://{}/relay", listener.local_addr().unwrap());
    (Pool::new(relay, policy).unwrap(), url)
  }

  #[tokio::test]
  async fn live_reconnects_back_off_to_the_cap_and_reset_after_a_stable_socket() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (root, acceptor) = relay_tls("127.0.0.1");
    let (pool, url) = loopback_pool(&listener, root);
    tokio::time::pause();
    let _clock = hold_clock();
    let peer = pool.start(&Handle::current(), url.clone());
    let signer = nostr::prelude::Keys::generate().public_key();
    let mut ready = peer.add(signer, WatchId(1), 0).unwrap();
    let mut socket = accept_attempt(&listener).await;
    for floor in [5, 10, 20, 40, 80, 160, 240, 240] {
      drop(socket);
      let floor = Duration::from_secs(floor);
      socket = accept_retry(&pool, &url, &listener, floor..=floor * 5 / 4).await;
    }
    let tls = timeout(CONNECT_TIMEOUT, acceptor.accept(socket))
      .await
      .unwrap()
      .unwrap();
    let mut socket = timeout(CONNECT_TIMEOUT, accept_async(tls))
      .await
      .unwrap()
      .unwrap();
    let request = timeout(CONNECT_TIMEOUT, socket.next())
      .await
      .unwrap()
      .unwrap()
      .unwrap();
    let request: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
    assert_eq!(request[0], "REQ");
    socket
      .send(Message::Text(
        json!(["EOSE", request[1]]).to_string().into(),
      ))
      .await
      .unwrap();
    timeout(
      CONNECT_TIMEOUT,
      ready.wait_for(|state| matches!(state, Readiness::Ready(_))),
    )
    .await
    .unwrap()
    .unwrap();

    advance(STABLE_CONNECTION).await;
    let closed_at = Instant::now();
    socket.close(None).await.unwrap();
    drop(socket);
    drop(accept_attempt(&listener).await);
    assert_eq!(
      Instant::now(),
      closed_at,
      "a stable socket should reconnect immediately"
    );
    drop(
      accept_retry(
        &pool,
        &url,
        &listener,
        RETRY_INTERVAL..=RETRY_INTERVAL * 5 / 4,
      )
      .await,
    );
  }

  #[tokio::test]
  async fn dropping_a_peer_during_tls_keeps_backing_off_for_the_same_url() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (root, _) = relay_tls("127.0.0.1");
    let (pool, url) = loopback_pool(&listener, root);
    tokio::time::pause();
    let _clock = hold_clock();
    let mut peer = pool.start(&Handle::current(), url.clone());
    let mut socket = accept_attempt(&listener).await;
    for floor in [5, 10, 20] {
      // Hold the remote end open until the worker is cancelled during its
      // handshake. EOF arrives from the abort, before CONNECT_TIMEOUT.
      drop(peer);
      timeout(CONNECT_TIMEOUT, socket.read_to_end(&mut Vec::new()))
        .await
        .unwrap()
        .unwrap();
      peer = pool.start(&Handle::current(), url.clone());
      let floor = Duration::from_secs(floor);
      socket = accept_retry(&pool, &url, &listener, floor..=floor * 5 / 4).await;
    }
  }

  #[tokio::test]
  async fn transport_rechecks_destination_before_dialing() {
    let url = "wss://localhost";
    let relay = Arc::new(Relay::new(
      RelayConfig::default(),
      Arc::new(BTreeSet::new()),
      None,
    ));
    let policy = RelayDestinationPolicy::new(std::iter::empty::<&str>(), true);
    // This is a syntactically valid host that may have passed an earlier
    // check. Its current DNS answer must prevent any TCP connection.
    let pool = Pool::new(relay, policy).unwrap();
    assert!(pool.allows_candidate(url));
    let error = pool.transport.connect(url, 0).await.unwrap_err();
    assert_eq!(
      error.to_string(),
      "relay host resolved to a non-public address"
    );
  }

  fn relay_tls(name: &str) -> (rustls::pki_types::CertificateDer<'static>, TlsAcceptor) {
    let rcgen::CertifiedKey { cert, signing_key } =
      rcgen::generate_simple_self_signed(vec![name.to_owned()]).unwrap();
    let cert = cert.der().clone();
    let server =
      ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
          vec![cert.clone()],
          PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
        )
        .unwrap();
    (cert, TlsAcceptor::from(Arc::new(server)))
  }

  #[tokio::test]
  async fn transport_dials_the_checked_loopback_address_and_keeps_the_tls_name() {
    let listener = TcpListener::bind("127.0.0.2:0").await.unwrap();
    let checked = listener.local_addr().unwrap();
    let (cert, acceptor) = relay_tls("localhost");
    let receiving = tokio::spawn(async move {
      let (socket, _) = listener.accept().await.unwrap();
      let tls = acceptor.accept(socket).await.unwrap();
      accept_async(tls).await.unwrap();
    });
    let mut policy = RelayDestinationPolicy::default();
    policy.loopback_ca = Some(cert);
    let relay = Arc::new(Relay::new(
      RelayConfig::default(),
      Arc::new(BTreeSet::new()),
      None,
    ));
    let pool = Pool::new(relay, policy).unwrap();
    let url = format!("wss://localhost:{}/relay", checked.port());
    let (_, connected) = timeout(
      Duration::from_secs(3),
      pool.transport.connect_with(&url, 0, async |host, port| {
        assert_eq!(host, Host::Domain("localhost"));
        assert_eq!(port, checked.port());
        Ok(vec![checked])
      }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(connected, checked.ip());
    receiving.await.unwrap();
  }

  #[test]
  fn closed_retries_back_off_exponentially_and_ignore_duplicate_closed_messages() {
    let (_, desired) = watch::channel(Desired::new());
    let now = Instant::now();
    let mut subscription = Subscription {
      id: 1,
      since: 0,
      members: Members::new(),
      previous: None,
      failures: 0,
      expedited: false,
      status: SubscriptionStatus::Ready,
    };
    for seconds in [5, 10, 20, 40, 80, 160, 300, 300] {
      subscription.mark_failed(&desired, now);
      subscription.mark_failed(&desired, now + Duration::from_secs(1));
      assert!(matches!(subscription.status, SubscriptionStatus::Retry(at)
        if at == now + Duration::from_secs(seconds)));
      subscription.status = SubscriptionStatus::Awaiting(now + REQUEST_TIMEOUT);
    }
  }
}
