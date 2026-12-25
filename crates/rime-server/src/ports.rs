//! Interfaces between the parts of the server that different workers build:
//! the relays (built-in and external), NIP-46 job routing and Web Push.
//! See `docs/architecture.md` ("サーバ内部の境目").
//!
//! The NIP-46 side never talks WebSocket itself: it asks a [`RelayHub`] to
//! watch B keys and to publish responses, and reads requests from an
//! [`Inbox`]. The inbox is the built-in relay's own request queue
//! ([`crate::relay::RelayRequest`]): the relay admits a request (signature,
//! replay window, per-author, per-source and global limits) and enqueues it
//! in one step, and its NIP-01 `OK` reports whether that step succeeded.
//! Relay-side types are the `nostr` crate's ([`Event`], [`PublicKey`]), as
//! in [`crate::relay`]; the HTTP types of `rime_api` stay at the API edge.
//! Methods are synchronous and return channels, so the traits stay object
//! safe (`Arc<dyn RelayHub>`) without boxing futures.

use std::sync::Arc;

use nostr::prelude::{Event, PublicKey};
use rime_api::{ClientState, Hex32, PushMessage, WebPushSubscription};
use tokio::sync::{mpsc, oneshot};

pub use crate::relay::{RelayRequest, SignerKeys};

/// Where an event came from or goes to.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RelayRef {
  /// The built-in relay (in-process; no WebSocket hop).
  BuiltIn,
  /// An external relay, by its normalized `wss://` URL.
  External(String),
}

/// Sending half of the request queue: passed to the built-in relay
/// (`router_with_relay(config, signers, Some(sender))`) and, later, to the
/// external relay pool (U6), which must admit through the same checks.
pub type InboxSender = mpsc::Sender<RelayRequest>;
/// Receiving half, held by the NIP-46 side. Drop each [`RelayRequest`] once
/// handled: it holds its sender's slot.
pub type Inbox = mpsc::Receiver<RelayRequest>;

/// The bounded request queue. There is **one** queue between accepting an
/// event and the job side:
///
/// - Built-in relay: `relay::Inbox::enqueue` admits and `try_send`s in one
///   step and the relay answers `OK true` only if that succeeded (full →
///   `OK false "rate-limited: signer request queue is full"`). No second
///   queue may sit between that `OK` and this inbox.
/// - External relays (U6): there is no `OK` to give back. The pool feeds
///   the same sender through the same admission (replay cache and limits);
///   when the queue is full it drops the event and counts it.
///
/// [`RelayRequest`] does not yet say which relay it came through; U6 adds
/// that (a [`RelayRef`]) together with the external pool. Until then every
/// request is [`RelayRef::BuiltIn`].
pub fn inbox(capacity: usize) -> (InboxSender, Inbox) {
  mpsc::channel(capacity)
}

/// Which clients have, or ended, a session with a B key: the NIP-46 side's
/// knowledge. The relay goes by it when it decides whom it lets in, and for
/// its reserved intake for known clients (Issue #6). Like [`SignerKeys`],
/// lookups run synchronously on the relay's tasks, so serve them from an
/// in-memory snapshot that the NIP-46 side refreshes when sessions start or
/// end. Sessions start and end only on the device's word (the server cannot
/// read `connect`): an approved `connect` answer carrying `SessionUpdate::begin`, or `POST /v1/sessions`
/// and `/v1/sessions/end` (`docs/architecture.md` 4.4.7). The snapshot is
/// updated after those commit and rebuilt from the stored rows at startup.
pub trait KnownClients: Send + Sync {
  /// What the server has on record about the session of `client` with `signer`. The record of a client
  /// that logged out goes after 30 days.
  fn state(&self, signer: &PublicKey, client: &PublicKey) -> Option<ClientState>;

  /// Whether `client` has an established session with `signer`.
  fn is_known(&self, signer: &PublicKey, client: &PublicKey) -> bool {
    self.state(signer, client) == Some(ClientState::Known)
  }
}

/// One watch on a B key: a set of relays held for one purpose (a client
/// session's confirmed relays, or one `prepare_relays` step's candidates).
/// Watches are **additive**: the hub subscribes on the union of all live
/// watches of a key, and dropping one watch ends only the relays no other
/// watch of that key still uses. The NIP-46 side holds one watch per
/// client session and one tentative watch per `prepare_relays` step. The
/// hub keeps the built-in relay's [`SignerKeys`] snapshot in step with the
/// watched keys.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watch {
  /// B's public key (events `p`-tagged to it are delivered).
  pub signer_key: PublicKey,
  /// External relays of this watch, already normalized and checked
  /// against the relay policy by the caller (`docs/architecture.md` 4.4.6);
  /// the hub applies the address checks again when it connects. The
  /// built-in relay is always watched.
  pub external_relays: Vec<String>,
  /// Deliver only events created at or after this time (Unix seconds), so
  /// a reconnect does not replay old requests.
  pub since: u64,
}

/// Result of publishing to one relay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublishOutcome {
  /// The relay.
  pub relay: RelayRef,
  /// `OK true` from the relay (always true for the built-in relay once the
  /// event is fanned out to its subscribers).
  pub accepted: bool,
  /// The relay's message, or why it was not reached.
  pub message: String,
}

/// Handle of one [`Watch`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WatchId(pub u64);

/// The relays, as the NIP-46 side sees them.
pub trait RelayHub: Send + Sync + 'static {
  /// Adds a watch (never replaces another: subscriptions of other watches
  /// on the same key stay as they are). The receiver resolves once the
  /// subscription is in place on every relay **of this watch** (the
  /// built-in relay at once; an external relay when it has answered the
  /// `REQ` with `EOSE`, or at once if another watch already holds it), or a
  /// relay gave up (connection failed, `CLOSED`, refused by the address
  /// checks, timeout), with one outcome per relay of this watch.
  /// `prepare_relays` waits for it (at most 10 s) so the device announces
  /// only relays that are ready (`docs/architecture.md` 4.4.6).
  fn watch(&self, watch: Watch) -> (WatchId, oneshot::Receiver<Vec<WatchOutcome>>);

  /// Drops one watch. Relays still used by another watch of the same key
  /// stay subscribed.
  fn unwatch(&self, id: WatchId);

  /// Drops every watch of `signer_key` (account deleted, B revoked
  /// everywhere).
  fn unwatch_key(&self, signer_key: &PublicKey);

  /// Publishes a signed event (a NIP-46 response by B) to `targets`. For
  /// [`RelayRef::BuiltIn`] the hub fans it out through the same connection
  /// table the relay's routes use (U6: the relay exposes that handle; its
  /// routes do not return one yet). The receiver gets one outcome per
  /// target once all have answered or timed out; dropping it does not
  /// cancel the publish.
  fn publish(
    &self,
    event: Arc<Event>,
    targets: Vec<RelayRef>,
  ) -> oneshot::Receiver<Vec<PublishOutcome>>;
}

/// Whether a watch is in place on one relay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchOutcome {
  /// The relay.
  pub relay: RelayRef,
  /// `EOSE` received (subscribed); `false` if the relay could not be
  /// subscribed in time.
  pub ready: bool,
}

/// Where a push goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PushTarget {
  /// The device's stored subscription, looked up when sending.
  Device(Hex32),
  /// A subscription recorded earlier, for the last message to a device
  /// being revoked: the revocation transaction writes the subscription and
  /// its version into the send queue before it invalidates the device, and
  /// the sender uses this copy.
  Snapshot {
    /// The device.
    device_key: Hex32,
    /// Version of the stored subscription at the time of the snapshot.
    subscription_version: u64,
    /// The subscription.
    subscription: WebPushSubscription,
  },
}

/// Result of one Web Push delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushOutcome {
  /// The push service accepted the message (201).
  Accepted,
  /// The subscription that was sent to is gone (404/410). The caller
  /// deletes it **only if** the stored subscription still has this version
  /// (a device may have replaced it with `PUT` meanwhile).
  Gone {
    /// Version of the stored subscription the message went to.
    subscription_version: u64,
  },
  /// Anything else (rate limited, network, 5xx); the caller may retry
  /// with backoff.
  Failed,
}

/// Web Push, as the job router and the enrollment API see it. The
/// implementation owns VAPID, RFC 8291 encryption, TTL and urgency, and
/// looks up the device's stored subscription (with its version) for
/// [`PushTarget::Device`].
pub trait PushSender: Send + Sync + 'static {
  /// Sends `message` to `target` (`Failed` if a device has no
  /// subscription).
  fn send(&self, target: PushTarget, message: PushMessage) -> oneshot::Receiver<PushOutcome>;
}

#[cfg(test)]
mod tests {
  use std::collections::{BTreeMap, BTreeSet};
  use std::sync::{Arc, Mutex};

  use nostr::prelude::{Event, EventBuilder, FinalizeEvent as _, Keys, Kind, PublicKey, Tag};
  use tokio::sync::oneshot;

  use super::{PublishOutcome, RelayHub, RelayRef, Watch, WatchId, WatchOutcome, inbox};
  use crate::relay::RelayConfig;

  /// A reference hub: watches are additive (the subscribed relays of a key
  /// are the union of its live watches), `down` relays never get ready, and
  /// publishing records the event. Enough to pin the contract and to show
  /// the trait works behind `Arc<dyn …>`.
  struct Loopback {
    watches: Mutex<BTreeMap<WatchId, Watch>>,
    next: Mutex<u64>,
    down: BTreeSet<String>,
    published: Mutex<Vec<Arc<Event>>>,
  }

  impl Loopback {
    fn new(down: &[&str]) -> Self {
      Self {
        watches: Mutex::new(BTreeMap::new()),
        next: Mutex::new(0),
        down: down.iter().map(|s| (*s).to_owned()).collect(),
        published: Mutex::new(Vec::new()),
      }
    }

    /// External relays subscribed for `key` (union of live watches, minus
    /// relays that are down).
    fn subscribed(&self, key: &PublicKey) -> BTreeSet<String> {
      self
        .watches
        .lock()
        .unwrap()
        .values()
        .filter(|w| &w.signer_key == key)
        .flat_map(|w| w.external_relays.iter().cloned())
        .filter(|r| !self.down.contains(r))
        .collect()
    }
  }

  impl RelayHub for Loopback {
    fn watch(&self, watch: Watch) -> (WatchId, oneshot::Receiver<Vec<WatchOutcome>>) {
      let id = {
        let mut next = self.next.lock().unwrap();
        *next += 1;
        WatchId(*next)
      };
      let (done, rx) = oneshot::channel();
      let mut outcomes = vec![WatchOutcome {
        relay: RelayRef::BuiltIn,
        ready: true,
      }];
      outcomes.extend(watch.external_relays.iter().map(|url| WatchOutcome {
        relay: RelayRef::External(url.clone()),
        ready: !self.down.contains(url),
      }));
      self.watches.lock().unwrap().insert(id, watch);
      done.send(outcomes).unwrap();
      (id, rx)
    }

    fn unwatch(&self, id: WatchId) {
      self.watches.lock().unwrap().remove(&id);
    }

    fn unwatch_key(&self, signer_key: &PublicKey) {
      self
        .watches
        .lock()
        .unwrap()
        .retain(|_, w| &w.signer_key != signer_key);
    }

    fn publish(
      &self,
      event: Arc<Event>,
      targets: Vec<RelayRef>,
    ) -> oneshot::Receiver<Vec<PublishOutcome>> {
      let (done, rx) = oneshot::channel();
      self.published.lock().unwrap().push(event);
      let outcomes = targets
        .into_iter()
        .map(|relay| PublishOutcome {
          relay,
          accepted: true,
          message: String::new(),
        })
        .collect();
      done.send(outcomes).unwrap();
      rx
    }
  }

  fn watch_of(key: PublicKey, relays: &[&str]) -> Watch {
    Watch {
      signer_key: key,
      external_relays: relays.iter().map(|s| (*s).to_owned()).collect(),
      since: 0,
    }
  }

  /// The inbox of the ports is the built-in relay's request queue: its
  /// sender plugs straight into `router_with_relay` (one queue, 6 章).
  #[test]
  fn the_inbox_is_the_relay_request_queue() {
    let (tx, _rx) = inbox(8);
    let signers: BTreeSet<PublicKey> = BTreeSet::new();
    assert!(crate::router_with_relay(RelayConfig::default(), Arc::new(signers), Some(tx)).is_ok());
  }

  #[tokio::test]
  async fn a_hub_works_behind_a_trait_object() {
    let hub_impl = Arc::new(Loopback::new(&[]));
    let hub: Arc<dyn RelayHub> = hub_impl.clone();
    let signer = Keys::generate();
    let (_, ready) = hub.watch(watch_of(signer.public_key(), &["wss://relay.example"]));
    assert!(ready.await.unwrap().iter().all(|o| o.ready));
    let response = Arc::new(
      EventBuilder::new(Kind::NostrConnect, "")
        .tag(Tag::public_key(Keys::generate().public_key()))
        .finalize(&signer)
        .unwrap(),
    );
    let outcomes = hub
      .publish(response.clone(), vec![RelayRef::BuiltIn])
      .await
      .unwrap();
    assert!(outcomes.iter().all(|o| o.accepted));
    assert_eq!(hub_impl.published.lock().unwrap()[0], response);
  }

  /// The `prepare_relays` contract: a tentative watch reports only its own
  /// candidates, and dropping it after every candidate failed leaves the
  /// session's existing external relay (and another session's relay on the
  /// same key) subscribed.
  #[tokio::test]
  async fn a_failed_preparation_keeps_existing_subscriptions() {
    let hub = Loopback::new(&["wss://new-down.example"]);
    let key = Keys::generate().public_key();
    let (_session_a, _) = hub.watch(watch_of(key, &["wss://old.example"]));
    let (_session_b, _) = hub.watch(watch_of(key, &["wss://other.example"]));

    let (tentative, ready) = hub.watch(watch_of(key, &["wss://new-down.example"]));
    let outcomes = ready.await.unwrap();
    let external: Vec<_> = outcomes
      .iter()
      .filter(|o| o.relay != RelayRef::BuiltIn)
      .collect();
    assert_eq!(
      external.len(),
      1,
      "only this watch's candidates are reported"
    );
    assert!(!external[0].ready);
    hub.unwatch(tentative);

    let expected: BTreeSet<String> = ["wss://old.example", "wss://other.example"]
      .into_iter()
      .map(str::to_owned)
      .collect();
    assert_eq!(hub.subscribed(&key), expected);

    // A shared relay stays while another watch still uses it.
    let (shared, _) = hub.watch(watch_of(key, &["wss://old.example"]));
    hub.unwatch(shared);
    assert!(hub.subscribed(&key).contains("wss://old.example"));

    hub.unwatch_key(&key);
    assert!(hub.subscribed(&key).is_empty());
  }
}
