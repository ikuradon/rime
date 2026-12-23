use rime_api::{
  Hex, PushProbeReservation, PushProbeStatus, PutPushProbe, Registration, auth::RequestToSign,
};
use rime_core::{OsRng, device::DeviceKey};
use tower::ServiceExt as _;

use super::*;

const ORIGIN: &str = "https://rime.example";
const PATH: &str = "/v1/devices/self/push/probe";

fn api(files: &Files, store: &Store, clock: &Arc<MockClock>, enabled: bool) -> axum::Router {
  crate::api::Api::new(
    store.clone(),
    clock.clone(),
    ORIGIN.into(),
    Registration::Open,
    files.public.clone(),
    "wss://rime.example/relay".into(),
  )
  .unwrap()
  .with_notification_probe(enabled)
  .attach(crate::router())
}

async fn request(
  app: &axum::Router,
  key: Option<&DeviceKey>,
  method: &str,
  body: &[u8],
  now: u64,
) -> Response<Body> {
  let mut request = Request::builder().method(method).uri(PATH);
  if let Some(key) = key {
    let auth = key
      .sign_request(
        &RequestToSign {
          origin: ORIGIN,
          method,
          target: PATH,
          body,
          ts: now,
          key: &Hex32::from_bytes(&key.public_key().to_bytes()),
          nonce: &Hex::<16>::from_bytes(&random().unwrap()),
        },
        &mut OsRng,
      )
      .unwrap();
    request = request.header(header::AUTHORIZATION, auth.to_header());
  }
  app
    .clone()
    .oneshot(request.body(Body::from(body.to_vec())).unwrap())
    .await
    .unwrap()
}

async fn json<T: serde::de::DeserializeOwned>(response: Response<Body>) -> T {
  assert_eq!(response.status(), StatusCode::OK);
  let bytes = response.into_body().collect().await.unwrap().to_bytes();
  serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn a_revoked_device_cannot_schedule_a_probe() {
  let files = Files::new();
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  let revoked = DeviceKey::generate(&mut OsRng);
  let device = revoked.public_key().to_bytes();
  files.seed_devices(&[FIRST, device]);
  store
    .enroll(FIRST, EnrollmentRoute::Revoke(device), clock.clone())
    .await
    .unwrap();
  let enabled = api(&files, &store, &clock, true);
  let schedule = br#"{"delay_minutes":0,"variant":"v0"}"#;
  assert_eq!(
    request(&enabled, Some(&revoked), "PUT", schedule, NOW)
      .await
      .status(),
    StatusCode::FORBIDDEN
  );
  assert_eq!(files.count("push_probes"), 0);
}

#[tokio::test]
async fn route_is_opt_in_and_accepts_one_pending_reservation_per_own_device() {
  let files = Files::new();
  let mock = MockPush::start(&files).await;
  let store = files.store();
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  let first = DeviceKey::generate(&mut OsRng);
  let second = DeviceKey::generate(&mut OsRng);
  let first_id = first.public_key().to_bytes();
  let second_id = second.public_key().to_bytes();
  files.seed_devices(&[first_id, second_id]);
  let disabled = api(&files, &store, &clock, false);
  for method in ["GET", "PUT", "DELETE"] {
    assert_eq!(
      request(&disabled, None, method, b"", NOW).await.status(),
      StatusCode::NOT_FOUND
    );
  }
  let enabled = api(&files, &store, &clock, true);
  let schedule = br#"{"delay_minutes":5,"variant":"v0"}"#;
  assert_eq!(
    request(&enabled, None, "PUT", schedule, NOW).await.status(),
    StatusCode::UNAUTHORIZED
  );
  assert_eq!(
    request(&enabled, Some(&first), "PUT", schedule, NOW)
      .await
      .status(),
    StatusCode::CONFLICT
  );
  put(&store, &clock, first_id, mock.subscription("/first")).await;
  put(&store, &clock, second_id, mock.subscription("/second")).await;
  for invalid in [
    br#"{"delay_minutes":16,"variant":"v0"}"#.as_slice(),
    br#"{"delay_minutes":2,"variant":"v0"}"#,
    br#"{"delay_minutes":0,"variant":"v9"}"#,
    br#"{"delay_minutes":0,"variant":"v5_2"}"#,
    br#"{"delay_minutes":0,"variant":"v0","device_key":"other"}"#,
  ] {
    assert_eq!(
      request(&enabled, Some(&first), "PUT", invalid, NOW)
        .await
        .status(),
      StatusCode::BAD_REQUEST
    );
  }
  let original: PushProbeReservation =
    json(request(&enabled, Some(&first), "PUT", schedule, NOW).await).await;
  assert_eq!(original.send_at, NOW + 300);
  let empty: PushProbeStatus = json(request(&enabled, Some(&second), "GET", b"", NOW).await).await;
  assert_eq!(empty.reservation, None);
  let replaced: PushProbeReservation = json(
    request(
      &enabled,
      Some(&first),
      "PUT",
      br#"{"delay_minutes":15,"variant":"v5_5"}"#,
      NOW,
    )
    .await,
  )
  .await;
  assert_eq!(
    (replaced.reserved_at, replaced.send_at, replaced.expires_at),
    (NOW, NOW + 900, NOW + 1200)
  );
  assert_ne!(original.reservation_id, replaced.reservation_id);
  let _: PushProbeReservation =
    json(request(&enabled, Some(&second), "PUT", schedule, NOW).await).await;
  assert_eq!(files.count("push_probes"), 2);
  assert_eq!(files.count("push_deliveries"), 2);
  let status: PushProbeStatus = json(request(&enabled, Some(&first), "GET", b"", NOW).await).await;
  assert_eq!(status.reservation, Some(replaced));
  assert_eq!(
    request(&enabled, Some(&first), "DELETE", b"", NOW)
      .await
      .status(),
    StatusCode::NO_CONTENT
  );
  assert_eq!(files.count("push_probes"), 1);
  assert_eq!(files.count("push_deliveries"), 1);
  let status: PushProbeStatus = json(request(&enabled, Some(&first), "GET", b"", NOW).await).await;
  assert_eq!(status.reservation, None);
}

#[tokio::test]
async fn probe_survives_restart_and_posts_only_the_selected_wire_shape() {
  for variant in [PushProbeVariant::V0, PushProbeVariant::V7] {
    let files = Files::new();
    let mut mock = MockPush::start(&files).await;
    let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
    let store = files.store();
    files.seed_devices(&[FIRST, SECOND]);
    put(&store, &clock, FIRST, mock.subscription("/first")).await;
    put(&store, &clock, SECOND, mock.subscription("/second")).await;
    let reservation = store
      .run(move |db| {
        db.schedule_push_probe(
          FIRST,
          PutPushProbe {
            delay_minutes: 1,
            variant,
          },
          NOW,
        )
      })
      .await
      .unwrap();
    drop(store);
    let store = files.store();
    let sender = files.sender(&store, clock.clone());
    sender.drain_once(true).await.unwrap();
    assert!(mock.requests.try_recv().is_err());
    clock.0.store(NOW + 60, Ordering::Relaxed);
    sender.drain_once(false).await.unwrap();
    assert!(mock.requests.try_recv().is_err());
    let delivery = tokio::spawn(async move { sender.drain_once(true).await.unwrap() });
    let (request, reply) = mock.next().await;
    assert_eq!(request.uri(), "/first");
    let id = &reservation.reservation_id;
    let payload: serde_json::Value =
      serde_json::from_slice(&decrypt_payload(request.body())).unwrap();
    let expected = if variant == PushProbeVariant::V0 {
      serde_json::json!({ "type": "notification_probe", "variant": "v0", "reservation_id": id })
    } else {
      serde_json::json!({
        "web_push": 8030,
        "notification": {
          "title": format!("Rime 試験通知 / v7 / {id}"),
          "navigate": format!("https://app.rime.example/diagnostics?tap=1&variant=v7&probe={id}"),
          "mutable": true,
        },
        "mutable": true,
      })
    };
    assert_eq!(payload, expected);
    reply.send(StatusCode::CREATED).unwrap();
    delivery.await.unwrap();
    assert_eq!(files.count("push_probes"), 0);
    assert_eq!(files.count("push_deliveries"), 0);
    assert!(mock.requests.try_recv().is_err());
  }
}

#[tokio::test]
async fn replacing_a_dequeued_probe_during_tls_prevents_its_post() {
  let files = Files::new();
  let (mut mock, connected, resume) = MockPush::start_paused(&files).await;
  let clock = Arc::new(MockClock(AtomicU64::new(NOW)));
  let store = files.store();
  files.seed_devices(&[FIRST]);
  put(&store, &clock, FIRST, mock.subscription("/first")).await;
  let schedule = |delay_minutes| {
    store.run(move |db| {
      db.schedule_push_probe(
        FIRST,
        PutPushProbe {
          delay_minutes,
          variant: PushProbeVariant::V0,
        },
        NOW,
      )
    })
  };
  schedule(0).await.unwrap();
  let sender = files.sender(&store, clock.clone());
  let delivery = tokio::spawn(async move { sender.drain_once(true).await.unwrap() });
  tokio::time::timeout(Duration::from_secs(5), connected)
    .await
    .unwrap()
    .unwrap();
  let new = schedule(1).await.unwrap();
  resume.send(()).unwrap();
  delivery.await.unwrap();
  assert!(mock.requests.try_recv().is_err());
  assert_eq!(files.count("push_probes"), 1);
  assert_eq!(files.count("push_deliveries"), 1);
  clock.0.store(new.expires_at, Ordering::Relaxed);
  files.sender(&store, clock).drain_once(true).await.unwrap();
  assert!(mock.requests.try_recv().is_err());
  assert_eq!(files.count("push_probes"), 0);
  assert_eq!(files.count("push_deliveries"), 0);
}
