use std::convert::Infallible;

use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use rime_api::{B64, PushKeys, PushMessage, PutPushSubscription, WebPushSubscription};
use rime_server::{
  observability::{Config, ErrorType, report},
  ports::{PushOutcome, PushSender as _, PushTarget},
  push::WebPush,
};
use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;

use super::*;

async fn mock_push(f: &Fixture) -> (WebPush, String, JoinHandle<()>) {
  let rcgen::CertifiedKey { cert, signing_key } =
    rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
  fs::write(f.files.push_ca(), cert.der()).unwrap();
  let tls = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
      vec![cert.der().clone()],
      PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
    )
    .unwrap();
  let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let endpoint = format!("https://{}/push", listener.local_addr().unwrap());
  let task = tokio::spawn(async move {
    let (socket, _) = listener.accept().await.unwrap();
    let socket = TlsAcceptor::from(Arc::new(tls))
      .accept(socket)
      .await
      .unwrap();
    http1::Builder::new()
      .keep_alive(false)
      .serve_connection(
        TokioIo::new(socket),
        service_fn(|request: Request<Incoming>| async {
          assert_eq!(request.method(), "POST");
          assert!(
            !request
              .into_body()
              .collect()
              .await
              .unwrap()
              .to_bytes()
              .is_empty()
          );
          let mut response = axum::response::Response::new(Body::empty());
          *response.status_mut() = StatusCode::CREATED;
          Ok::<_, Infallible>(response)
        }),
      )
      .await
      .unwrap();
  });
  let destinations = PushDestinations::default()
    .with_dev_loopback_ca(&f.files.push_ca())
    .unwrap();
  let sender = WebPush::new(
    f.store.clone(),
    f.files.clock.clone(),
    &f.files.vapid_key(),
    &vapid(),
    ORIGIN,
    ORIGIN,
    destinations,
  )
  .unwrap();
  (sender, endpoint, task)
}

async fn push_job(f: &Fixture, id: Id) {
  let (sender, endpoint, task) = mock_push(f).await;
  let body = serde_json::to_vec(&PutPushSubscription {
    subscription: WebPushSubscription {
      endpoint,
      keys: PushKeys {
        p256dh: B64::try_from(vapid()).unwrap(),
        auth: B64::try_from(URL_SAFE_NO_PAD.encode([9; 16])).unwrap(),
      },
    },
  })
  .unwrap();
  let registered = signed(&f.app, &f.device, "PUT", "/v1/devices/self/push", body).await;
  assert_eq!(registered.0, StatusCode::NO_CONTENT);
  let target = PushTarget::Device(Hex32::from_bytes(&f.device_id()));
  let message = PushMessage::Job {
    job_id: Hex32::from_bytes(&id),
    account_id: Hex32::from_bytes(&f.account),
    deadline: NOW + 120,
    lane: None,
  };
  assert_eq!(
    sender.send(target, message).await.unwrap(),
    PushOutcome::Accepted
  );
  tokio::time::timeout(Duration::from_secs(2), task)
    .await
    .unwrap()
    .unwrap();
}

async fn assert_job_samples(metrics_addr: SocketAddr) {
  let f = shared_fixture(300).await;
  let account = Hex32::from_bytes(&f.account);
  let version = sync::version(&f.files, &account, 2);
  let epoch = sync::marked_checkpoint(
    &f.device,
    &sync::genesis(&account, &f.device),
    version,
    &[f.device.public_key()],
    &[],
    &[],
  );
  let head = sync::stage_publish(&f.app, &f.device, &epoch, NOW).await;

  let automatic = f.enqueue("synthetic automatic job").await;
  push_job(&f, automatic).await;
  let claim = f.claim_http(automatic).await;
  ok::<JobStepReply>(&f.job_post(automatic, "steps", &bind(&claim, 1, 2)).await);
  ok::<JobStepReply>(
    &f.job_post(
      automatic,
      "steps",
      &authorize(&claim, head.clone(), version, None),
    )
    .await,
  );
  let _: JobCompleted = ok(
    &f.job_post(automatic, "complete", &f.completion(&claim))
      .await,
  );
  let pending = f.enqueue("synthetic approval job").await;
  let claim = f.claim_http(pending).await;
  ok::<JobStepReply>(&f.job_post(pending, "steps", &bind(&claim, 3, 4)).await);
  let (_, approval) = wait(&f, pending, &claim).await;
  f.files.clock.set(NOW + 3);
  let resumed: JobClaim = ok(&f.job_post(pending, "claim", &claim_for(&approval)).await);
  ok::<JobStepReply>(&f.job_post(pending, "steps", &bind(&resumed, 3, 4)).await);
  ok::<JobStepReply>(
    &f.job_post(pending, "steps", &authorize(&resumed, head, version, None))
      .await,
  );
  let _: JobCompleted = ok(
    &f.job_post(pending, "complete", &f.completion(&resumed))
      .await,
  );

  let abandoned = f.enqueue("synthetic expired lease").await;
  let claim = f.claim_http(abandoned).await;
  f.files.clock.set(claim.lease.expires_at);
  f.store.maintain_jobs(f.files.clock.clone()).await.unwrap();

  let removed = signed(&f.app, &f.device, "DELETE", "/v1/devices/self/push", vec![]).await;
  assert_eq!(removed.0, StatusCode::NO_CONTENT);
  publish_responses(&f).await;
  report(ErrorType::ApiInternal);
  report(ErrorType::ApiInternal);
  let scrape = tcp_request(
    metrics_addr,
    b"GET /metrics HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n",
  );
  for sample in [
    "rime_job_push_to_claim_seconds_count 1",
    "rime_job_claim_to_publish_seconds_count 1",
    "rime_job_push_to_publish_seconds_count 1",
    "rime_job_automatic_wait_seconds_count 1",
    "rime_job_approval_wait_seconds_count 1",
    "rime_job_approval_wait_seconds_sum 3",
    "rime_job_approval_waits_started_total 1",
    "rime_jobs_completed_total{mode=\"automatic\"} 1",
    "rime_jobs_completed_total{mode=\"approval\"} 1",
    "rime_job_leases_expired_total 1",
    "rime_errors_total{type=\"api_internal\"} 2",
  ] {
    assert!(
      scrape.lines().any(|line| line == sample),
      "missing metric {sample}"
    );
  }
}

async fn publish_responses(f: &Fixture) {
  let pending = || f.store.job_outbox(10, f.files.clock.clone());
  assert_eq!(pending().await.unwrap().len(), 2);
  let (_, _, service) = rime_server::nip46::start(
    f.store.clone(),
    f.files.clock.clone(),
    Arc::new(NoPush),
    rime_server::relay::RelayConfig::default(),
    RELAY.into(),
  )
  .await
  .unwrap();
  let published = tokio::time::timeout(Duration::from_secs(3), async {
    while !pending().await.unwrap().is_empty() {
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await;
  service.abort();
  published.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shared_job_lifecycle_updates_scraped_metrics() {
  // Isolate the process-wide subscriber and metrics from other fixtures.
  const CHILD: &str = "RIME_TEST_METRICS_CHILD";
  if std::env::var_os(CHILD).is_none() {
    let addr = TcpListener::bind("127.0.0.1:0")
      .unwrap()
      .local_addr()
      .unwrap();
    let module = module_path!().split_once("::").unwrap().1;
    let output = Command::new(std::env::current_exe().unwrap())
      .args([
        "--exact",
        &format!("{module}::shared_job_lifecycle_updates_scraped_metrics"),
        "--nocapture",
      ])
      .env_clear()
      .env(CHILD, "1")
      .env("RIME_METRICS", "1")
      .env("RIME_METRICS_ADDR", addr.to_string())
      .output()
      .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(
      String::from_utf8(output.stdout)
        .unwrap()
        .contains("1 passed")
    );
    return;
  }
  let metrics_addr = std::env::var("RIME_METRICS_ADDR").unwrap().parse().unwrap();
  let _telemetry = Config::from_env().unwrap().start().await.unwrap();
  assert_job_samples(metrics_addr).await;
}
