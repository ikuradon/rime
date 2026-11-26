//! Interfaces between the parts of the server that different workers build:
//! the relays (built-in and external), NIP-46 job routing and Web Push.
//! See `docs/architecture.md` ("サーバ内部の境目").
//!
//! The NIP-46 side never talks WebSocket itself: it asks a [`RelayHub`] to
//! watch B keys and to publish responses, and reads what the hub delivers
//! from an [`Inbox`]. The built-in relay and the pool of external relay
//! connections are both behind the hub, so the NIP-46 side does not know
//! which relay an event came through except from [`Inbound::source`].
//! Methods are synchronous and return channels, so the traits stay object
//! safe (`Arc<dyn RelayHub>`) without boxing futures.

use rime_api::{Hex32, NostrEvent, PushMessage, WebPushSubscription};
use tokio::sync::{mpsc, oneshot};

/// Where an event came from or goes to.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum RelayRef {
  /// The built-in relay (in-process; no WebSocket hop).
  BuiltIn,
  /// An external relay, by its normalized `wss://` URL.
  External(String),
}

/// An event delivered to the NIP-46 side. The hub has already checked that
/// it is kind 24133, that its id and signature are valid, and that it is
/// `p`-tagged to a watched B key; the same event (by id) is delivered once
/// even if several relays carry it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inbound {
  /// The event.
  pub event: NostrEvent,
  /// The watched B key it is tagged to.
  pub signer_key: Hex32,
  /// The relay it came through first.
  pub source: RelayRef,
}

/// Sending half, held by the hub.
pub type InboxSender = mpsc::Sender<Inbound>;
/// Receiving half, held by the NIP-46 side.
pub type Inbox = mpsc::Receiver<Inbound>;

/// A bounded channel from the hub to the NIP-46 side. There is **one**
/// queue between accepting an event and the job side:
///
/// - Built-in relay: it hands the event to this sender itself (`try_send`)
///   and reports the result as the NIP-01 `OK` for that `EVENT`: queued →
///   `OK true`; full or closed → `OK false "error: busy"`, so the client
///   retries instead of believing a request was taken that never reaches
///   a job. No second queue may sit between that `OK` and this inbox.
/// - External relays: there is no `OK` to give back. When the inbox is full
///   the hub drops the event and counts it (the client times out and
///   retries).
pub fn inbox(capacity: usize) -> (InboxSender, Inbox) {
  mpsc::channel(capacity)
}

/// One watch on a B key: a set of relays held for one purpose (a client
/// session's confirmed relays, or one `prepare_relays` step's candidates).
/// Watches are **additive**: the hub subscribes on the union of all live
/// watches of a key, and dropping one watch ends only the relays no other
/// watch of that key still uses. The NIP-46 side holds one watch per
/// client session and one tentative watch per `prepare_relays` step.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watch {
  /// B's public key (events `p`-tagged to it are delivered).
  pub signer_key: Hex32,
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
  /// event is stored and fanned out).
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
  fn unwatch_key(&self, signer_key: &Hex32);

  /// Publishes a signed event (a NIP-46 response by B) to `targets`. The
  /// receiver gets one outcome per target once all have answered or timed
  /// out; dropping it does not cancel the publish.
  fn publish(
    &self,
    event: NostrEvent,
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

  use rime_api::{Hex32, NostrEvent};
  use tokio::sync::oneshot;

  use super::{Inbound, PublishOutcome, RelayHub, RelayRef, Watch, WatchId, WatchOutcome, inbox};

  /// A reference hub: watches are additive (the subscribed relays of a key
  /// are the union of its live watches), `down` relays never get ready, and
  /// publishing delivers the event back to its own inbox. Enough to pin
  /// the contract and to show the trait works behind `Arc<dyn …>`.
  struct Loopback {
    watches: Mutex<BTreeMap<WatchId, Watch>>,
    next: Mutex<u64>,
    down: BTreeSet<String>,
    tx: super::InboxSender,
  }

  impl Loopback {
    fn new(tx: super::InboxSender, down: &[&str]) -> Self {
      Self {
        watches: Mutex::new(BTreeMap::new()),
        next: Mutex::new(0),
        down: down.iter().map(|s| (*s).to_owned()).collect(),
        tx,
      }
    }

    /// External relays subscribed for `key` (union of live watches, minus
    /// relays that are down).
    fn subscribed(&self, key: &Hex32) -> BTreeSet<String> {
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

    fn unwatch_key(&self, signer_key: &Hex32) {
      self
        .watches
        .lock()
        .unwrap()
        .retain(|_, w| &w.signer_key != signer_key);
    }

    fn publish(
      &self,
      event: NostrEvent,
      targets: Vec<RelayRef>,
    ) -> oneshot::Receiver<Vec<PublishOutcome>> {
      let (done, rx) = oneshot::channel();
      let signer_key = event.pubkey.clone();
      self
        .tx
        .try_send(Inbound {
          event,
          signer_key,
          source: RelayRef::BuiltIn,
        })
        .unwrap();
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

  fn watch_of(key: &Hex32, relays: &[&str]) -> Watch {
    Watch {
      signer_key: key.clone(),
      external_relays: relays.iter().map(|s| (*s).to_owned()).collect(),
      since: 0,
    }
  }

  #[tokio::test]
  async fn a_hub_works_behind_a_trait_object() {
    let (tx, mut rx) = inbox(4);
    let hub: Arc<dyn RelayHub> = Arc::new(Loopback::new(tx, &[]));
    let key = Hex32::from_bytes(&[2; 32]);
    let (_, ready) = hub.watch(watch_of(&key, &["wss://relay.example"]));
    assert!(ready.await.unwrap().iter().all(|o| o.ready));
    let event = NostrEvent {
      id: Hex32::from_bytes(&[1; 32]),
      pubkey: key.clone(),
      created_at: 1,
      kind: 24133,
      tags: vec![vec!["p".to_owned(), key.as_str().to_owned()]],
      content: String::new(),
      sig: rime_api::Hex64::from_bytes(&[3; 64]),
    };
    let outcomes = hub
      .publish(event.clone(), vec![RelayRef::BuiltIn])
      .await
      .unwrap();
    assert!(outcomes.iter().all(|o| o.accepted));
    let got = rx.recv().await.unwrap();
    assert_eq!(got.event, event);
    assert_eq!(got.signer_key, key);
  }

  /// The `prepare_relays` contract: a tentative watch reports only its own
  /// candidates, and dropping it after every candidate failed leaves the
  /// session's existing external relay (and another session's relay on the
  /// same key) subscribed.
  #[tokio::test]
  async fn a_failed_preparation_keeps_existing_subscriptions() {
    let (tx, _rx) = inbox(4);
    let hub = Loopback::new(tx, &["wss://new-down.example"]);
    let key = Hex32::from_bytes(&[2; 32]);
    let (_session_a, _) = hub.watch(watch_of(&key, &["wss://old.example"]));
    let (_session_b, _) = hub.watch(watch_of(&key, &["wss://other.example"]));

    let (tentative, ready) = hub.watch(watch_of(&key, &["wss://new-down.example"]));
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
    let (shared, _) = hub.watch(watch_of(&key, &["wss://old.example"]));
    hub.unwatch(shared);
    assert!(hub.subscribed(&key).contains("wss://old.example"));

    hub.unwatch_key(&key);
    assert!(hub.subscribed(&key).is_empty());
  }
}
