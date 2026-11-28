use std::{
  collections::HashMap,
  fmt::Write as _,
  sync::{Mutex, MutexGuard, OnceLock, PoisonError},
  time::{Duration, Instant},
};

use axum::{
  Router, extract::State, http::header::CONTENT_TYPE, response::IntoResponse, routing::get,
};
use tokio::{net::TcpListener, task::JoinHandle};

use super::ErrorType;
use crate::store::Id;

static METRICS: OnceLock<Metrics> = OnceLock::new();
const BUCKETS_MS: [u64; 14] = [
  50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
  3_600_000,
];
const MAX_TIMINGS: usize = 8192;
const TIMING_TTL: Duration = Duration::from_mins(90);
const PRUNE_INTERVAL: Duration = Duration::from_secs(30);

pub(super) fn start(listener: TcpListener) -> JoinHandle<()> {
  let metrics = METRICS.get_or_init(Metrics::default);
  tokio::spawn(async move {
    if axum::serve(listener, router(metrics)).await.is_err() {
      super::report(ErrorType::Server);
    }
  })
}

pub(super) fn router(metrics: &'static Metrics) -> Router {
  Router::new()
    .route("/metrics", get(scrape))
    .with_state(metrics)
}

async fn scrape(State(metrics): State<&'static Metrics>) -> impl IntoResponse {
  (
    [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
    metrics.render(),
  )
}

pub(crate) fn metrics() -> Option<&'static Metrics> {
  METRICS.get()
}

#[derive(Default)]
pub(crate) struct Metrics(Mutex<StateData>);

#[derive(Default)]
struct StateData {
  counts: Counts,
  jobs: HashMap<Id, Timing>,
  outbox: HashMap<Id, Timing>,
  last_pruned: Option<Instant>,
}

#[derive(Clone)]
struct Counts {
  push_to_claim: Histogram,
  claim_to_publish: Histogram,
  push_to_publish: Histogram,
  automatic_wait: Histogram,
  approval_wait: Histogram,
  approval_started: u64,
  completed: [u64; 3],
  lease_expirations: u64,
  relay_connections: [u64; 2],
  errors: [u64; ErrorType::ALL.len()],
}

impl Default for Counts {
  fn default() -> Self {
    Self {
      push_to_claim: Histogram::default(),
      claim_to_publish: Histogram::default(),
      push_to_publish: Histogram::default(),
      automatic_wait: Histogram::default(),
      approval_wait: Histogram::default(),
      approval_started: 0,
      completed: [0; 3],
      lease_expirations: 0,
      relay_connections: [0; 2],
      errors: [0; ErrorType::ALL.len()],
    }
  }
}

#[derive(Clone, Copy)]
struct Timing {
  push: Instant,
  claim: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobMode {
  Automatic,
  Approval,
  Legacy,
}

impl StateData {
  fn prune(&mut self, now: Instant) {
    if self
      .last_pruned
      .is_none_or(|previous| now.duration_since(previous) >= PRUNE_INTERVAL)
    {
      self
        .jobs
        .retain(|_, timing| now.duration_since(timing.push) < TIMING_TTL);
      self
        .outbox
        .retain(|_, timing| now.duration_since(timing.push) < TIMING_TTL);
      self.last_pruned = Some(now);
    }
  }
}

impl Metrics {
  fn lock(&self) -> MutexGuard<'_, StateData> {
    self.0.lock().unwrap_or_else(PoisonError::into_inner)
  }

  pub(crate) fn push_started(&self, job: Id, at: Instant) {
    let mut state = self.lock();
    state.prune(at);
    if state.jobs.len() < MAX_TIMINGS {
      state.jobs.entry(job).or_insert(Timing {
        push: at,
        claim: None,
      });
    }
  }

  pub(crate) fn job_claimed(&self, job: Id, at: Instant) {
    let mut state = self.lock();
    if let Some(timing) = state.jobs.get_mut(&job)
      && at.duration_since(timing.push) < TIMING_TTL
      && timing.claim.is_none()
    {
      timing.claim = Some(at);
      let wait = at.duration_since(timing.push);
      state.counts.push_to_claim.observe(wait);
    }
  }

  pub(crate) fn approval_started(&self) {
    self.lock().counts.approval_started += 1;
  }

  pub(crate) fn job_ended(
    &self,
    job: Id,
    response: Option<Id>,
    mode: Option<JobMode>,
    approval_wait: Option<Duration>,
  ) {
    let mut state = self.lock();
    let now = Instant::now();
    state.prune(now);
    let timing = state.jobs.remove(&job);
    if let Some(mode) = mode {
      state.counts.completed[mode as usize] += 1;
      if mode == JobMode::Automatic
        && let Some(timing) = timing
        && let Some(claim) = timing.claim
        && now.duration_since(timing.push) < TIMING_TTL
      {
        state
          .counts
          .automatic_wait
          .observe(claim.duration_since(timing.push));
      }
    }
    if let Some(wait) = approval_wait {
      state.counts.approval_wait.observe(wait);
    }
    if let (Some(response), Some(timing)) = (response, timing)
      && state.outbox.len() < MAX_TIMINGS
    {
      state.outbox.entry(response).or_insert(timing);
    }
  }

  pub(crate) fn response_published(&self, event: Id, at: Instant) {
    let mut state = self.lock();
    if let Some(timing) = state.outbox.remove(&event)
      && at.duration_since(timing.push) < TIMING_TTL
    {
      state
        .counts
        .push_to_publish
        .observe(at.duration_since(timing.push));
      if let Some(claim) = timing.claim {
        state
          .counts
          .claim_to_publish
          .observe(at.duration_since(claim));
      }
    }
  }

  pub(crate) fn lease_expired(&self) {
    self.lock().counts.lease_expirations += 1;
  }

  pub(super) fn error(&self, kind: ErrorType) {
    self.lock().counts.errors[kind as usize] += 1;
  }

  pub(super) fn render(&self) -> String {
    // The snapshot excludes correlation IDs entirely.
    let counts = self.lock().counts.clone();
    counts.render()
  }
}

impl Counts {
  fn render(&self) -> String {
    let mut out = String::new();
    self
      .automatic_wait
      .render(&mut out, "rime_job_automatic_wait_seconds");
    self
      .push_to_claim
      .render(&mut out, "rime_job_push_to_claim_seconds");
    self
      .claim_to_publish
      .render(&mut out, "rime_job_claim_to_publish_seconds");
    self
      .push_to_publish
      .render(&mut out, "rime_job_push_to_publish_seconds");
    self
      .approval_wait
      .render(&mut out, "rime_job_approval_wait_seconds");
    let _ = writeln!(
      out,
      "# TYPE rime_job_approval_waits_started_total counter\n\
       rime_job_approval_waits_started_total {}\n\
       # TYPE rime_jobs_completed_total counter\n\
       rime_jobs_completed_total{{mode=\"automatic\"}} {}\n\
       rime_jobs_completed_total{{mode=\"approval\"}} {}\n\
       rime_jobs_completed_total{{mode=\"legacy\"}} {}\n\
       # TYPE rime_job_leases_expired_total counter\n\
       rime_job_leases_expired_total {}\n\
       # TYPE rime_relay_connections gauge\n\
       rime_relay_connections{{direction=\"inbound\"}} {}\n\
       rime_relay_connections{{direction=\"outbound\"}} {}\n\
       # TYPE rime_errors_total counter",
      self.approval_started,
      self.completed[JobMode::Automatic as usize],
      self.completed[JobMode::Approval as usize],
      self.completed[JobMode::Legacy as usize],
      self.lease_expirations,
      self.relay_connections[RelayDirection::Inbound as usize],
      self.relay_connections[RelayDirection::Outbound as usize],
    );
    for (&kind, count) in ErrorType::ALL.iter().zip(self.errors) {
      let _ = writeln!(
        out,
        "rime_errors_total{{type=\"{}\"}} {count}",
        kind.as_str()
      );
    }
    out
  }
}

#[derive(Clone, Default)]
struct Histogram {
  buckets: [u64; BUCKETS_MS.len() + 1],
  sum: f64,
}

impl Histogram {
  fn observe(&mut self, value: Duration) {
    let bucket = BUCKETS_MS.partition_point(|ms| Duration::from_millis(*ms) < value);
    self.buckets[bucket] += 1;
    self.sum += value.as_secs_f64();
  }

  fn render(&self, out: &mut String, name: &str) {
    let _ = writeln!(out, "# TYPE {name} histogram");
    let mut count = 0;
    for (ms, observations) in BUCKETS_MS.iter().zip(self.buckets) {
      count += observations;
      let bound = Duration::from_millis(*ms).as_secs_f64();
      let _ = writeln!(out, "{name}_bucket{{le=\"{bound}\"}} {count}");
    }
    count += self.buckets[BUCKETS_MS.len()];
    let _ = writeln!(
      out,
      "{name}_bucket{{le=\"+Inf\"}} {count}\n{name}_sum {}\n{name}_count {count}",
      self.sum
    );
  }
}

#[derive(Clone, Copy)]
pub(crate) enum RelayDirection {
  Inbound,
  Outbound,
}

pub(crate) struct RelayConnection(&'static Metrics, RelayDirection);

pub(crate) fn relay_connected(direction: RelayDirection) -> Option<RelayConnection> {
  let metrics = metrics()?;
  metrics.lock().counts.relay_connections[direction as usize] += 1;
  Some(RelayConnection(metrics, direction))
}

impl Drop for RelayConnection {
  fn drop(&mut self) {
    self.0.lock().counts.relay_connections[self.1 as usize] -= 1;
  }
}
