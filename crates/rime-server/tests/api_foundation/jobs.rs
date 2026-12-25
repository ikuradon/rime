use nostr::prelude::{
  EventBuilder, FinalizeEvent as _, Keys, Kind, PublicKey as NostrPublicKey, Tag, Timestamp,
};
use rime_api::{
  ClientState, JobOutcomeState, JobStep, JobStepReply, LeaseRef, Nip46Request, NostrEvent,
  SessionBegin, SessionEnd, SessionUpdate,
};
use rime_core::{
  KIND_NIP46, UnsignedEvent,
  device::{Commitment, commit, sign_event},
  server::ConsumedSignNonce,
};
use rime_server::store::{
  Id,
  jobs::{
    ClaimPairs, ClaimedJob, Completion, IncomingJob, JobAccess, JobError, JobSignTarget,
    JobSigningStart, NonceOffer, OutboundJobInput, SignIntent, SignPurpose, SigningStart,
    SigningTicket,
  },
};

use super::*;

#[path = "jobs/http.rs"]
mod http;
#[path = "jobs/sessions.rs"]
mod sessions;

const BODY: Id = [17; 32];
const RELAY_TWO: &str = "wss://two.example";

struct Fixture {
  files: Files,
  app: Router,
  store: Store,
  device: DeviceKey,
  account: Id,
  a: DeviceDkg,
  b: DeviceDkg,
  client: Keys,
}

impl Fixture {
  async fn new() -> Self {
    let files = Files::new();
    let store = files.store();
    let app = files.app(store.clone(), ORIGIN, Registration::Open);
    Self::with_app(files, app, store).await
  }

  async fn with_service() -> (Self, tokio::task::JoinHandle<()>) {
    let files = Files::new();
    let store = files.store();
    let (router, relays, task) = rime_server::nip46::start(
      store.clone(),
      files.clock.clone(),
      Arc::new(NoPush),
      rime_server::relay::RelayConfig::default(),
      RELAY.into(),
    )
    .await
    .unwrap();
    let app = files
      .api(store.clone(), ORIGIN, Registration::Open)
      .with_job_relays(relays)
      .attach(router);
    (Self::with_app(files, app, store).await, task)
  }

  async fn with_app(files: Files, app: Router, store: Store) -> Self {
    let device = DeviceKey::generate(&mut OsRng);
    let account = create(&app, &device).await.to_bytes();
    let (a_ticket, a) = dkg(&app, &device, KeyPurpose::User).await;
    let (b_ticket, b) = dkg(&app, &device, KeyPurpose::Signer).await;
    activate(&app, &device, &a_ticket, &a).await;
    activate(&app, &device, &b_ticket, &b).await;
    Self {
      files,
      app,
      store,
      device,
      account,
      a,
      b,
      client: Keys::generate(),
    }
  }

  async fn second_device(&self) -> (DeviceKey, DeviceDkg, DeviceDkg) {
    let second = DeviceKey::generate(&mut OsRng);
    let add_a = reshare(
      start(
        &self.app,
        &self.device,
        reshare_spec(&second, &self.a, KeyPurpose::User, &known(&self.a)),
      )
      .await,
      &self.device,
      &second,
      &self.a,
    );
    let add_b = reshare(
      start(
        &self.app,
        &self.device,
        reshare_spec(&second, &self.b, KeyPurpose::Signer, &known(&self.b)),
      )
      .await,
      &self.device,
      &second,
      &self.b,
    );
    let a = contribute(&self.app, &self.device, &second, &add_a).await;
    let b = contribute(&self.app, &self.device, &second, &add_b).await;
    activate(&self.app, &second, &add_a.ticket, &a).await;
    activate(&self.app, &second, &add_b.ticket, &b).await;
    (second, a, b)
  }

  fn device_id(&self) -> Id {
    key_id(&self.device).to_bytes()
  }

  fn signer(&self) -> Id {
    self.b.share.public_key().to_bytes()
  }

  fn client_id(&self) -> Id {
    self.client.public_key().to_bytes()
  }

  fn pairs(&self) -> ClaimPairs {
    ClaimPairs {
      signer: self.b.share.pair_id().to_bytes(),
      user: Some(self.a.share.pair_id().to_bytes()),
      seconds: 30,
    }
  }

  fn incoming(&self, content: &str) -> IncomingJob {
    let now = self.files.clock.now();
    incoming_job(
      self.account,
      self.signer(),
      &self.client,
      content,
      now,
      now + 120,
    )
  }

  async fn enqueue(&self, content: &str) -> Id {
    self
      .store
      .enqueue_job(self.incoming(content), self.files.clock.clone())
      .await
      .unwrap()
  }

  async fn claim(&self, id: Id) -> ClaimedJob {
    self
      .store
      .claim_job(
        id,
        self.account,
        self.device_id(),
        self.pairs(),
        self.files.clock.clone(),
      )
      .await
      .unwrap()
  }

  fn access(&self, claim: &ClaimedJob) -> JobAccess {
    JobAccess {
      job: claim.id,
      account: self.account,
      device: self.device_id(),
      lease: LeaseRef {
        lease_id: claim.lease.lease_id.clone(),
        fence: claim.lease.fence,
      },
    }
  }

  async fn offer(&self, access: &JobAccess, purpose: SignPurpose) -> NonceOffer {
    offer_nonce(&self.store, access, purpose, self.files.clock.clone()).await
  }

  async fn take(
    &self,
    access: &JobAccess,
    intent: SignIntent,
  ) -> (SigningTicket, Box<ConsumedSignNonce>) {
    match self
      .store
      .begin_job_signature(access.clone(), intent, self.files.clock.clone())
      .await
      .unwrap()
    {
      SigningStart::Ready(ticket, nonce) => (ticket, nonce),
      other => panic!("expected T1 to succeed, got {other:?}"),
    }
  }

  async fn round(
    &self,
    access: &JobAccess,
    target: JobSignTarget,
  ) -> Box<rime_server::store::jobs::SigningRound> {
    match self
      .store
      .start_job_signature(access.clone(), target, BODY, self.files.clock.clone())
      .await
      .unwrap()
    {
      JobSigningStart::Ready(round) => round,
      other => panic!("expected T1 to succeed, got {other:?}"),
    }
  }

  async fn response(
    &self,
    access: &JobAccess,
    content: &str,
    session: Option<SessionUpdate>,
  ) -> (SigningTicket, Completion) {
    let event = UnsignedEvent {
      pubkey: self.b.share.public_key(),
      created_at: NOW,
      kind: KIND_NIP46,
      tags: vec![vec!["p".into(), self.client.public_key().to_hex()]],
      content: content.into(),
    };
    let offer = self.offer(access, SignPurpose::Response).await;
    let round = self
      .round(access, JobSignTarget::Response(event.clone()))
      .await;
    let (device_nonce, device_commitment) = commit(&self.b.share, &mut OsRng);
    let server_commitment = Commitment::from_bytes(&offer.commitment).unwrap();
    let device_sig = sign_event(
      &self.b.share,
      device_nonce,
      &event,
      &device_commitment,
      &server_commitment,
    )
    .unwrap();
    let (ticket, signed_event) = round
      .sign_response(&event, &device_commitment, &device_sig)
      .unwrap();
    let event: NostrEvent = serde_json::from_str(&signed_event.to_json()).unwrap();
    (
      ticket,
      Completion {
        body_hash: BODY,
        event,
        relays: vec![RELAY_TWO.into(), RELAY.into()],
        session,
      },
    )
  }

  fn main(&self) -> Connection {
    Connection::open(self.files.data().join("main.db")).unwrap()
  }

  fn local(&self) -> Connection {
    Connection::open(self.files.data().join("local.db")).unwrap()
  }
}

struct NoPush;

impl rime_server::ports::PushSender for NoPush {
  fn send(
    &self,
    _: rime_server::ports::PushTarget,
    _: rime_api::PushMessage,
  ) -> tokio::sync::oneshot::Receiver<rime_server::ports::PushOutcome> {
    panic!("a job without a push subscription was sent to Web Push")
  }
}

pub(super) fn incoming_job(
  account: Id,
  signer: Id,
  client: &Keys,
  content: &str,
  now: u64,
  deadline: u64,
) -> IncomingJob {
  let signer = NostrPublicKey::from_slice(&signer).unwrap();
  let event = EventBuilder::new(Kind::NostrConnect, content)
    .tag(Tag::public_key(signer))
    .custom_created_at(Timestamp::from_secs(now))
    .finalize(client)
    .unwrap();
  IncomingJob {
    account,
    request: Nip46Request {
      event: serde_json::from_value(serde_json::to_value(event).unwrap()).unwrap(),
      relays: vec![RELAY.into()],
    },
    deadline,
    next_push_at: now,
  }
}

async fn offer_nonce(
  store: &Store,
  access: &JobAccess,
  purpose: SignPurpose,
  clock: Arc<TestClock>,
) -> NonceOffer {
  store
    .offer_job_nonce(access.clone(), purpose, clock)
    .await
    .unwrap()
}

pub(super) struct LeaseProbe {
  pub(super) access: JobAccess,
  nonce_id: Id,
}

impl LeaseProbe {
  pub(super) fn response_intent(&self) -> SignIntent {
    SignIntent {
      purpose: SignPurpose::Response,
      round: self.nonce_id,
      event: BODY,
      body_hash: BODY,
    }
  }

  pub(super) async fn start(
    files: &Files,
    store: &Store,
    app: &Router,
    device: &DeviceKey,
    inbound: bool,
  ) -> Self {
    let clock = files.clock.clone();
    let now = clock.now();
    let roster: DeviceList = ok(&signed_at(app, device, "GET", DEVICES, vec![], now).await);
    let account = roster.account_id.to_bytes();
    let key = key_id(device);
    let member = roster
      .devices
      .iter()
      .find(|member| member.device_key == key)
      .unwrap();
    let pair = |purpose| {
      member
        .pairs
        .iter()
        .find(|pair| pair.purpose == purpose && pair.state == PairState::Active)
        .unwrap()
        .pair_id
        .to_bytes()
    };
    let signer = roster.signer_key.to_bytes();
    let client = Keys::generate();
    // Keep the lease live past a kit's or transfer's 72-hour deadline so
    // these tests exercise revocation before the job could expire on its own.
    let seconds = 96 * 3600;
    let deadline = now + seconds;
    let id = if inbound {
      store
        .enqueue_job(
          incoming_job(account, signer, &client, "revocation probe", now, deadline),
          clock.clone(),
        )
        .await
        .unwrap()
    } else {
      store
        .reserve_outbound_job(
          OutboundJobInput {
            account,
            device: key.to_bytes(),
            op_id: random(),
            body_hash: BODY,
            signer,
            client: client.public_key().to_bytes(),
            deadline,
          },
          clock.clone(),
        )
        .await
        .unwrap()
    };
    let pairs = ClaimPairs {
      signer: pair(KeyPurpose::Signer),
      user: inbound.then(|| pair(KeyPurpose::User)),
      seconds,
    };
    let claim = store
      .claim_job(id, account, key.to_bytes(), pairs, clock.clone())
      .await
      .unwrap();
    let access = JobAccess {
      job: id,
      account,
      device: key.to_bytes(),
      lease: LeaseRef {
        lease_id: claim.lease.lease_id,
        fence: claim.lease.fence,
      },
    };
    let offer = offer_nonce(store, &access, SignPurpose::Response, clock).await;
    Self {
      access,
      nonce_id: offer.nonce_id,
    }
  }

  pub(super) fn assert_requeued(&self, files: &Files, at: u64) {
    let main = sql(files);
    let (state, due, lease): (String, u64, Option<Id>) = main
      .query_row(
        "SELECT state, next_push_at, lease_id FROM jobs WHERE id = ?1",
        [self.access.job],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
      )
      .unwrap();
    assert_eq!((state.as_str(), due, lease), ("queued", at, None));
    for (connection, table) in [
      (&main, "nonce_refs"),
      (
        &Connection::open(files.data().join("local.db")).unwrap(),
        "secret_nonces",
      ),
    ] {
      let column = if table == "nonce_refs" {
        "nonce_id"
      } else {
        "id"
      };
      let count: u64 = connection
        .query_row(
          &format!("SELECT count(*) FROM {table} WHERE {column} = ?1"),
          [self.nonce_id],
          |row| row.get(0),
        )
        .unwrap();
      assert_eq!(count, 0, "{table}");
    }
  }
}

fn intent(purpose: SignPurpose, offer: &NonceOffer, event: Id) -> SignIntent {
  SignIntent {
    purpose,
    round: offer.nonce_id,
    event,
    body_hash: BODY,
  }
}

#[tokio::test]
async fn claim_retry_fence_deadline_and_nonce_cleanup() {
  let f = Fixture::new().await;
  let id = f.enqueue("claim").await;
  let clock = f.files.clock.clone();
  let due = f.store.due_jobs(20, clock.clone()).await.unwrap();
  assert_eq!(due[0].id, id);
  let first = f.claim(id).await;
  let access = f.access(&first);
  let offer = f.offer(&access, SignPurpose::Response).await;
  assert_eq!(f.claim(id).await, first);
  assert_eq!(f.offer(&access, SignPurpose::Response).await, offer);
  assert!(
    !f.store
      .reschedule_job(due[0], Some(NOW + 15), clock.clone())
      .await
      .unwrap()
  );
  clock.set(first.lease.expires_at);
  let next = f.claim(id).await;
  assert_eq!(next.lease.fence, first.lease.fence + 1);
  assert_ne!(next.lease.lease_id, first.lease.lease_id);
  assert!(matches!(
    f.store.renew_job(access, 30, clock.clone()).await,
    Err(JobError::LeaseLost)
  ));
  let rows: u64 = f
    .local()
    .query_row(
      "SELECT count(*) FROM secret_nonces WHERE id = ?1",
      [offer.nonce_id],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(rows, 0);
  clock.set(NOW + 120);
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  assert_eq!(
    f.store
      .job_outcome(id, f.account, f.device_id(), clock.clone())
      .await
      .unwrap()
      .state,
    JobOutcomeState::Closed
  );
  assert!(matches!(
    f.store
      .claim_job(id, f.account, f.device_id(), f.pairs(), clock)
      .await,
    Err(JobError::Closed)
  ));
}

#[tokio::test]
async fn fixed_user_signature_and_audited_ecdh_survive_a_new_lease() {
  let f = Fixture::new().await;
  let id = f.enqueue("progress").await;
  let clock = f.files.clock.clone();
  let first = f.claim(id).await;
  let access = f.access(&first);
  let offer = f.offer(&access, SignPurpose::User).await;
  let event = UnsignedEvent {
    pubkey: f.a.share.public_key(),
    created_at: NOW,
    kind: 1,
    tags: vec![],
    content: "note".into(),
  };
  let intent = intent(SignPurpose::User, &offer, event.id());
  let round = f.round(&access, JobSignTarget::User(event.id())).await;
  let (dev_nonce, dev_commitment) = commit(&f.a.share, &mut OsRng);
  let server_commitment = Commitment::from_bytes(&offer.commitment).unwrap();
  let a_dev = sign_event(
    &f.a.share,
    dev_nonce,
    &event,
    &dev_commitment,
    &server_commitment,
  )
  .unwrap();
  let verified = round.sign_user(&dev_commitment, &a_dev).unwrap();
  let signature = f
    .store
    .finish_user_signature(verified, clock.clone())
    .await
    .unwrap();
  assert!(
    matches!(f.store.begin_job_signature(access.clone(), intent, clock.clone()).await.unwrap(), SigningStart::Signed(s) if s == signature)
  );

  let peer = f.client_id();
  let step = |lease, peer| JobStep::EcdhPartial {
    lease,
    peer: Hex32::from_bytes(&peer),
  };
  let _: JobStepReply = ok(
    &f.job_post(id, "steps", &step(access.lease.clone(), peer))
      .await,
  );
  f.store.release_job(access, clock.clone()).await.unwrap();
  let second = f.claim(id).await;
  assert_eq!(second.progress.user_signature, Some(signature));
  assert_eq!(second.progress.ecdh_peer, Some(Hex32::from_bytes(&peer)));
  let access = f.access(&second);
  failure(
    &f.job_post(id, "steps", &step(access.lease.clone(), [9; 32]))
      .await,
    StatusCode::CONFLICT,
    ErrorCode::Conflict,
  );
  let _: JobStepReply = ok(&f.job_post(id, "steps", &step(access.lease, peer)).await);
  let count: u64 = f.main().query_row(
    "SELECT count(*) FROM job_ecdh_uses WHERE account_id = ?1 AND job_id = ?2 AND pair_id = ?3 AND peer = ?4",
    rusqlite::params![f.account, id, f.pairs().user.unwrap(), peer], |r| r.get(0)).unwrap();
  assert_eq!(count, 2);
}

#[tokio::test]
async fn completion_replay_outbox_ack_and_48_hour_response_retention() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let id = f.enqueue("connect").await;
  let access = f.access(&f.claim(id).await);
  let session = SessionUpdate {
    relays: Some(vec![RELAY_TWO.into()]),
    begin: Some(SessionBegin {
      client_generation: 0,
    }),
    end: None,
  };
  let (ticket, completion) = f.response(&access, "connected", Some(session)).await;
  let event = completion.event.clone();
  let event_id = event.id.to_bytes();
  let result = f
    .store
    .finish_job(access.clone(), ticket, completion, clock.clone())
    .await
    .unwrap();
  assert_eq!(result.event_id, event.id);
  let (session, relays) = f
    .store
    .job_client_session(f.account, f.signer(), f.client_id(), clock.clone())
    .await
    .unwrap()
    .unwrap();
  assert_eq!((session.state, session.generation), (ClientState::Known, 1));
  assert_eq!(relays.unwrap(), vec![RELAY_TWO]);
  let outbox = f.store.job_outbox(10, clock.clone()).await.unwrap();
  assert_eq!(outbox.len(), 2);
  let other = f.enqueue("republish").await;
  let other_access = f.access(&f.claim(other).await);
  assert_eq!(
    f.store
      .republish_job(other_access, BODY, event_id, vec![], clock.clone())
      .await
      .unwrap(),
    result
  );
  for entry in outbox {
    assert_eq!(entry.event, event);
    assert!(
      !f.store
        .ack_job_delivery(entry, clock.clone())
        .await
        .unwrap()
    );
  }
  for entry in f.store.job_outbox(10, clock.clone()).await.unwrap() {
    assert!(
      f.store
        .ack_job_delivery(entry, clock.clone())
        .await
        .unwrap()
    );
  }
  assert_eq!(f.store.job_outbox(10, clock.clone()).await.unwrap(), []);
  clock.set(NOW + 48 * 3600 - 1);
  assert_eq!(
    f.store
      .replayed_job_completion(access.clone(), BODY, clock.clone())
      .await
      .unwrap(),
    Some(result)
  );
  assert!(matches!(
    f.store
      .replayed_job_completion(access, [44; 32], clock.clone())
      .await,
    Err(JobError::Closed)
  ));
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  assert_eq!(
    f.store
      .job_response(f.account, event_id, clock.clone())
      .await
      .unwrap(),
    Some(event)
  );
  clock.set(NOW + 48 * 3600);
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  assert_eq!(
    f.store
      .job_response(f.account, event_id, clock)
      .await
      .unwrap(),
    None
  );
}

#[tokio::test]
async fn stale_connect_generation_rolls_back_completion_and_reply() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let connect = f.enqueue("waiting connect").await;
  let connect_access = f.access(&f.claim(connect).await);
  let block_access = f.access(&f.claim(f.enqueue("block").await).await);
  let end = SessionUpdate {
    relays: None,
    begin: None,
    end: Some(SessionEnd::Block),
  };
  let (ticket, completion) = f.response(&block_access, "blocked", Some(end)).await;
  f.store
    .finish_job(block_access, ticket, completion, clock.clone())
    .await
    .unwrap();
  let begin = SessionUpdate {
    relays: None,
    begin: Some(SessionBegin {
      client_generation: 0,
    }),
    end: None,
  };
  let (ticket, completion) = f.response(&connect_access, "connected", Some(begin)).await;
  let reply_id = completion.event.id.to_bytes();
  assert!(matches!(
    f.store
      .finish_job(connect_access, ticket, completion, clock.clone())
      .await,
    Err(JobError::Conflict)
  ));
  assert_eq!(
    f.store
      .job_response(f.account, reply_id, clock.clone())
      .await
      .unwrap(),
    None
  );
  assert_eq!(
    f.store.job_outbox(10, clock.clone()).await.unwrap().len(),
    2
  );
  assert_eq!(
    f.store
      .job_outcome(connect, f.account, f.device_id(), clock.clone())
      .await
      .unwrap()
      .state,
    JobOutcomeState::Open
  );
  let (session, _) = f
    .store
    .job_client_session(f.account, f.signer(), f.client_id(), clock)
    .await
    .unwrap()
    .unwrap();
  assert_eq!(
    (session.state, session.generation),
    (ClientState::Blocked, 1)
  );
}

#[tokio::test]
async fn tombstone_between_job_t1_and_t2_blocks_finish_even_if_main_revocation_fails() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let id = f.enqueue("revoked").await;
  let access = f.access(&f.claim(id).await);
  let (ticket, completion) = f.response(&access, "discard", None).await;
  let untouched = f.access(&f.claim(f.enqueue("other lease").await).await);
  let other_nonce = f.offer(&untouched, SignPurpose::Response).await;
  let mut expires_during_retry = f.incoming("expires during retry");
  expires_during_retry.next_push_at = NOW + 1;
  expires_during_retry.deadline = NOW + 1;
  let expired = f
    .store
    .enqueue_job(expires_during_retry, clock.clone())
    .await
    .unwrap();
  f.main()
    .execute_batch(
      "CREATE TRIGGER fail_job_revoke BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'queued'
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
    )
    .unwrap();
  let mark = Tombstone {
    account: f.account,
    device: f.device_id(),
    pair: None,
    at: NOW,
  };
  assert!(f.store.revoke(mark).await.is_err());
  assert_eq!(f.store.due_jobs(10, clock.clone()).await.unwrap(), []);
  assert!(matches!(
    f.store
      .finish_job(access, ticket, completion, clock.clone())
      .await,
    Err(JobError::Forbidden)
  ));
  assert!(matches!(
    f.store
      .begin_job_signature(
        untouched,
        intent(SignPurpose::Response, &other_nonce, BODY),
        clock.clone()
      )
      .await,
    Err(JobError::Forbidden)
  ));
  assert_eq!(f.store.job_outbox(10, clock.clone()).await.unwrap(), []);
  clock.set(NOW + 1);
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  let state: String = f
    .main()
    .query_row("SELECT state FROM jobs WHERE id = ?1", [expired], |row| {
      row.get(0)
    })
    .unwrap();
  assert_eq!(state, "expired");
  f.main()
    .execute_batch("DROP TRIGGER fail_job_revoke")
    .unwrap();
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  assert_eq!(f.store.due_jobs(10, clock).await.unwrap().len(), 2);
  let local_count: u64 = f
    .local()
    .query_row(
      "SELECT count(*) FROM secret_nonces WHERE id = ?1",
      [other_nonce.nonce_id],
      |r| r.get(0),
    )
    .unwrap();
  assert_eq!(local_count, 0);
}

#[tokio::test]
async fn restored_main_and_relay_are_gated_and_consumed_nonce_never_returns() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let id = f.enqueue("restore").await;
  let claim = f.claim(id).await;
  let access = f.access(&claim);
  let offer = f.offer(&access, SignPurpose::Response).await;
  let intent = intent(SignPurpose::Response, &offer, BODY);
  let backup = f.files.root.join("jobs-backup.db");
  f.store.backup(backup.clone(), NOW).await.unwrap();
  drop(f.take(&access, intent).await);
  let Fixture {
    files,
    app,
    store,
    account,
    device,
    a,
    b,
    ..
  } = f;
  drop(app);
  drop(store);
  fs::copy(backup, files.data().join("main.db")).unwrap();
  let store = files.store();
  let app = files.app(store.clone(), ORIGIN, Registration::Open);
  failure(
    &send(&app, request("GET", "/relay", None, vec![], 1)).await,
    StatusCode::SERVICE_UNAVAILABLE,
    ErrorCode::Unavailable,
  );
  assert!(matches!(
    store
      .begin_job_signature(access.clone(), intent, clock.clone())
      .await,
    Err(JobError::Unavailable)
  ));
  assert!(matches!(
    store.job_outbox(10, clock.clone()).await,
    Err(JobError::Unavailable)
  ));
  assert!(store.confirm_restore().await.unwrap());
  assert_ne!(
    send(&app, request("GET", "/relay", None, vec![], 1))
      .await
      .0,
    StatusCode::SERVICE_UNAVAILABLE
  );
  assert!(matches!(
    store
      .begin_job_signature(access, intent, clock.clone())
      .await,
    Err(JobError::LeaseLost)
  ));
  let next = store
    .claim_job(
      id,
      account,
      key_id(&device).to_bytes(),
      ClaimPairs {
        signer: b.share.pair_id().to_bytes(),
        user: Some(a.share.pair_id().to_bytes()),
        seconds: 30,
      },
      clock,
    )
    .await
    .unwrap();
  assert_eq!(next.lease.fence, claim.lease.fence + 1);
  assert_ne!(next.lease.lease_id, claim.lease.lease_id);
}

// The copy cannot know whether the original has already used the nonce, so neither may use it.
#[tokio::test]
async fn a_copy_of_both_databases_never_signs_twice_with_one_nonce() {
  let f = Fixture::new().await;
  let id = f.enqueue("copied").await;
  let claim = f.claim(id).await;
  let access = f.access(&claim);
  let offer = f.offer(&access, SignPurpose::Response).await;
  let pairs = f.pairs();
  let Fixture {
    files, app, store, ..
  } = f;
  drop((app, store));
  let copy = files.copy();
  let mut released = Vec::new();
  for (files, message) in [(&files, [18; 32]), (&copy, [19; 32])] {
    let store = files.store();
    let clock = files.clock.clone();
    let intent = intent(SignPurpose::Response, &offer, message);
    match store
      .begin_job_signature(access.clone(), intent, clock.clone())
      .await
    {
      Ok(_) => released.push(message),
      Err(error) => {
        assert!(matches!(error, JobError::LeaseLost), "{error:?}");
        // The job is still there for the next claim, with a nonce of its own.
        let next = store
          .claim_job(id, access.account, access.device, pairs, clock.clone())
          .await
          .unwrap();
        assert_eq!(next.lease.fence, claim.lease.fence + 1);
        let access = JobAccess {
          lease: LeaseRef {
            lease_id: next.lease.lease_id,
            fence: next.lease.fence,
          },
          ..access.clone()
        };
        let fresh = offer_nonce(&store, &access, SignPurpose::Response, clock).await;
        assert_ne!(fresh.commitment, offer.commitment);
      }
    }
  }
  assert_eq!(released, [] as [Id; 0], "messages signed with one nonce");
}

#[tokio::test]
async fn outbound_operation_replays_by_body_and_is_not_scheduled_for_push() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let input = OutboundJobInput {
    account: f.account,
    device: f.device_id(),
    op_id: [29; 32],
    body_hash: BODY,
    signer: f.signer(),
    client: f.client_id(),
    deadline: NOW + 60,
  };
  let id = f
    .store
    .reserve_outbound_job(input.clone(), clock.clone())
    .await
    .unwrap();
  assert_eq!(
    f.store
      .reserve_outbound_job(input.clone(), clock.clone())
      .await
      .unwrap(),
    id
  );
  let changed = OutboundJobInput {
    body_hash: [2; 32],
    ..input
  };
  assert!(matches!(
    f.store.reserve_outbound_job(changed, clock.clone()).await,
    Err(JobError::Conflict)
  ));
  assert_eq!(f.store.due_jobs(10, clock.clone()).await.unwrap(), []);
  let claim = f
    .store
    .claim_job(
      id,
      f.account,
      f.device_id(),
      ClaimPairs {
        user: None,
        ..f.pairs()
      },
      clock.clone(),
    )
    .await
    .unwrap();
  assert!(claim.request.is_none());
  f.store
    .cancel_job(id, f.account, clock.clone())
    .await
    .unwrap();
  assert_eq!(
    f.store
      .job_outcome(id, f.account, f.device_id(), clock)
      .await
      .unwrap()
      .state,
    JobOutcomeState::Closed
  );
}

#[tokio::test]
async fn completion_commit_failure_rolls_back_response_outbox_and_session_together() {
  let f = Fixture::new().await;
  let id = f.enqueue("faulted completion").await;
  let access = f.access(&f.claim(id).await);
  let clock = f.files.clock.clone();
  let session = SessionUpdate {
    relays: Some(vec![RELAY_TWO.into()]),
    begin: Some(SessionBegin {
      client_generation: 0,
    }),
    end: None,
  };
  let (ticket, completion) = f.response(&access, "connected", Some(session)).await;
  let reply = completion.event.id.to_bytes();
  f.main()
    .execute_batch(
      "CREATE TRIGGER fail_complete BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'completed'
    BEGIN SELECT RAISE(ABORT, 'injected completion failure'); END;",
    )
    .unwrap();
  assert!(matches!(
    f.store
      .finish_job(access.clone(), ticket, completion, clock.clone())
      .await,
    Err(JobError::Storage(_))
  ));
  assert_eq!(f.store.job_outbox(10, clock.clone()).await.unwrap(), []);
  assert_eq!(
    f.store
      .job_response(f.account, reply, clock.clone())
      .await
      .unwrap(),
    None
  );
  assert_eq!(
    f.store
      .job_client_session(f.account, f.signer(), f.client_id(), clock.clone())
      .await
      .unwrap(),
    None
  );
  assert_eq!(
    f.store
      .replayed_job_completion(access, BODY, clock)
      .await
      .unwrap(),
    None
  );
}

#[tokio::test]
async fn competing_device_can_claim_after_revocation_but_cannot_replay_its_completion() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let (second, a, b) = f.second_device().await;
  let second_key = key_id(&second).to_bytes();
  let pairs = ClaimPairs {
    signer: b.share.pair_id().to_bytes(),
    user: Some(a.share.pair_id().to_bytes()),
    seconds: 30,
  };

  let completed = f.access(&f.claim(f.enqueue("completed").await).await);
  let (ticket, reply) = f.response(&completed, "answer", None).await;
  f.store
    .finish_job(completed.clone(), ticket, reply, clock.clone())
    .await
    .unwrap();
  let wrong_owner = JobAccess {
    device: second_key,
    ..completed
  };
  assert!(matches!(
    f.store
      .replayed_job_completion(wrong_owner, BODY, clock.clone())
      .await,
    Err(JobError::Closed)
  ));

  let id = f.enqueue("competing devices").await;
  let first = f.claim(id).await;
  assert!(
    matches!(f.store.claim_job(id, f.account, second_key, pairs, clock.clone()).await,
    Err(JobError::Held(at)) if at == first.lease.expires_at)
  );
  let mark = Tombstone {
    account: f.account,
    device: f.device_id(),
    pair: None,
    at: NOW,
  };
  let (revoked, claimed) = tokio::join!(
    f.store.revoke(mark),
    f.store
      .claim_job(id, f.account, second_key, pairs, clock.clone())
  );
  revoked.unwrap();
  let next = match claimed {
    Ok(claim) => claim,
    Err(JobError::Held(_)) => f
      .store
      .claim_job(id, f.account, second_key, pairs, clock.clone())
      .await
      .unwrap(),
    Err(error) => panic!("unexpected claim failure: {error:?}"),
  };
  assert_eq!(next.lease.fence, first.lease.fence + 1);
  assert_eq!(next.signer_pair, pairs.signer);
  assert!(matches!(
    f.store.renew_job(f.access(&first), 15, clock).await,
    Err(JobError::Forbidden)
  ));
}

#[tokio::test]
async fn next_day_republishes_the_same_event_after_outbox_expires() {
  let f = Fixture::new().await;
  let clock = f.files.clock.clone();
  let first = f.access(&f.claim(f.enqueue("original request").await).await);
  let (ticket, reply) = f.response(&first, "original answer", None).await;
  let original = reply.event.clone();
  let result = f
    .store
    .finish_job(first, ticket, reply, clock.clone())
    .await
    .unwrap();
  clock.set(NOW + 120 + 600);
  f.store.maintain_jobs(clock.clone()).await.unwrap();
  let rows: u64 = f
    .main()
    .query_row("SELECT count(*) FROM job_outbox", [], |r| r.get(0))
    .unwrap();
  assert_eq!(rows, 0);

  clock.set(NOW + 24 * 3600);
  let second = f.access(
    &f.claim(f.enqueue("duplicate request from another event").await)
      .await,
  );
  let replayed = f
    .store
    .republish_job(
      second,
      BODY,
      result.event_id.to_bytes(),
      vec![],
      clock.clone(),
    )
    .await
    .unwrap();
  assert_eq!(replayed, result);
  let outbox = f.store.job_outbox(10, clock).await.unwrap();
  assert_eq!(outbox.len(), 1);
  assert_eq!(outbox[0].event, original);
}

/// A connected app is not told to connect again while the operator has not confirmed a restore: no link could be made.
#[tokio::test]
async fn in_safe_mode_no_app_reaches_the_relay_and_hears_that_it_is_not_connected() {
  let files = Files::new();
  let store = files.store();
  let backup = files.root.join("backup.db");
  store.backup(backup.clone(), NOW).await.unwrap();
  drop(store);
  fs::copy(backup, files.data().join("main.db")).unwrap();

  let store = files.store();
  let (router, relays, service) = rime_server::nip46::start(
    store.clone(),
    files.clock.clone(),
    Arc::new(NoPush),
    rime_server::relay::RelayConfig::default(),
    RELAY.into(),
  )
  .await
  .unwrap();
  let app = files
    .api(store, ORIGIN, Registration::Open)
    .with_job_relays(relays)
    .attach(router);
  let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let address = listener.local_addr().unwrap();
  let server = tokio::spawn(async move {
    let app = app.into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).await.unwrap();
  });
  let refused = tokio_tungstenite::connect_async(format!("ws://{address}/relay")).await;
  let Err(tokio_tungstenite::tungstenite::Error::Http(reply)) = refused else {
    panic!("an app reached the relay")
  };
  assert_eq!(reply.status(), StatusCode::SERVICE_UNAVAILABLE);
  server.abort();
  service.abort();
}
