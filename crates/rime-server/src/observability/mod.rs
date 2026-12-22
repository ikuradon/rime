//! Opt-in server telemetry with fixed output schemas.

mod fields;
mod metrics;
#[cfg(test)]
pub(crate) mod tests;

use std::{
  collections::VecDeque,
  io::{self, Write},
  net::SocketAddr,
  sync::{Arc, Mutex, PoisonError},
  time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context as _, Result};
use axum::http::StatusCode;
use rime_api::Hex32;
use sentry::{
  Client, ClientOptions, Hub, TransportFactory, TransportOptions,
  protocol::{Event, Exception, Level},
  transports::UreqHttpTransportOptions,
  types::{Dsn, Scheme},
};
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::{net::TcpListener, task::JoinHandle};
use tracing::{Metadata, Subscriber};
use tracing_subscriber::{
  EnvFilter, Layer,
  filter::{FilterExt as _, filter_fn},
  layer::SubscriberExt as _,
  util::SubscriberInitExt as _,
};

use self::fields::Shown;
pub(crate) use metrics::{JobMode, RelayDirection, metrics, relay_connected};

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

/// Settings for the server's metrics listener, log format and Sentry transport.
#[derive(Default)]
pub struct Config {
  metrics_addr: Option<SocketAddr>,
  json_logs: bool,
  dsn: Option<Dsn>,
}

impl std::fmt::Debug for Config {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Config").finish_non_exhaustive()
  }
}

impl Config {
  /// Loads process environment settings.
  ///
  /// # Errors
  /// A switch must be empty, `0` or `1`. The metrics address must be a
  /// loopback socket address and the Sentry DSN must use HTTPS.
  pub fn from_env() -> Result<Self> {
    Self::read(|name| match std::env::var(name) {
      Ok(value) => Ok(Some(value)),
      Err(std::env::VarError::NotPresent) => Ok(None),
      Err(std::env::VarError::NotUnicode(_)) => anyhow::bail!("invalid {name}"),
    })
  }

  fn read(get: impl Fn(&str) -> Result<Option<String>>) -> Result<Self> {
    let enabled = |name| match get(name)?.as_deref() {
      None | Some("" | "0") => Ok(false),
      Some("1") => Ok(true),
      Some(_) => anyhow::bail!("{name} must be 0 or 1"),
    };
    let metrics_addr = if enabled("RIME_METRICS")? {
      let ip = get("RIME_METRICS_ADDR")?
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "127.0.0.1:9090".into())
        .parse::<SocketAddr>()
        .ok()
        .filter(|addr| addr.ip().is_loopback())
        .context("RIME_METRICS_ADDR must be a loopback socket address")?;
      Some(ip)
    } else {
      None
    };
    let dsn = get("RIME_SENTRY_DSN")?
      .filter(|value| !value.is_empty())
      .map(|value| {
        value
          .parse::<Dsn>()
          .ok()
          .filter(|dsn| dsn.scheme() == Scheme::Https)
          .context("RIME_SENTRY_DSN must be a valid HTTPS Sentry DSN")
      })
      .transpose()?;
    Ok(Self {
      metrics_addr,
      json_logs: enabled("RIME_JSON_LOGS")?,
      dsn,
    })
  }

  async fn bind_metrics(&self) -> Result<Option<TcpListener>> {
    match self.metrics_addr {
      Some(addr) => Ok(Some(
        TcpListener::bind(addr)
          .await
          .context("could not bind RIME_METRICS_ADDR")?,
      )),
      None => Ok(None),
    }
  }

  /// Whether the daemon must remove messages from its logs and error output.
  pub fn scrubs_logs(&self) -> bool {
    self.json_logs || self.dsn.is_some()
  }

  /// Starts the configured sinks and installs the daemon's logging.
  ///
  /// # Errors
  /// Returns an error if the loopback listener cannot bind.
  ///
  /// # Panics
  /// Must be called once, before starting the daemon or installing another subscriber.
  pub async fn start(self) -> Result<Guard> {
    let listener = self.bind_metrics().await?;
    let sentry = self.sentry(Arc::new(SentryTransport));
    let client = sentry.as_ref().and_then(Hub::client);
    let metrics_task = listener.map(metrics::start);
    if self.scrubs_logs() {
      let filter = EnvFilter::builder()
        .with_regex(false)
        .try_from_env()
        .unwrap_or_else(|_| EnvFilter::new("info"));
      tracing_subscriber::registry()
        .with(ReportLayer::new(sentry))
        .with(
          LogLayer {
            json: self.json_logs,
            write: io::stdout,
          }
          .with_filter(filter),
        )
        .init();
      install_panic_hook();
    } else {
      let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
      tracing_subscriber::registry()
        .with(metrics_task.as_ref().map(|_| ReportLayer::new(None)))
        .with(tracing_subscriber::fmt::layer().with_filter(filter_fn(in_text_log).and(filter)))
        .init();
    }
    Ok(Guard {
      client,
      metrics_task,
    })
  }

  fn sentry(&self, transport: Arc<dyn TransportFactory>) -> Option<Hub> {
    let dsn = self.dsn.clone()?;
    let mut options = ClientOptions::default();
    options.dsn = Some(dsn);
    options.default_integrations = false;
    options.send_default_pii = false;
    options.server_name = None;
    options.shutdown_timeout = SHUTDOWN_TIMEOUT;
    options.before_breadcrumb = Some(Arc::new(|_| None));
    options.before_send = Some(Arc::new(|event| scrub_sentry(&event)));
    options.transport = Some(transport);
    let client = Client::from(options);
    // Neither process-wide Sentry options nor another hub's scope are used.
    Some(Hub::new(Some(Arc::new(client)), Arc::default()))
  }
}

fn install_panic_hook() {
  std::panic::set_hook(Box::new(|_| report(ErrorType::Panic)));
}

/// Keeps telemetry sinks active for the lifetime of the server.
pub struct Guard {
  client: Option<Arc<Client>>,
  metrics_task: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for Guard {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Guard").finish_non_exhaustive()
  }
}

impl Drop for Guard {
  fn drop(&mut self) {
    if let Some(task) = &self.metrics_task {
      task.abort();
    }
    if let Some(client) = &self.client {
      client.close(Some(SHUTDOWN_TIMEOUT));
    }
  }
}

struct SentryTransport;

impl TransportFactory for SentryTransport {
  fn create_transport_with_options(&self, options: TransportOptions) -> Arc<dyn sentry::Transport> {
    let agent = ureq::Agent::config_builder()
      .proxy(None)
      .max_redirects(0)
      .timeout_global(Some(SHUTDOWN_TIMEOUT))
      .build()
      .new_agent();
    Arc::new(
      UreqHttpTransportOptions::from(options)
        .with_agent(agent)
        .build(),
    )
  }
}

macro_rules! error_types {
  ($($(#[$attr:meta])* $variant:ident => $name:literal),+ $(,)?) => {
    /// Closed set of error types allowed in telemetry.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum ErrorType { $($(#[$attr])* $variant),+ }

    impl ErrorType {
      const ALL: &'static [Self] = &[$(Self::$variant),+];

      const fn as_str(self) -> &'static str {
        match self { $(Self::$variant => $name),+ }
      }

      fn parse(name: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|kind| kind.as_str() == name)
      }
    }
  };
}

error_types! {
  /// HTTP handler returned 503.
  ApiUnavailable => "api_unavailable",
  /// HTTP handler returned 500.
  ApiInternal => "api_internal",
  /// NIP-46 persistence or scheduled maintenance failed.
  JobStorage => "job_storage",
  /// NIP-46 publication or its acknowledgment failed.
  JobPublish => "job_publish",
  /// A push delivery or queue operation failed.
  PushDelivery => "push_delivery",
  /// A public repair intent entered a durable hold.
  LogRepairHeld => "log_repair_held",
  /// A public repair attempt could not be recorded.
  LogRepairUnrecorded => "log_repair_unrecorded",
  /// Connection to an external relay failed.
  RelayConnect => "relay_connect",
  /// The server could not start or continue serving.
  Server => "server",
  /// Rust panic.
  Panic => "panic",
  /// Other application ERROR event.
  Other => "other",
}

fn sentry_event(kind: ErrorType) -> Event<'static> {
  Event {
    level: if kind == ErrorType::Panic {
      Level::Fatal
    } else {
      Level::Error
    },
    exception: vec![Exception {
      ty: kind.as_str().to_owned(),
      ..Exception::default()
    }]
    .into(),
    ..Event::default()
  }
}

fn scrub_sentry(event: &Event<'_>) -> Option<Event<'static>> {
  let kind = ErrorType::parse(&event.exception.values.first()?.ty)?;
  // Rebuild instead of clearing selected fields. A newly added SDK field is
  // excluded by default, as are caller-supplied timestamps and identifiers.
  Some(sentry_event(kind))
}

const REPORT_TARGET: &str = "rime_server::observability::report";
const LISTENING_EVENT: &str = "rime.server_listening";

/// Reports the address obtained from the server's own listener.
pub fn server_listening(addr: SocketAddr) {
  tracing::info!(name: LISTENING_EVENT, target: "rime_server", addr = addr.to_string().as_str());
}

fn listener_addr(event: &tracing::Event<'_>) -> Option<SocketAddr> {
  #[derive(Default)]
  struct ListenerAddr(Option<SocketAddr>);
  impl tracing::field::Visit for ListenerAddr {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
      if field.name() == "addr" {
        self.0 = value.parse().ok();
      }
    }

    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
  }

  let meta = event.metadata();
  if meta.name() != LISTENING_EVENT || meta.module_path() != Some(module_path!()) {
    return None;
  }
  let mut field = ListenerAddr::default();
  event.record(&mut field);
  field.0
}

/// Records a failure without formatting the underlying error or its cause chain.
pub fn report(kind: ErrorType) {
  tracing::error!(target: REPORT_TARGET, error_type = kind.as_str());
}

/// Why a push did not reach the push service. None of these names the service or its address.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PushFailure {
  /// No answer in time.
  Timeout,
  /// The connection failed or was cut.
  Connection,
  /// The push service answered with this status.
  Http(StatusCode),
  /// The name of the push service did not resolve.
  Dns,
  /// The address of the push service is not allowed.
  Destination,
  /// This server could not build the request.
  Request,
  /// This server could not read or store what the delivery needs.
  Storage,
}

impl PushFailure {
  const fn kind(self) -> &'static str {
    match self {
      Self::Timeout => "timeout",
      Self::Connection => "connection",
      Self::Http(_) => "http_status",
      Self::Dns => "dns",
      Self::Destination => "destination",
      Self::Request => "request",
      Self::Storage => "storage",
    }
  }
}

const PUSH_FAILED_EVENT: &str = "rime.push_delivery_failed";

/// Records a push that failed. The device is named by the first 8 digits of its public key.
pub(crate) fn push_failed(failure: PushFailure, device: &[u8; 32], job: Option<&Hex32>) {
  let device = Hex32::from_bytes(device);
  let status = match failure {
    PushFailure::Http(status) => Some(status.as_u16()),
    _ => None,
  };
  tracing::error!(name: PUSH_FAILED_EVENT, target: REPORT_TARGET,
    error_type = ErrorType::PushDelivery.as_str(), kind = failure.kind(), status,
    device = &device.as_str()[..8], job_id = job.map(Hex32::as_str), "push delivery failed");
}

/// The other reports only count failures that have a line of their own.
fn in_text_log(meta: &Metadata<'_>) -> bool {
  meta.target() != REPORT_TARGET || meta.name() == PUSH_FAILED_EVENT
}

pub(crate) fn log_repair_publication_held() {
  tracing::error!(name: "rime.log_repair_publication_held", target: REPORT_TARGET,
    error_type = ErrorType::LogRepairHeld.as_str(), "log_repair_publication_held");
}

pub(crate) fn log_repair_attempt_unrecorded() {
  tracing::error!(name: "rime.log_repair_attempt_unrecorded", target: REPORT_TARGET,
    error_type = ErrorType::LogRepairUnrecorded.as_str(), "log_repair_attempt_unrecorded");
}

fn is_server_event(meta: &Metadata<'_>) -> bool {
  meta
    .module_path()
    .is_some_and(|module| module == "rime_server" || module.starts_with("rime_server::"))
}

fn event_error(event: &tracing::Event<'_>) -> Option<ErrorType> {
  let meta = event.metadata();
  if *meta.level() != tracing::Level::ERROR || !is_server_event(meta) {
    return None;
  }
  if meta.target() == REPORT_TARGET && meta.module_path() == Some(module_path!()) {
    #[derive(Default)]
    struct ErrorTypeField(Option<ErrorType>);
    impl tracing::field::Visit for ErrorTypeField {
      fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "error_type" {
          self.0 = ErrorType::parse(value);
        }
      }

      fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
    }
    let mut field = ErrorTypeField::default();
    event.record(&mut field);
    return field.0;
  }
  Some(ErrorType::Other)
}

struct ReportLayer {
  sentry: Option<SentryReporter>,
}

impl ReportLayer {
  fn new(sentry: Option<Hub>) -> Self {
    Self {
      sentry: sentry.map(|hub| SentryReporter {
        hub,
        rate: Mutex::default(),
      }),
    }
  }
}

const SENTRY_WINDOW: Duration = Duration::from_mins(1);
const SENTRY_EVENTS_PER_WINDOW: usize = 6;

#[derive(Default)]
struct SentryRate {
  last_by_type: [Option<Instant>; ErrorType::ALL.len()],
  recent: VecDeque<Instant>,
}

impl SentryRate {
  fn allow(&mut self, kind: ErrorType, now: Instant) -> bool {
    let last = &mut self.last_by_type[kind as usize];
    if last.is_some_and(|previous| now.duration_since(previous) < SENTRY_WINDOW) {
      return false;
    }
    while self
      .recent
      .front()
      .is_some_and(|previous| now.duration_since(*previous) >= SENTRY_WINDOW)
    {
      self.recent.pop_front();
    }
    if self.recent.len() >= SENTRY_EVENTS_PER_WINDOW {
      return false;
    }
    *last = Some(now);
    self.recent.push_back(now);
    true
  }
}

struct SentryReporter {
  hub: Hub,
  rate: Mutex<SentryRate>,
}

impl SentryReporter {
  fn capture(&self, kind: ErrorType) {
    let allowed = self
      .rate
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .allow(kind, Instant::now());
    if allowed {
      self.hub.capture_event(sentry_event(kind));
    }
  }
}

impl<S: Subscriber> Layer<S> for ReportLayer {
  fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
    if self.sentry.is_none() && metrics().is_none() {
      return;
    }
    if let Some(kind) = event_error(event) {
      if let Some(metrics) = metrics() {
        metrics.error(kind);
      }
      if let Some(sentry) = &self.sentry {
        sentry.capture(kind);
      }
    }
  }
}

struct LogLayer<F> {
  json: bool,
  write: F,
}

#[derive(Serialize)]
struct LogLine<'a> {
  timestamp_unix_ms: u64,
  level: &'static str,
  module: &'a str,
  line: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  event: Option<&'a str>,
  #[serde(skip_serializing_if = "Option::is_none")]
  addr: Option<SocketAddr>,
  #[serde(skip_serializing_if = "Option::is_none")]
  error_type: Option<&'static str>,
  #[serde(skip_serializing_if = "Option::is_none")]
  message: Option<&'a str>,
  #[serde(skip_serializing_if = "Map::is_empty")]
  fields: &'a Map<String, Value>,
}

impl<S: Subscriber, W: Write, F: Fn() -> W + 'static> Layer<S> for LogLayer<F> {
  fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
    let meta = event.metadata();
    if !is_server_event(meta) {
      return;
    }
    let shown = Shown::of(event);
    let line = LogLine {
      timestamp_unix_ms: u64::try_from(
        SystemTime::now()
          .duration_since(UNIX_EPOCH)
          .unwrap_or_default()
          .as_millis(),
      )
      .unwrap_or(u64::MAX),
      level: meta.level().as_str(),
      module: meta.module_path().unwrap_or("rime_server"),
      line: meta.line(),
      event: meta.name().strip_prefix("rime."),
      addr: listener_addr(event),
      error_type: event_error(event).map(ErrorType::as_str),
      message: shown.message.as_deref(),
      fields: &shown.fields,
    };
    // Serialize first and write the complete line in one operation.
    let output = if self.json {
      let Ok(mut output) = serde_json::to_string(&line) else {
        return;
      };
      output.push('\n');
      output
    } else if let Some(addr) = line.addr {
      format!(
        "{} {} rime_server: rime-server listening addr={addr}\n",
        line.timestamp_unix_ms, line.level
      )
    } else {
      format!(
        "{} {} {}:{} {}{}\n",
        line.timestamp_unix_ms,
        line.level,
        line.module,
        line.line.unwrap_or_default(),
        line
          .message
          .or(line.event)
          .or(line.error_type)
          .unwrap_or_default(),
        shown.text()
      )
    };
    let _ = (self.write)().write_all(output.as_bytes());
  }
}
