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

use rime_api::{Hex32, NostrEvent, PushMessage};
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

/// What to watch for one B key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watch {
  /// B's public key (events `p`-tagged to it are delivered).
  pub signer_key: Hex32,
  /// External relays to subscribe on for this key (from the bunker URI and
  /// the devices' [`rime_api::SessionUpdate`]s). The built-in relay is
  /// always watched.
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

/// The relays, as the NIP-46 side sees them.
pub trait RelayHub: Send + Sync + 'static {
  /// Starts delivering events for `watch.signer_key`, or replaces the
  /// relay set of an existing watch.
  fn watch(&self, watch: Watch);

  /// Stops delivering events for `signer_key` (account deleted, B
  /// revoked everywhere).
  fn unwatch(&self, signer_key: &Hex32);

  /// Publishes a signed event (a NIP-46 response by B) to `targets`. The
  /// receiver gets one outcome per target once all have answered or timed
  /// out; dropping it does not cancel the publish.
  fn publish(
    &self,
    event: NostrEvent,
    targets: Vec<RelayRef>,
  ) -> oneshot::Receiver<Vec<PublishOutcome>>;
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
/// looks up the device's stored subscription (with its version). For the
/// last message to a device being revoked, the caller reads the
/// subscription before invalidating the device and the implementation
/// sends to that recorded address.
pub trait PushSender: Send + Sync + 'static {
  /// Sends `message` to the device with key `device_key`, if it has a
  /// subscription (`Failed` if it has none).
  fn send(&self, device_key: &Hex32, message: PushMessage) -> oneshot::Receiver<PushOutcome>;
}

#[cfg(test)]
mod tests {
  use std::sync::{Arc, Mutex};

  use rime_api::{Hex32, NostrEvent};
  use tokio::sync::oneshot;

  use super::{Inbound, PublishOutcome, RelayHub, RelayRef, Watch, inbox};

  /// A hub that "publishes" by delivering the event back to its own inbox,
  /// enough to show the traits work behind `Arc<dyn …>`.
  struct Loopback {
    watched: Mutex<Vec<Hex32>>,
    tx: super::InboxSender,
  }

  impl RelayHub for Loopback {
    fn watch(&self, watch: Watch) {
      self.watched.lock().unwrap().push(watch.signer_key);
    }

    fn unwatch(&self, signer_key: &Hex32) {
      self.watched.lock().unwrap().retain(|k| k != signer_key);
    }

    fn publish(
      &self,
      event: NostrEvent,
      targets: Vec<RelayRef>,
    ) -> oneshot::Receiver<Vec<PublishOutcome>> {
      let (done, rx) = oneshot::channel();
      let signer_key = self.watched.lock().unwrap()[0].clone();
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

  #[tokio::test]
  async fn a_hub_works_behind_a_trait_object() {
    let (tx, mut rx) = inbox(4);
    let hub: Arc<dyn RelayHub> = Arc::new(Loopback {
      watched: Mutex::new(Vec::new()),
      tx,
    });
    let key = Hex32::from_bytes(&[2; 32]);
    hub.watch(Watch {
      signer_key: key.clone(),
      external_relays: vec!["wss://relay.example".to_owned()],
      since: 0,
    });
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
}
