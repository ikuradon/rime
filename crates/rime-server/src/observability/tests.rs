#![allow(clippy::unwrap_used)]

use std::{
  io::Write,
  process::Command,
  sync::{Arc, Mutex},
  time::{Duration, Instant},
};

use sentry::{
  Envelope, Transport, TransportFactory,
  protocol::{Breadcrumb, Request, User},
};
use tracing_subscriber::layer::SubscriberExt as _;

use super::metrics::{JobMode, Metrics};
use super::{
  Config, ErrorType, LogLayer, ReportLayer, SENTRY_EVENTS_PER_WINDOW, SENTRY_WINDOW, SentryRate,
  install_panic_hook, sentry_event,
};

const PROHIBITED: [&str; 20] = [
  "device-share-fixture",
  "device-key-fixture",
  "nsec1fixture",
  "recovery-kit-fixture",
  "nonce-fixture",
  "event-body-fixture",
  "event-content-fixture",
  "nip44-plaintext-fixture",
  "nip44-ciphertext-fixture",
  "nip04-plaintext-fixture",
  "nip04-ciphertext-fixture",
  "bunker://example.invalid?secret=bunker-secret-fixture",
  "bunker-secret-fixture",
  "invite-code-fixture",
  "session-token-fixture",
  "https://push.example.invalid/endpoint-fixture",
  "endpoint-fixture",
  "203.0.113.42",
  "198.51.100.9",
  "2001:db8::1",
];
const PUSH_KEYS: [&str; 2] = ["push-auth-key-fixture", "push-p256dh-key-fixture"];

fn payload() -> String {
  PROHIBITED
    .into_iter()
    .chain(PUSH_KEYS)
    .collect::<Vec<_>>()
    .join(" ")
}

fn assert_scrubbed(serialized: &str) {
  for secret in PROHIBITED.into_iter().chain(PUSH_KEYS) {
    assert!(!serialized.contains(secret), "telemetry retained {secret}");
  }
}

#[derive(Default)]
struct MockTransport(Mutex<Vec<Envelope>>);

impl Transport for MockTransport {
  fn send_envelope(&self, envelope: Envelope) {
    self.0.lock().unwrap().push(envelope);
  }
}

fn configured_sentry() -> Config {
  Config::read(|name| {
    Ok(match name {
      "RIME_SENTRY_DSN" => Some("https://mock-public-key@example.invalid/1".into()),
      _ => None,
    })
  })
  .unwrap()
}

#[tokio::test]
async fn defaults_have_no_metrics_listener_or_sentry_transport() {
  let config = Config::read(|name| {
    Ok(match name {
      // SDK or address settings alone cannot opt in.
      "SENTRY_DSN" => Some("https://mock-public-key@example.invalid/1".into()),
      "RIME_METRICS_ADDR" => Some("0.0.0.0:9090".into()),
      _ => None,
    })
  })
  .unwrap();
  let transport: Arc<dyn TransportFactory> =
    Arc::new(|_: &sentry::ClientOptions| -> Arc<dyn Transport> {
      panic!("transport must not be created");
    });
  assert!(config.sentry(transport).is_none());
  assert!(config.bind_metrics().await.unwrap().is_none());
  assert!(!config.json_logs);
  assert!(!config.scrubs_logs());
  assert!(configured_sentry().scrubs_logs());
}

#[test]
fn sentry_rate_limits_each_error_type_and_all_types_per_rolling_minute() {
  let now = Instant::now();
  let mut rate = SentryRate::default();
  for &kind in &ErrorType::ALL[..SENTRY_EVENTS_PER_WINDOW] {
    assert!(rate.allow(kind, now));
    assert!(!rate.allow(kind, now + Duration::from_secs(1)));
  }
  let overflow = ErrorType::ALL[SENTRY_EVENTS_PER_WINDOW];
  assert!(!rate.allow(overflow, now + Duration::from_secs(59)));
  assert!(rate.allow(overflow, now + SENTRY_WINDOW));
  assert!(rate.allow(ErrorType::ALL[0], now + SENTRY_WINDOW));
}

#[tokio::test]
async fn metrics_configuration_binds_only_loopback() {
  let config = |addr: Option<&str>| {
    Config::read(|name| {
      Ok(match name {
        "RIME_METRICS" => Some("1".into()),
        "RIME_METRICS_ADDR" => addr.map(str::to_owned),
        _ => None,
      })
    })
  };
  assert_eq!(
    config(None).unwrap().metrics_addr.unwrap().to_string(),
    "127.0.0.1:9090"
  );
  for addr in ["0.0.0.0:0", "[::]:0", "192.0.2.1:0", "[::ffff:127.0.0.1]:0"] {
    assert!(config(Some(addr)).is_err());
  }
  assert!(config(Some("[::1]:0")).is_ok());
  let listener = config(Some("127.0.0.1:0"))
    .unwrap()
    .bind_metrics()
    .await
    .unwrap()
    .unwrap();
  assert!(listener.local_addr().unwrap().ip().is_loopback());
}

#[test]
fn sentry_before_send_rebuilds_envelopes_without_untrusted_data() {
  let transport = Arc::new(MockTransport::default());
  let hub = configured_sentry()
    .sentry(Arc::new(transport.clone()))
    .unwrap();
  let secrets = payload();
  hub.add_breadcrumb(Breadcrumb {
    message: Some(secrets.clone()),
    ..Breadcrumb::default()
  });
  let mut event = sentry_event(ErrorType::Other);
  event.message = Some(secrets.clone());
  event.server_name = Some(secrets.clone().into());
  event.user = Some(User {
    ip_address: Some("203.0.113.42".parse().unwrap()),
    username: Some(secrets.clone()),
    ..User::default()
  });
  event.request = Some(Request {
    data: Some(secrets.clone()),
    url: Some(
      "https://push.example.invalid/endpoint-fixture"
        .parse()
        .unwrap(),
    ),
    headers: [
      ("x-session".into(), secrets.clone()),
      ("X-Forwarded-For".into(), "198.51.100.9".into()),
      ("Forwarded".into(), "for=\"[2001:db8::1]\"".into()),
    ]
    .into(),
    ..Request::default()
  });
  event
    .extra
    .insert("arbitrary".into(), secrets.clone().into());
  event.tags.insert(secrets.clone(), secrets.clone());
  event.exception.values[0].value = Some(secrets.clone());
  event.breadcrumbs = vec![Breadcrumb {
    message: Some(secrets.clone()),
    ..Breadcrumb::default()
  }]
  .into();
  let mut unknown = event.clone();
  unknown.exception.values[0].ty = secrets;
  hub.capture_event(unknown);
  hub.capture_event(event);
  let sent = transport.0.lock().unwrap();
  assert_eq!(sent.len(), 1);
  let mut bytes = Vec::new();
  sent[0].to_writer(&mut bytes).unwrap();
  let encoded = String::from_utf8(bytes).unwrap();
  assert_scrubbed(&encoded);
  let event = sent[0].event().unwrap();
  assert_eq!(event.exception.values[0].ty, "other");
  assert!(event.user.is_none() && event.request.is_none() && event.server_name.is_none());
  assert!(event.breadcrumbs.values.is_empty() && event.extra.is_empty() && event.tags.is_empty());
}

#[derive(Clone, Default)]
pub(crate) struct LogBuffer(Arc<Mutex<Vec<u8>>>);

impl LogBuffer {
  /// Collects this thread's events as the server writes them with `RIME_JSON_LOGS=1`.
  pub(crate) fn json() -> ((tracing::subscriber::DefaultGuard, tracing::Dispatch), Self) {
    let logs = Self::default();
    let write = logs.clone();
    let subscriber = tracing_subscriber::registry().with(LogLayer {
      json: true,
      write: move || write.clone(),
    });
    let guard = tracing::subscriber::set_default(subscriber);
    // With a single subscriber, tracing asks only the thread that meets an event first whether the event is
    // wanted. That can be another test. With a second one it asks them all.
    let second = tracing::Dispatch::new(tracing_subscriber::registry());
    ((guard, second), logs)
  }

  pub(crate) fn lines(&self) -> Vec<serde_json::Value> {
    String::from_utf8(self.0.lock().unwrap().clone())
      .unwrap()
      .lines()
      .map(|line| serde_json::from_str(line).unwrap())
      .collect()
  }
}

impl Write for LogBuffer {
  fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
    self.0.lock().unwrap().write(bytes)
  }

  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

#[test]
fn repair_events_keep_fixed_names_and_error_types_under_scrubbing() {
  let logs = LogBuffer::default();
  let subscriber = tracing_subscriber::registry().with(LogLayer {
    json: true,
    write: {
      let logs = logs.clone();
      move || logs.clone()
    },
  });
  tracing::subscriber::with_default(subscriber, || {
    super::log_repair_publication_held();
    super::log_repair_attempt_unrecorded();
  });
  let output = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
  let expected = [
    ("log_repair_publication_held", "log_repair_held"),
    ("log_repair_attempt_unrecorded", "log_repair_unrecorded"),
  ];
  assert_eq!(output.lines().count(), expected.len());
  for (line, (event, error_type)) in output.lines().zip(expected) {
    let line: serde_json::Value = serde_json::from_str(line).unwrap();
    assert_eq!(line["event"], event);
    assert_eq!(line["error_type"], error_type);
    assert_eq!(line["level"], "ERROR");
  }
}

#[test]
fn json_lines_carry_the_message_and_only_the_listed_fields() {
  let (_guard, logs) = LogBuffer::json();
  let job = "ab".repeat(32);
  tracing::warn!(
    category = "sqlite",
    sqlite_code = ?rusqlite::ErrorCode::DiskFull,
    sqlite_extended_code = 13,
    error = %payload(),
    cidr = "198.51.100.0/24",
    endpoint = PROHIBITED[15],
    "API storage operation failed"
  );
  tracing::warn!(intent = "binding", count = 1, job_ids = ?[&job], "unreconciled shared job intents");
  tracing::warn!(
    reason = "rate-limited: signer request queue is full",
    total = 1,
    "relay overload"
  );
  tracing::warn!(
    reason = "relay fe80:: is full",
    kind = "192.0.2.1:443",
    "relay overload"
  );
  let lines = logs.lines();
  assert_eq!(lines[0]["message"], "API storage operation failed");
  assert_eq!(
    lines[0]["fields"],
    serde_json::json!({ "category": "sqlite", "sqlite_code": "DiskFull", "sqlite_extended_code": 13 })
  );
  assert_eq!(
    lines[1]["fields"],
    serde_json::json!({ "intent": "binding", "count": 1, "job_ids": [job] })
  );
  assert_eq!(
    lines[2]["fields"],
    serde_json::json!({ "reason": "rate-limited: signer request queue is full", "total": 1 })
  );
  assert!(lines[3].get("fields").is_none());
}

#[test]
fn a_listed_name_or_a_message_does_not_let_a_secret_through() {
  let (_guard, logs) = LogBuffer::json();
  let key = "cd".repeat(32);
  for secret in [
    &payload(),
    PROHIBITED[15],
    "203.0.113.42",
    "2001:db8::1",
    &key,
  ] {
    tracing::warn!(reason = secret, kind = ?secret, job_id = secret, job_ids = ?[secret], "{secret}");
  }
  let lines = logs.lines();
  assert_eq!(lines.len(), 5);
  for line in &lines {
    assert_scrubbed(&line.to_string());
    assert!(line.get("message").is_none());
  }
  // The names of job IDs are the only ones that take a whole ID.
  assert_eq!(
    lines[4]["fields"],
    serde_json::json!({ "job_id": key, "job_ids": [key] })
  );
}

/// The log layer cannot see whether a message was formatted, so no message may be.
#[test]
fn every_log_message_is_a_fixed_text() {
  fn sources(directory: &std::path::Path, found: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(directory).unwrap() {
      let path = entry.unwrap().path();
      if path.file_stem().is_some_and(|name| name == "tests") {
        continue;
      }
      if path.is_dir() {
        sources(&path, found);
      } else if path.extension().is_some_and(|extension| extension == "rs") {
        found.push(path);
      }
    }
  }
  let mut files = Vec::new();
  sources(
    &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
    &mut files,
  );
  let mut events = 0;
  for file in files {
    let source = std::fs::read_to_string(&file).unwrap();
    for level in ["error", "warn", "info", "debug", "trace"] {
      for (_, rest) in source
        .match_indices(&format!("tracing::{level}!("))
        .map(|(at, name)| source[at..].split_at(name.len()))
      {
        let mut depth = 1;
        let end = rest
          .find(|c| {
            depth += i32::from(c == '(') - i32::from(c == ')');
            depth == 0
          })
          .unwrap();
        assert!(
          !rest[..end].contains('{'),
          "{}: a formatted log message: {}",
          file.display(),
          &rest[..end]
        );
        events += 1;
      }
    }
  }
  assert!(events > 40, "found only {events} events");
}

#[test]
fn startup_logs_retain_only_the_listener_address() {
  let addr = "127.0.0.1:12345";
  for json in [false, true] {
    let logs = LogBuffer::default();
    let subscriber = tracing_subscriber::registry().with(LogLayer {
      json,
      write: {
        let logs = logs.clone();
        move || logs.clone()
      },
    });
    tracing::subscriber::with_default(subscriber, || {
      super::server_listening(addr.parse().unwrap());
      tracing::info!(
        name: "rime.server_listening",
        addr = "203.0.113.42:31337",
        tcp_peer = "203.0.113.42:31337",
        x_forwarded_for = "198.51.100.9",
        relay_peer = "[2001:db8::1]:443",
      );
    });
    let output = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert_scrubbed(&output);
    if json {
      let mut lines = output
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap());
      assert_eq!(lines.next().unwrap()["addr"], addr);
      assert!(lines.next().unwrap().get("addr").is_none());
      assert!(lines.next().is_none());
    } else {
      assert!(output.contains("rime-server listening addr=127.0.0.1:12345"));
      assert_eq!(output.matches("addr=").count(), 1);
    }
  }
}

#[tokio::test]
async fn configured_scrubbing_alone_replaces_the_panic_hook() {
  const CHILD: &str = "RIME_TEST_CONFIGURED_PANIC_HOOK";
  const MARKER: &str = "synthetic-panic-details";
  if std::env::var_os(CHILD).is_some() {
    let _guard = Config::from_env().unwrap().start().await.unwrap();
    assert!(std::panic::catch_unwind(|| panic!("{MARKER}")).is_err());
    return;
  }
  for scrub in [false, true] {
    let mut child = Command::new(std::env::current_exe().unwrap());
    child
      .args([
        "--exact",
        "observability::tests::configured_scrubbing_alone_replaces_the_panic_hook",
        "--nocapture",
      ])
      .env_clear()
      .env(CHILD, "1");
    if scrub {
      child.env("RIME_JSON_LOGS", "1");
    }
    let output = child.output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(stdout.contains("\"error_type\":\"panic\""), scrub);
    assert!(!stdout.contains(MARKER));
    assert_eq!(
      String::from_utf8(output.stderr).unwrap().contains(MARKER),
      !scrub
    );
  }
}

#[test]
fn log_and_panic_pipeline_scrubs_payloads_before_mock_transport() {
  const CHILD: &str = "RIME_TEST_OBSERVABILITY_PANIC_CHILD";
  if std::env::var_os(CHILD).is_none() {
    let output = Command::new(std::env::current_exe().unwrap())
      .args([
        "--exact",
        "observability::tests::log_and_panic_pipeline_scrubs_payloads_before_mock_transport",
        "--nocapture",
      ])
      .env(CHILD, "1")
      .output()
      .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert_scrubbed(&String::from_utf8(output.stderr).unwrap());
    return;
  }

  let logs = LogBuffer::default();
  let transport = Arc::new(MockTransport::default());
  let hub = configured_sentry().sentry(Arc::new(transport.clone()));
  let subscriber = tracing_subscriber::registry()
    .with(LogLayer {
      json: true,
      write: {
        let logs = logs.clone();
        move || logs.clone()
      },
    })
    .with(ReportLayer::new(hub));
  let hook = std::panic::take_hook();
  install_panic_hook();
  tracing::subscriber::with_default(subscriber, || {
    let error = anyhow::anyhow!("error input: {}", payload());
    let span = tracing::info_span!("request", untrusted = %error);
    let _entered = span.enter();
    tracing::error!(error = ?error, "{}", payload());
    super::report(ErrorType::ApiInternal);
    super::report(ErrorType::ApiInternal);
    let result = std::panic::catch_unwind(|| panic!("{}", payload()));
    assert!(result.is_err());
  });
  std::panic::set_hook(hook);

  let lines = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
  assert_scrubbed(&lines);
  let kinds: Vec<_> = lines
    .lines()
    .map(|line| {
      let line: serde_json::Value = serde_json::from_str(line).unwrap();
      line["error_type"].as_str().unwrap().to_owned()
    })
    .collect();
  assert_eq!(kinds, ["other", "api_internal", "api_internal", "panic"]);
  let outgoing = transport.0.lock().unwrap();
  for (envelope, kind) in outgoing.iter().zip(["other", "api_internal", "panic"]) {
    let mut encoded = Vec::new();
    envelope.to_writer(&mut encoded).unwrap();
    assert_scrubbed(&String::from_utf8(encoded).unwrap());
    assert_eq!(envelope.event().unwrap().exception.values[0].ty, kind);
  }
  assert_eq!(outgoing.len(), 3);
}

#[test]
fn metrics_expose_only_aggregate_timings_and_fixed_labels() {
  let metrics = Metrics::default();
  let mut job = [0; 32];
  let secret = PROHIBITED[1].as_bytes();
  job[..secret.len()].copy_from_slice(secret);
  let event = [b'x'; 32];
  let now = Instant::now();
  let earlier = |seconds| now.checked_sub(Duration::from_secs(seconds)).unwrap();
  metrics.push_started(job, earlier(20));
  metrics.push_started(job, earlier(15));
  metrics.job_claimed(job, earlier(10));
  metrics.job_claimed(job, earlier(8));
  metrics.job_ended(job, Some(event), Some(JobMode::Automatic), None);
  metrics.response_published(event, now);
  metrics.response_published(event, now);
  metrics.approval_started();
  metrics.job_ended(
    [1; 32],
    None,
    Some(JobMode::Approval),
    Some(Duration::from_secs(42)),
  );
  metrics.lease_expired();
  metrics.error(ErrorType::PushDelivery);
  // Exercise the output with live correlation identifiers in both maps.
  metrics.push_started(job, now);
  metrics.job_ended(job, Some(event), None, None);
  metrics.push_started(job, now);
  let output = metrics.render();
  assert_scrubbed(&output);
  assert!(!output.contains(&"78".repeat(32)));
  assert!(!output.contains("6465766963652d6b65792d66697874757265"));
  for line in [
    "rime_job_push_to_claim_seconds_count 1",
    "rime_job_push_to_claim_seconds_sum 10",
    "rime_job_claim_to_publish_seconds_sum 10",
    "rime_job_push_to_publish_seconds_sum 20",
    "rime_job_automatic_wait_seconds_sum 10",
    "rime_job_approval_wait_seconds_sum 42",
    "rime_job_approval_waits_started_total 1",
    "rime_jobs_completed_total{mode=\"automatic\"} 1",
    "rime_jobs_completed_total{mode=\"approval\"} 1",
    "rime_job_leases_expired_total 1",
    "rime_errors_total{type=\"push_delivery\"} 1",
  ] {
    assert!(
      output.lines().any(|actual| actual == line),
      "missing {line}"
    );
  }
}

#[test]
fn histogram_distinguishes_subsecond_samples() {
  let metrics = Metrics::default();
  let now = Instant::now();
  metrics.push_started([1; 32], now);
  metrics.job_claimed([1; 32], now + Duration::from_millis(50));
  metrics.push_started([2; 32], now);
  metrics.job_claimed([2; 32], now + Duration::from_millis(120));
  let output = metrics.render();
  for line in [
    "rime_job_push_to_claim_seconds_bucket{le=\"0.05\"} 1",
    "rime_job_push_to_claim_seconds_bucket{le=\"0.1\"} 1",
    "rime_job_push_to_claim_seconds_bucket{le=\"0.25\"} 2",
  ] {
    assert!(
      output.lines().any(|actual| actual == line),
      "missing {line}"
    );
  }
}
