use rime_api::PushMessage;
use rime_server::ports::{PushOutcome, PushSender, PushTarget};
use tokio::sync::oneshot;

use super::*;

#[derive(Default)]
struct RecordPush(Mutex<Vec<(PushTarget, PushMessage)>>);

impl PushSender for RecordPush {
  fn send(&self, target: PushTarget, message: PushMessage) -> oneshot::Receiver<PushOutcome> {
    self.0.lock().unwrap().push((target, message));
    let (sender, result) = oneshot::channel();
    // The enrollment API must succeed even when the push does not.
    sender.send(PushOutcome::Failed).unwrap();
    result
  }
}

#[tokio::test]
async fn reshare_contribution_and_cancellation_wake_the_other_participant() {
  let files = Files::new();
  let recorded = Arc::new(RecordPush::default());
  let app = Api::new(
    files.store(),
    files.clock.clone(),
    ORIGIN.into(),
    Registration::Open,
    vapid(),
    RELAY.into(),
  )
  .unwrap()
  .with_push(PushDestinations::default(), Some(recorded.clone()))
  .attach(router());
  let creator = DeviceKey::generate(&mut OsRng);
  let added = DeviceKey::generate(&mut OsRng);
  let (user, _) = activate_account(&app, &creator).await;
  let ticket = start(
    &app,
    &creator,
    reshare_spec(&added, &user, KeyPurpose::User, &known(&user)),
  )
  .await;
  let enrollment = reshare(ticket, &creator, &added, &user);
  assert!(recorded.0.lock().unwrap().is_empty());

  contribute(&app, &creator, &added, &enrollment).await;
  let wake = PushMessage::Enrollment {
    enrollment_id: enrollment.ticket.enrollment_id.clone(),
  };
  assert_eq!(
    *recorded.0.lock().unwrap(),
    [(PushTarget::Device(key_id(&added)), wake.clone())],
  );

  let cancelled: Reply = ok(&message(&app, &added, &enrollment.ticket, &Message::Cancel {}).await);
  assert!(matches!(cancelled, Reply::Cancelled {}));
  assert_eq!(
    *recorded.0.lock().unwrap(),
    [
      (PushTarget::Device(key_id(&added)), wake.clone()),
      (PushTarget::Device(key_id(&creator)), wake)
    ],
  );
}
