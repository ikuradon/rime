use std::{
  collections::{BTreeSet, HashMap},
  net::IpAddr,
  sync::{Arc, Mutex, PoisonError},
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

use super::{Relay, RelayDestinationPolicy, protocol};

pub(super) const OPERATION_TIMEOUT: Duration = Duration::from_millis(9_500);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const RETRY_INTERVAL: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const PUBLISH_SLOTS: usize = 64;
const RETRY_SLOTS: usize = 65_536;
const PING_INTERVAL: Duration = Duration::from_secs(30);
const MIN_RECEIVE_LIMIT: usize = 1024 * 1024;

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
  retries: Mutex<RetryBudget>,
}

#[derive(Default)]
struct RetryBudget {
  next: HashMap<String, Instant>,
  prune_at: Option<Instant>,
}

impl RetryBudget {
  fn reserve(&mut self, url: &str, now: Instant) -> Result<(), Instant> {
    if self.prune_at.is_none_or(|prune_at| prune_at <= now) {
      self.next.retain(|_, next| *next > now);
      self.prune_at = Some(now + Duration::from_secs(1));
    }
    if let Some(&next) = self.next.get(url).filter(|&&next| next > now) {
      return Err(next);
    }
    if self.next.len() >= RETRY_SLOTS && !self.next.contains_key(url) {
      return Err(now + Duration::from_secs(1));
    }
    self.next.insert(url.to_owned(), now + RETRY_INTERVAL);
    Ok(())
  }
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
    let slots = Arc::new(Semaphore::new(relay.config.max_connections));
    let transport = Arc::new(Transport {
      relay,
      policy,
      tls,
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
    let transport = self.transport.clone();
    let worker = runtime.spawn(async move {
      let Ok(_slot) = slots.acquire_owned().await else {
        return;
      };
      transport.run(&url, subscriptions, commands).await;
    });
    Arc::new(Peer {
      desired,
      publish,
      publish_slots: Arc::new(Semaphore::new(PUBLISH_SLOTS)),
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
  worker: JoinHandle<()>,
}

impl Drop for Peer {
  fn drop(&mut self) {
    self.worker.abort();
  }
}

#[derive(Clone, Copy)]
pub(super) enum Readiness {
  Pending,
  Ready(u64),
  Failed,
}

struct Demand {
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
  ) -> watch::Receiver<Readiness> {
    // send_modify has no return value, so capture the receiver while the entry is locked.
    let mut receiver = None;
    self.desired.send_modify(|subscriptions| {
      let demand = subscriptions.entry(signer).or_insert_with(|| Demand {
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
    #[allow(clippy::expect_used)]
    receiver.expect("send_modify always invokes its closure")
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
    let addresses = self.policy.addresses(url).await?;
    let addr = addresses[attempt % addresses.len()];
    let name = match Url::parse(url)?.host() {
      Some(Host::Domain(name)) => ServerName::try_from(name.to_owned())?,
      Some(Host::Ipv4(ip)) => ServerName::IpAddress(IpAddr::from(ip).into()),
      Some(Host::Ipv6(ip)) => ServerName::IpAddress(IpAddr::from(ip).into()),
      None => anyhow::bail!("missing relay host"),
    };
    // Connect to the checked address, but validate the certificate against the URL host.
    let tcp = TcpStream::connect(addr).await?;
    let tls = self.tls.connect(name, tcp).await?;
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
    url: &str,
    mut desired: watch::Receiver<Desired>,
    mut commands: mpsc::Receiver<Publish>,
  ) {
    let mut attempt = 0;
    let mut consecutive_failures = 0;
    loop {
      let reservation = self
        .retries
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .reserve(url, Instant::now());
      if let Err(next) = reservation {
        sleep_until(next).await;
        continue;
      }
      if let Ok(Ok((socket, ip))) = timeout(CONNECT_TIMEOUT, self.connect(url, attempt)).await {
        consecutive_failures = 0;
        Connection::new(
          socket,
          ip,
          self.relay.config.signer_request_clock_skew_seconds,
        )
        .run(self, url, &mut desired, &mut commands)
        .await;
        set_readiness(&desired, Readiness::Pending);
      } else {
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
  live: HashMap<PublicKey, Subscription>,
  ids: HashMap<u64, PublicKey>,
  pending: HashMap<EventId, Vec<Publish>>,
}

struct Subscription {
  id: u64,
  since: u64,
  ready: watch::Sender<Readiness>,
  status: SubscriptionStatus,
}

enum SubscriptionStatus {
  Awaiting(Instant),
  Ready,
  Retry(Instant),
}

impl Connection {
  fn new(socket: Socket, ip: IpAddr, clock_skew: u32) -> Self {
    Self {
      socket,
      ip,
      clock_skew,
      next_id: 0,
      live: HashMap::new(),
      ids: HashMap::new(),
      pending: HashMap::new(),
    }
  }

  async fn run(
    mut self,
    transport: &Transport,
    url: &str,
    desired: &mut watch::Receiver<Desired>,
    commands: &mut mpsc::Receiver<Publish>,
  ) {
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
    for (signer, subscription) in &mut self.live {
      if matches!(subscription.status, SubscriptionStatus::Awaiting(deadline) if deadline <= now) {
        mark_failed(desired, signer, subscription, now);
      }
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
    let (remove, add) = {
      let desired = desired.borrow();
      let remove: Vec<_> = self
        .live
        .iter()
        .filter_map(|(signer, live)| {
          let retry = matches!(live.status, SubscriptionStatus::Retry(at) if at <= now);
          let replaced = desired.get(signer).is_none_or(|demand| {
            !demand.ready.same_channel(&live.ready)
              || demand.since().is_none_or(|since| since < live.since)
          });
          (replaced || retry).then_some(*signer)
        })
        .collect();
      let add: Vec<_> = desired
        .iter()
        .filter_map(|(signer, demand)| {
          let since = demand.since()?;
          let subscribe = self.live.get(signer).is_none_or(|live| {
            !demand.ready.same_channel(&live.ready)
              || since < live.since
              || matches!(live.status, SubscriptionStatus::Retry(at) if at <= now)
          });
          subscribe.then(|| (*signer, since, demand.ready.clone()))
        })
        .collect();
      (remove, add)
    };
    for signer in remove {
      if let Some(removed) = self.live.remove(&signer) {
        self.ids.remove(&removed.id);
        self
          .send(json!(["CLOSE", removed.id.to_string()]), write_timeout)
          .await?;
      }
    }
    for (signer, since, ready) in add {
      self.next_id += 1;
      let id = self.next_id;
      ready.send_replace(Readiness::Pending);
      // On reconnect the shared replay window defines the oldest useful request.
      let edge = Timestamp::now()
        .as_secs()
        .saturating_sub(u64::from(self.clock_skew));
      self
        .send(
          json!(["REQ", id.to_string(), {
            "kinds": [24133], "#p": [signer.to_hex()], "since": since.max(edge)
          }]),
          write_timeout,
        )
        .await?;
      self.ids.insert(id, signer);
      self.live.insert(
        signer,
        Subscription {
          id,
          since,
          ready,
          status: SubscriptionStatus::Awaiting(Instant::now() + REQUEST_TIMEOUT),
        },
      );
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
        let Some(signer) = self.signer(id) else {
          return;
        };
        let Some(live) = self.live.get(&signer) else {
          return;
        };
        if event.get().len() > relay.config.max_message_bytes {
          super::warn_overload(
            &relay.oversized_external_events,
            "external relay event exceeds the configured size limit",
          );
          return;
        }
        let desired = desired.borrow();
        if !matches!(live.status, SubscriptionStatus::Retry(_))
          && let Some(demand) = desired.get(&signer)
          && live.ready.same_channel(&demand.ready)
          && let Some(since) = demand.since()
          && let Ok(event) = protocol::verified_event(event)
          && event.created_at.as_secs() >= since
        {
          relay.accept_external(self.ip, signer, event, url);
        }
      }
      [command, id] if token(command, "EOSE") => {
        let Some(signer) = self.signer(id) else {
          return;
        };
        if let Some(subscription) = self.live.get_mut(&signer)
          && matches!(subscription.status, SubscriptionStatus::Awaiting(_))
          && let Some(demand) = desired.borrow().get(&signer)
          && subscription.ready.same_channel(&demand.ready)
        {
          subscription.status = SubscriptionStatus::Ready;
          demand
            .ready
            .send_replace(Readiness::Ready(subscription.since));
        }
      }
      [command, id, _] if token(command, "CLOSED") => {
        let Some(signer) = self.signer(id) else {
          return;
        };
        if let Some(subscription) = self.live.get_mut(&signer) {
          mark_failed(desired, &signer, subscription, Instant::now());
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

  fn signer(&self, id: &RawValue) -> Option<PublicKey> {
    let id: String = serde_json::from_str(id.get()).ok()?;
    let id = id.parse::<u64>().ok()?;
    self.ids.get(&id).copied()
  }
}

fn token(raw: &RawValue, token: &str) -> bool {
  serde_json::from_str::<&str>(raw.get()).is_ok_and(|value| value == token)
}

fn mark_failed(
  desired: &watch::Receiver<Desired>,
  signer: &PublicKey,
  subscription: &mut Subscription,
  now: Instant,
) {
  if !matches!(subscription.status, SubscriptionStatus::Retry(_)) {
    subscription.status = SubscriptionStatus::Retry(now + RETRY_INTERVAL);
    if let Some(demand) = desired.borrow().get(signer)
      && subscription.ready.same_channel(&demand.ready)
    {
      demand.ready.send_replace(Readiness::Failed);
    }
  }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use std::collections::BTreeSet;

  use tokio::net::TcpListener;

  use crate::relay::RelayConfig;

  use super::*;

  #[test]
  fn connection_attempts_are_bounded_per_normalized_destination() {
    let now = Instant::now();
    let mut retries = RetryBudget::default();
    let url = "wss://a.example";
    assert!(retries.reserve(url, now).is_ok());
    assert_eq!(
      retries.reserve(url, now + Duration::from_secs(4)),
      Err(now + RETRY_INTERVAL)
    );
    assert!(retries.reserve(url, now + RETRY_INTERVAL).is_ok());
    assert_eq!(
      retries.reserve(url, now + Duration::from_secs(9)),
      Err(now + RETRY_INTERVAL * 2)
    );
    assert!(
      retries
        .reserve("wss://b.example", now + Duration::from_secs(9))
        .is_ok()
    );
    assert!(retries.reserve(url, now + RETRY_INTERVAL * 2).is_ok());
  }

  #[tokio::test]
  async fn transport_rechecks_destination_before_dialing() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("wss://localhost:{}", listener.local_addr().unwrap().port());
    let relay = Arc::new(Relay::new(
      RelayConfig::default(),
      Arc::new(BTreeSet::new()),
      None,
    ));
    let policy = RelayDestinationPolicy::new(std::iter::empty::<&str>(), true);
    // This is a syntactically valid host that may have passed an earlier
    // check. Its current DNS answer must prevent any TCP connection.
    let pool = Pool::new(relay, policy).unwrap();
    assert!(pool.allows_candidate(&url));
    let error = pool.transport.connect(&url, 0).await.unwrap_err();
    assert_eq!(
      error.to_string(),
      "relay host resolved to a non-public address"
    );
    assert!(
      timeout(Duration::from_millis(25), listener.accept())
        .await
        .is_err()
    );
  }
}
