//! Web Push delivery over pinned HTTPS connections.

mod crypto;
mod destination;
mod http;
mod vapid;

use std::{
  collections::BTreeMap,
  path::Path,
  sync::{Arc, Mutex, PoisonError},
  time::Duration,
};

use anyhow::Result;
use axum::{
  body::Body,
  http::{Request, StatusCode, header},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::future::join_all;
use rime_api::{Hex32, PushMessage, PushProbeVariant, WebPushSubscription};
use sha2::{Digest as _, Sha256};
use tokio::sync::{Semaphore, oneshot};
use tokio::time::Instant;

use crate::{
  observability::{ErrorType, PushFailure, push_failed, report},
  ports::{PushOutcome, PushSender, PushTarget},
  store::{Clock, Id, PushDelivery, PushGuard, Store, jobs::ApprovalPush},
};

use self::{
  destination::DestinationError,
  http::{Http, PostError},
  vapid::Vapid,
};

pub use destination::PushDestinations;
pub use vapid::generate;

const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(10);
const QUEUE_INTERVAL: Duration = Duration::from_secs(1);
const WARNING_INTERVAL: Duration = Duration::from_secs(60);

/// Sends Web Push and drains persistent notification queues.
#[derive(Clone)]
pub struct WebPush(Arc<Inner>);

struct Inner {
  store: Store,
  clock: Arc<dyn Clock>,
  vapid: Vapid,
  app_origin: String,
  destinations: PushDestinations,
  http: Http,
  connections: Semaphore,
  response_warnings: ResponseWarnings,
}

impl std::fmt::Debug for WebPush {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("WebPush").finish_non_exhaustive()
  }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Delivery {
  Accepted,
  Gone(u64),
  Retry,
  Failed,
}

#[derive(Default)]
struct ResponseWarnings(Mutex<BTreeMap<StatusCode, Instant>>);

impl ResponseWarnings {
  fn record(&self, status: StatusCode, delivery: Delivery) {
    if status.is_client_error() && delivery == Delivery::Failed && self.should_warn(status) {
      tracing::warn!(
        status = status.as_u16(),
        "Web Push service rejected the request"
      );
    } else {
      tracing::debug!(status = status.as_u16(), "Web Push response");
    }
  }

  fn should_warn(&self, status: StatusCode) -> bool {
    let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
    let now = Instant::now();
    if last
      .get(&status)
      .is_some_and(|at| now.duration_since(*at) < WARNING_INTERVAL)
    {
      return false;
    }
    last.insert(status, now);
    true
  }
}

impl From<Delivery> for PushOutcome {
  fn from(delivery: Delivery) -> Self {
    match delivery {
      Delivery::Accepted => Self::Accepted,
      Delivery::Gone(subscription_version) => Self::Gone {
        subscription_version,
      },
      Delivery::Retry | Delivery::Failed => Self::Failed,
    }
  }
}

impl WebPush {
  /// Loads the signing key and builds the HTTP client. `origin` is the API's public origin (the VAPID `sub`);
  /// `app_origin` serves the pages that a notification opens.
  ///
  /// # Errors
  /// The origin, key file, public key, or TLS configuration is invalid.
  pub fn new(
    store: Store,
    clock: Arc<dyn Clock>,
    path: &Path,
    public_key: &str,
    origin: &str,
    app_origin: &str,
    destinations: PushDestinations,
  ) -> Result<Self> {
    let vapid = Vapid::load(path, public_key, origin)?;
    let http = Http::new(&destinations)?;
    Ok(Self(Arc::new(Inner {
      store,
      clock,
      vapid,
      app_origin: app_origin.into(),
      destinations,
      http,
      connections: Semaphore::new(32),
      response_warnings: ResponseWarnings::default(),
    })))
  }

  /// Starts delivery immediately and checks for work at regular intervals.
  pub async fn maintain(&self, notification_probe: bool) {
    let mut interval = tokio::time::interval(QUEUE_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_warning: Option<Instant> = None;
    loop {
      interval.tick().await;
      if self.drain_once(notification_probe).await.is_err() {
        report(ErrorType::PushDelivery);
        if last_warning.is_none_or(|last| last.elapsed() >= WARNING_INTERVAL) {
          tracing::warn!("Web Push queue could not complete");
          last_warning = Some(Instant::now());
        }
      }
    }
  }

  async fn drain_once(&self, notification_probe: bool) -> Result<()> {
    let due = self
      .0
      .store
      .due_push(self.0.clock.now(), notification_probe)
      .await?;
    let approvals = self.0.store.due_approval_pushes(self.0.clock.now()).await?;
    let (notifications, approvals) = tokio::join!(
      join_all(
        due
          .into_iter()
          .map(|delivery| self.deliver_queued(delivery))
      ),
      join_all(
        approvals
          .into_iter()
          .map(|work| self.deliver_approval(work))
      ),
    );
    for result in notifications.into_iter().chain(approvals) {
      result?;
    }
    Ok(())
  }

  async fn deliver_approval(&self, work: ApprovalPush) -> Result<()> {
    let message = PushMessage::Job {
      job_id: Hex32::from_bytes(&work.job),
      account_id: Hex32::from_bytes(&work.account),
      deadline: work.deadline,
      lane: Some(Hex32::from_bytes(&work.lane)),
    };
    let outcome = self
      .attempt_versioned(
        PushTarget::Device(Hex32::from_bytes(&work.device)),
        &message,
        Some(work.deadline),
        Some(work.version),
      )
      .await;
    let now = self.0.clock.now();
    let retry = (outcome == Delivery::Retry).then(|| now.saturating_add(5));
    self.0.store.finish_approval_push(work, retry, now).await
  }

  async fn deliver_queued(&self, work: PushDelivery) -> Result<()> {
    let Some((target, message)) = self.0.store.push_payload(work.clone()).await? else {
      return Ok(());
    };
    if self.attempt(target, &message, Some(work.expires())).await != Delivery::Retry {
      self.0.store.finish_push(work).await?;
    }
    Ok(())
  }

  async fn attempt(
    &self,
    target: PushTarget,
    message: &PushMessage,
    expires: Option<u64>,
  ) -> Delivery {
    self.attempt_versioned(target, message, expires, None).await
  }

  async fn attempt_versioned(
    &self,
    target: PushTarget,
    message: &PushMessage,
    expires: Option<u64>,
    expected_version: Option<u64>,
  ) -> Delivery {
    let device = match &target {
      PushTarget::Device(key) => key.to_bytes(),
      PushTarget::Snapshot { device_key, .. } => device_key.to_bytes(),
    };
    let job = match message {
      PushMessage::Job { job_id, .. } => Some(job_id),
      _ => None,
    };
    let failed = |failure| push_failed(failure, &device, job);
    let (version, subscription, active_only) = match target {
      PushTarget::Device(_) => {
        let active_only = !matches!(message, PushMessage::Enrollment { .. });
        match self
          .0
          .store
          .push_subscription(device, self.0.clock.now(), active_only)
          .await
        {
          Ok(Some((version, subscription))) => (version, subscription, Some(active_only)),
          Ok(None) => return Delivery::Failed,
          Err(_) => {
            failed(PushFailure::Storage);
            return Delivery::Retry;
          }
        }
      }
      PushTarget::Snapshot {
        subscription_version,
        subscription,
        ..
      } => (subscription_version, subscription, None),
    };
    if expected_version.is_some_and(|expected| expected != version) {
      return Delivery::Failed;
    }

    let outcome = tokio::time::timeout(
      ATTEMPT_TIMEOUT,
      self.deliver(
        &subscription,
        version,
        message,
        expires,
        active_only.map(|active_only| (device, active_only)),
        expected_version.is_some(),
      ),
    )
    .await
    .unwrap_or(Err(PushFailure::Timeout))
    .unwrap_or_else(|failure| {
      failed(failure);
      match failure {
        PushFailure::Http(status) => classify(status, version),
        PushFailure::Destination | PushFailure::Request => Delivery::Failed,
        PushFailure::Timeout
        | PushFailure::Connection
        | PushFailure::Dns
        | PushFailure::Storage => Delivery::Retry,
      }
    });
    if let Delivery::Gone(version) = outcome
      && self.0.store.clear_gone_push(device, version).await.is_err()
    {
      failed(PushFailure::Storage);
      tracing::warn!("Web Push subscription cleanup could not complete");
      return Delivery::Retry;
    }
    outcome
  }

  async fn deliver(
    &self,
    subscription: &WebPushSubscription,
    version: u64,
    message: &PushMessage,
    expires: Option<u64>,
    live_device: Option<(Id, bool)>,
    approval: bool,
  ) -> Result<Delivery, PushFailure> {
    let deadline = match message {
      PushMessage::Job { deadline, .. } => {
        Some(expires.map_or(*deadline, |until| until.min(*deadline)))
      }
      _ => expires,
    };
    if deadline.is_some_and(|until| until <= self.0.clock.now()) {
      return Ok(Delivery::Failed);
    }
    let Ok(_permit) = self.0.connections.acquire().await else {
      return Ok(Delivery::Retry);
    };
    let destination = self
      .0
      .destinations
      .resolve(&subscription.endpoint)
      .await
      .map_err(|error| match error {
        DestinationError::Rejected => PushFailure::Destination,
        DestinationError::Resolution => PushFailure::Dns,
      })?;
    let make_request = |endpoint: &url::Url| {
      let now = self.0.clock.now();
      let Some(headers) = DeliveryHeaders::for_message(message, now, expires) else {
        return Ok(None);
      };
      let ttl = headers.ttl;
      self
        .0
        .request(endpoint, headers, &subscription.keys, message, now)
        .map(|request| Some((request, ttl)))
        .map_err(|_| PostError::Request)
    };
    let start = async |post: http::Post| {
      let enqueue = move |now| post.start(now, deadline);
      if let Some((device, active_only)) = live_device {
        let guard = match message {
          PushMessage::Job { job_id, .. } => Some(PushGuard::Job(job_id.to_bytes(), approval)),
          PushMessage::NotificationProbe { reservation_id, .. } => {
            Some(PushGuard::Probe(reservation_id.clone()))
          }
          PushMessage::Sync { account_id, .. } => Some(PushGuard::Sync(account_id.to_bytes())),
          _ => None,
        };
        self
          .0
          .store
          .start_device_push(
            device,
            version,
            active_only,
            guard,
            self.0.clock.clone(),
            enqueue,
          )
          .await
      } else {
        Ok(enqueue(self.0.clock.now()))
      }
    };
    match self.0.http.post(destination, make_request, start).await {
      Ok(Some(status)) => {
        let delivery = classify(status, version);
        self.0.response_warnings.record(status, delivery);
        match delivery {
          Delivery::Accepted | Delivery::Gone(_) => Ok(delivery),
          Delivery::Failed | Delivery::Retry => Err(PushFailure::Http(status)),
        }
      }
      Ok(None) => Ok(Delivery::Failed),
      Err(PostError::Timeout) => Err(PushFailure::Timeout),
      Err(PostError::Connection) => Err(PushFailure::Connection),
      Err(PostError::Request) => Err(PushFailure::Request),
      Err(PostError::Start) => Err(PushFailure::Storage),
    }
  }
}

impl PushSender for WebPush {
  fn send(&self, target: PushTarget, message: PushMessage) -> oneshot::Receiver<PushOutcome> {
    let (result, receiver) = oneshot::channel();
    let push = self.clone();
    tokio::spawn(async move {
      let _ = result.send(push.attempt(target, &message, None).await.into());
    });
    receiver
  }
}

impl Inner {
  fn request(
    &self,
    endpoint: &url::Url,
    headers: DeliveryHeaders,
    keys: &rime_api::PushKeys,
    message: &PushMessage,
    now: u64,
  ) -> Result<Request<Body>> {
    let auth = self.vapid.authorization(endpoint, now)?;
    let mut auth = header::HeaderValue::from_str(&auth)?;
    auth.set_sensitive(true);
    let mut request = Request::post("/")
      .header(header::AUTHORIZATION, auth)
      .header(header::CONTENT_ENCODING, "aes128gcm")
      .header(header::CONTENT_TYPE, "application/octet-stream")
      .header("urgency", headers.urgency);
    if let Some(topic) = headers.topic {
      request = request.header("topic", topic);
    }
    let payload = match message {
      PushMessage::NotificationProbe {
        variant: PushProbeVariant::V7,
        reservation_id,
      } => serde_json::to_vec(&serde_json::json!({
        "web_push": 8030,
        "notification": {
          "title": format!("Rime 試験通知 / v7 / {reservation_id}"),
          "navigate": format!(
            "{}/diagnostics?tap=1&variant=v7&probe={reservation_id}",
            self.app_origin
          ),
            // Older WebKit also requires the flag inside the notification (296770).
            "mutable": true,
        },
        "mutable": true
      }))?,
      _ => serde_json::to_vec(message)?,
    };
    Ok(request.body(Body::from(crypto::encrypt(keys, &payload)?))?)
  }
}

fn classify(status: StatusCode, version: u64) -> Delivery {
  match status {
    StatusCode::CREATED => Delivery::Accepted,
    StatusCode::NOT_FOUND | StatusCode::GONE => Delivery::Gone(version),
    StatusCode::TOO_MANY_REQUESTS => Delivery::Retry,
    _ if status.is_server_error() => Delivery::Retry,
    _ => Delivery::Failed,
  }
}

#[derive(Debug, PartialEq, Eq)]
struct DeliveryHeaders {
  ttl: u64,
  urgency: &'static str,
  topic: Option<String>,
}

impl DeliveryHeaders {
  fn for_message(message: &PushMessage, now: u64, expires: Option<u64>) -> Option<Self> {
    let (ttl, urgency, topic) = match message {
      PushMessage::Job {
        job_id, deadline, ..
      } => {
        let hash = Sha256::digest(job_id.to_bytes());
        // 24 bytes are exactly 32 Base64URL characters (RFC 8030).
        (
          deadline.saturating_sub(now),
          "high",
          Some(URL_SAFE_NO_PAD.encode(&hash[..24])),
        )
      }
      PushMessage::Enrollment { .. } => (300, "normal", None),
      PushMessage::NotificationProbe { .. } => (300, "high", None),
      PushMessage::DevicesChanged { .. } | PushMessage::Sync { .. } => (3600, "normal", None),
      PushMessage::Revoked { .. } => (24 * 3600, "high", None),
    };
    let ttl = expires.map_or(ttl, |until| ttl.min(until.saturating_sub(now)));
    (ttl > 0).then_some(Self {
      ttl,
      urgency,
      topic,
    })
  }
}

#[cfg(test)]
mod tests;
