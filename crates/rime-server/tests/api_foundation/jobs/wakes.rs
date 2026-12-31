use futures_util::{SinkExt as _, StreamExt as _};
use nostr::prelude::Event;
use rime_api::{B64, PushKeys, PushMessage, PutPushSubscription, WebPushSubscription};
use rime_server::ports::{PushOutcome, PushSender, PushTarget};
use serde_json::{Value, json};
use tokio::{
  net::TcpStream,
  sync::{mpsc, oneshot},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

use super::*;

type Sent = (Id, oneshot::Sender<PushOutcome>);

/// Hands every push to the test, which decides when the push service answers.
struct HeldPush(mpsc::UnboundedSender<Sent>);

impl PushSender for HeldPush {
  fn send(&self, _: PushTarget, message: PushMessage) -> oneshot::Receiver<PushOutcome> {
    let PushMessage::Job { job_id, .. } = message else {
      panic!("{message:?}")
    };
    let (send, receive) = oneshot::channel();
    self.0.send((job_id.to_bytes(), send)).unwrap();
    receive
  }
}

/// Lets the app ring, which is not connected. The relay goes by the time of the machine.
async fn ticket(f: &Fixture) -> String {
  let clock = &f.files.clock;
  let (still, now) = (clock.now(), Timestamp::now().as_secs());
  clock.set(now);
  let path = "/v1/connect-tickets";
  let reply: Value = ok(&signed_at(&f.app, &f.device, "POST", path, Vec::new(), now).await);
  clock.set(still);
  reply["ticket"].as_str().unwrap().to_owned()
}

struct Client {
  socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
  keys: Keys,
  signer: NostrPublicKey,
}

impl Client {
  async fn connect(f: &Fixture) -> Self {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = f.app.clone();
    tokio::spawn(async move {
      axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
      )
      .await
      .unwrap();
    });
    let ticket = ticket(f).await;
    let (socket, _) = connect_async(format!("ws://{address}/relay?t={ticket}"))
      .await
      .unwrap();
    let mut client = Self {
      socket,
      keys: f.client.clone(),
      signer: NostrPublicKey::from_slice(&f.signer()).unwrap(),
    };
    let filter = json!({"#p": [client.keys.public_key()]});
    client.send(&json!(["REQ", "answers", filter])).await;
    assert_eq!(client.next().await, json!(["EOSE", "answers"]));
    client
  }

  async fn send(&mut self, message: &Value) {
    self
      .socket
      .send(Message::text(message.to_string()))
      .await
      .unwrap();
  }

  async fn next(&mut self) -> Value {
    let message = self.socket.next().await.unwrap().unwrap();
    serde_json::from_str(&message.into_text().unwrap()).unwrap()
  }

  async fn request(&mut self, content: &str) {
    let event: Event = EventBuilder::new(Kind::NostrConnect, content)
      .tag(Tag::public_key(self.signer))
      .finalize(&self.keys)
      .unwrap();
    self.send(&json!(["EVENT", event])).await;
    assert_eq!(self.next().await, json!(["OK", event.id, true, ""]));
  }
}

async fn subscribe(f: &Fixture) {
  let body = serde_json::to_vec(&PutPushSubscription {
    subscription: WebPushSubscription {
      endpoint: "https://127.0.0.1:9/push".into(),
      keys: PushKeys {
        p256dh: B64::try_from(vapid()).unwrap(),
        auth: B64::try_from(URL_SAFE_NO_PAD.encode([9; 16])).unwrap(),
      },
    },
  })
  .unwrap();
  let reply = signed(&f.app, &f.device, "PUT", "/v1/devices/self/push", body).await;
  assert_eq!(reply.0, StatusCode::NO_CONTENT);
}

/// Fails if the work comes only after the clock ran again. The next tick is a second away.
async fn at_once<T>(what: &str, work: impl Future<Output = T>) -> T {
  tokio::time::timeout(Duration::from_millis(1), work)
    .await
    .unwrap_or_else(|_| panic!("{what} waited for the timer"))
}

/// Tokio's clock stands still here, so neither the one-second timer nor a limit of `at_once` can
/// fire, however slow the machine is.
#[tokio::test]
async fn stored_pushes_and_answers_leave_without_waiting_for_the_timer() {
  let mut f = shared_fixture(300).await;
  subscribe(&f).await;
  let (head, version) = membership_head(&f).await;

  // A paused clock jumps to the next timer when the runtime is idle, except while a blocking task runs.
  // Only a run that would otherwise hang reaches the 30 seconds.
  tokio::time::pause();
  let (finish, finished) = std::sync::mpsc::channel::<()>();
  let hold = tokio::task::spawn_blocking(move || finished.recv_timeout(Duration::from_secs(30)));

  let (sender, mut pushes) = mpsc::unbounded_channel();
  let (router, relays, service) = rime_server::nip46::start(
    f.store.clone(),
    f.files.clock.clone(),
    Arc::new(HeldPush(sender)),
    rime_server::relay::RelayConfig::default(),
    RELAY.into(),
  )
  .await
  .unwrap();
  f.app = use_shared_protocol(
    f.files
      .api(f.store.clone(), ORIGIN, Registration::Open)
      .with_job_relays(relays)
      .attach(router),
  );
  let mut client = Client::connect(&f).await;

  client.request("first").await;
  let (first, answer_first) = at_once("push", pushes.recv()).await.unwrap();

  // A request that arrives while a batch is out waits for that batch, and for nothing else.
  // It comes from another sender: the next one of the same sender waits until the first is answered.
  let own = std::mem::replace(&mut client.keys, Keys::generate());
  client.request("second").await;
  client.keys = own;
  let due = |limit| f.store.due_jobs(limit, f.files.clock.clone());
  while due(1).await.unwrap().is_empty() {}
  // Taking and sending a push needs only a few turns of the store's one writer. A second batch gets enough of them here.
  for _ in 0..10 {
    assert_eq!(due(1).await.unwrap().len(), 1);
  }
  assert!(pushes.try_recv().is_err(), "two batches at once");
  answer_first.send(PushOutcome::Accepted).unwrap();
  let (second, answer_second) = at_once("push stored during a batch", pushes.recv())
    .await
    .unwrap();
  assert_ne!(second, first);
  answer_second.send(PushOutcome::Accepted).unwrap();

  let claim = f.claim_http(first).await;
  ok::<JobStepReply>(&f.job_post(first, "steps", &bind(&claim, 1, 2)).await);
  register_authorization(&f, first, &claim, head, version, None).await;
  client.request("next").await;
  while due(2).await.unwrap().is_empty() {}
  for _ in 0..10 {
    assert_eq!(due(2).await.unwrap().len(), 1);
  }
  assert!(pushes.try_recv().is_err(), "two requests of one new sender");
  f.files.clock.set(NOW + 8);
  let done: JobCompleted = ok(&f.job_post(first, "complete", &f.completion(&claim)).await);
  let answer = at_once("answer", client.next()).await;
  assert_eq!(answer[2]["id"], json!(done.event_id));
  let (next, answer_next) = at_once("push after an answer", pushes.recv())
    .await
    .unwrap();
  assert!(next != first && next != second);
  answer_next.send(PushOutcome::Accepted).unwrap();

  // A device that gives up its job is woken again, once the 15 seconds between its pushes are over.
  let claim = f.claim_http(second).await;
  f.files.clock.set(NOW + 15);
  let release = JobRelease {
    lease: lease(&claim),
  };
  let released = f.job_post(second, "release", &release).await;
  assert_eq!(released.0, StatusCode::NO_CONTENT);
  let again = at_once("push after a release", pushes.recv()).await;
  assert_eq!(again.unwrap().0, second);

  finish.send(()).unwrap();
  hold.await.unwrap().unwrap();
  service.abort();
}
