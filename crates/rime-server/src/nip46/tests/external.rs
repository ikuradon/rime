//! End-to-end external-first intake with the same Hub for both wire connections.

use std::future::Future;

use rime_api::LeaseRef;
use rime_core::{
  KIND_NIP46, OsRng, PairShare, UnsignedEvent,
  device::{Commitment, Wire as _, commit, sign_event},
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::server::TlsStream;

use crate::store::jobs::{ClaimPairs, Completion, JobAccess, JobSigningStart, SignPurpose};

use super::*;

const DEVICE: Id = [4; 32];

pub(crate) async fn exercise_external_first_completion(
  hub: Arc<dyn RelayHub>,
  inbox: Inbox,
  mut local: WebSocketStream<TcpStream>,
  external_url: &str,
  remote: JoinHandle<WebSocketStream<TlsStream<TcpStream>>>,
) {
  let files = Files::new();
  let store = files.store();
  let now = SystemClock.now();
  let clock = Arc::new(TestClock(AtomicU64::new(now)));
  let (user, signer) = store.seed_job_dkg(ACCOUNT, DEVICE, now).await.unwrap();
  let signer_key = PublicKey::from_slice(&signer.public_key().to_bytes()).unwrap();
  let client = Keys::generate();
  let service = Arc::new(
    Service::new(
      store.clone(),
      clock.clone(),
      hub.clone(),
      Arc::new(Push::default()),
      BUILT_IN.into(),
    )
    .await
    .unwrap(),
  );
  let (_, ready) = hub.watch(Watch {
    signer_key,
    external_relays: vec![external_url.to_owned()],
    since: now,
  });
  let mut remote = deadline(remote).await.unwrap();
  let subscription = receive(&mut remote).await;
  assert_eq!(subscription[0], "REQ");
  send(&mut remote, json!(["EOSE", subscription[1]])).await;
  assert!(
    deadline(ready)
      .await
      .unwrap()
      .iter()
      .all(|outcome| outcome.ready)
  );
  let consumer = tokio::spawn({
    let service = service.clone();
    async move { service.intake(inbox).await }
  });
  send(
    &mut local,
    json!(["REQ", "response", {"#p": [client.public_key()]}]),
  )
  .await;
  assert_eq!(receive(&mut local).await, json!(["EOSE", "response"]));
  let request = event(&client, signer_key, now, "external-first request");
  send(&mut remote, json!(["EVENT", subscription[1], request])).await;
  let job = deadline(async {
    loop {
      if let Some(job) = store.due_jobs(1, clock.clone()).await.unwrap().first() {
        break job.id;
      }
      time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await;
  send(&mut local, json!(["EVENT", request])).await;
  assert_eq!(
    receive(&mut local).await,
    json!([
      "OK",
      request.id,
      true,
      "duplicate: signer request already accepted"
    ])
  );

  let response = complete(
    &service,
    job,
    &user,
    &signer,
    client.public_key(),
    external_url,
  )
  .await;
  tokio::join!(service.publish_once(), async {
    let built_in = receive(&mut local).await;
    assert_eq!(built_in[0], "EVENT");
    assert_eq!(built_in[1], "response");
    assert_eq!(built_in[2]["id"], response.to_hex());
    let external = receive(&mut remote).await;
    assert_eq!(external, json!(["EVENT", built_in[2]]));
    send(&mut remote, json!(["OK", response, true, ""])).await;
  },);
  assert_eq!(files.jobs(), 1);
  assert_eq!(store.job_outbox(10, clock).await.unwrap(), []);
  consumer.abort();
}

async fn complete(
  service: &Service,
  job: Id,
  user: &PairShare,
  signer: &PairShare,
  client: PublicKey,
  external_url: &str,
) -> EventId {
  let store = &service.store;
  let clock = &service.clock;
  let claim = store
    .claim_job(
      job,
      ACCOUNT,
      DEVICE,
      ClaimPairs {
        signer: signer.pair_id().to_bytes(),
        user: Some(user.pair_id().to_bytes()),
        seconds: 30,
      },
      clock.clone(),
    )
    .await
    .unwrap();
  assert_eq!(claim.request.unwrap().relays, [external_url]);
  let access = JobAccess {
    job,
    account: ACCOUNT,
    device: DEVICE,
    lease: LeaseRef {
      lease_id: claim.lease.lease_id,
      fence: claim.lease.fence,
    },
  };
  let offer = store
    .offer_job_nonce(access.clone(), SignPurpose::Response, clock.clone())
    .await
    .unwrap();
  let event = UnsignedEvent {
    pubkey: signer.public_key(),
    created_at: clock.now(),
    kind: KIND_NIP46,
    tags: vec![vec!["p".into(), client.to_hex()]],
    content: "response after external-first intake".into(),
  };
  let body_hash = [2; 32];
  let signing = store
    .start_response_signature(
      access.clone(),
      event.clone(),
      body_hash,
      None,
      clock.clone(),
    )
    .await
    .unwrap();
  let JobSigningStart::Ready(round) = signing else {
    panic!("expected a fresh signing round")
  };
  let (nonce, commitment) = commit(signer, &mut OsRng);
  let server_commitment = Commitment::from_bytes(&offer.commitment).unwrap();
  let share = sign_event(signer, nonce, &event, &commitment, &server_commitment).unwrap();
  let (ticket, response) = round.sign_response(&event, &commitment, &share).unwrap();
  let completed = store
    .finish_job(
      access,
      ticket,
      Completion {
        body_hash,
        event: serde_json::from_str(&response.to_json()).unwrap(),
        relays: Vec::new(),
        session: None,
      },
      clock.clone(),
    )
    .await
    .unwrap();
  let outbox = store.job_outbox(10, clock.clone()).await.unwrap();
  assert_eq!(outbox.len(), 2);
  assert!(
    outbox
      .iter()
      .any(|entry| entry.built_in && entry.relay == BUILT_IN)
  );
  assert!(
    outbox
      .iter()
      .any(|entry| !entry.built_in && entry.relay == external_url)
  );
  assert!(
    outbox
      .iter()
      .all(|entry| entry.event.id == completed.event_id)
  );
  EventId::from_slice(&completed.event_id.to_bytes()).unwrap()
}

async fn deadline<T>(future: impl Future<Output = T>) -> T {
  time::timeout(Duration::from_secs(5), future).await.unwrap()
}

async fn send(socket: &mut WebSocketStream<impl AsyncRead + AsyncWrite + Unpin>, value: Value) {
  deadline(socket.send(Message::text(value.to_string())))
    .await
    .unwrap();
}

async fn receive(socket: &mut WebSocketStream<impl AsyncRead + AsyncWrite + Unpin>) -> Value {
  let message = deadline(socket.next()).await.unwrap().unwrap();
  serde_json::from_str(&message.into_text().unwrap()).unwrap()
}
