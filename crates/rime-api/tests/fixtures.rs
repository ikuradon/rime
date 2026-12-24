//! Drift check between these types and `packages/api-types` (TypeScript).
//!
//! Positive files: maximal (`<Type>.json`, every optional field filled),
//! minimal (`<Type>.minimal.json`), one per union variant, one per enum.
//! Negative files (`invalid/<Type>.<case>.json`) must be refused by `<Type>`.
//!
//! The fixtures in `packages/api-types/fixtures` are checked against the
//! TypeScript types there (`test/fixtures.test.ts`: a typed example of every
//! type, union variant and enum value equals its file). Here every file
//! must parse with the Rust type of its name (unknown fields refused) and
//! serialize back to the same JSON; every union variant and enum value of
//! the Rust types must have a file (the `match`es below are exhaustive, so
//! a new variant does not compile until it is listed); and no file may be
//! left unchecked.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "test")]

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use rime_api::{
  ApiError, AppendSyncRecord, AppendSyncReply, ApprovalWait, ClientSession, ClientSessionList,
  ClientState, CreateAccountRequest, CreateAccountResponse, DeviceKind, DeviceList, DeviceState,
  EndSessionRequest, EnrollmentMessage, EnrollmentReply, EnrollmentSpec, EnrollmentStart,
  EnrollmentTicket, EpochPart, EpochStaged, EpochWraps, ErrorCode, JobClaim, JobClaimRequest,
  JobCompleted, JobCompletion, JobOutcome, JobOutcomeState, JobRelease, JobStep, JobStepReply,
  KeyPurpose, LogRepairControl, LogRepairReply, NewDeviceBundle, OutboundJob, PairState,
  PairingEntry, PairingInvite, PairingKind, PairingMessage, PairingMessages, PairingRole,
  PendingEnrollments, PublishEpoch, PushMessage, PutPushSubscription, Registration,
  RevocationNotice, RevokeDeviceResponse, SecurityChange, SecurityChanges, SecurityEventKind,
  SecurityGapReason, ServerInfo, SessionEnd, StartEnrollmentRequest, StartOutboundRequest,
  StartSessionRequest, SyncEntry, SyncKeyWraps, SyncRecords, TakeoverRequest, TakeoverTicket,
  TransferList, TransferState,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

fn dir() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/api-types/fixtures")
}

struct Checker {
  seen: BTreeSet<String>,
}

impl Checker {
  /// Parses `file` as `T`, checks the round trip, returns the value.
  fn parse<T: DeserializeOwned + Serialize>(&mut self, file: &str) -> T {
    let text = fs::read_to_string(dir().join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
    let json: Value = serde_json::from_str(&text).unwrap();
    let value: T = serde_json::from_str(&text).unwrap_or_else(|e| panic!("{file}: {e}"));
    assert_eq!(
      serde_json::to_value(&value).unwrap(),
      json,
      "{file} does not round-trip"
    );
    self.seen.insert(file.to_owned());
    value
  }

  fn single<T: DeserializeOwned + Serialize>(&mut self, name: &str) {
    self.parse::<T>(&format!("{name}.json"));
  }

  /// The maximal and the minimal form.
  fn both<T: DeserializeOwned + Serialize>(&mut self, name: &str) {
    self.parse::<T>(&format!("{name}.json"));
    self.parse::<T>(&format!("{name}.minimal.json"));
  }

  /// One file per variant: `{name}.{tag}.json`, and the value parsed from it
  /// must be that variant.
  fn union<T: DeserializeOwned + Serialize>(
    &mut self,
    name: &str,
    tags: &[&str],
    tag_of: fn(&T) -> &'static str,
  ) {
    for tag in tags {
      let value = self.parse::<T>(&format!("{name}.{tag}.json"));
      assert_eq!(tag_of(&value), *tag, "{name}.{tag}.json");
    }
  }

  /// `{name}.json` lists every value (sorted).
  fn all<T: DeserializeOwned + Serialize + PartialEq + std::fmt::Debug>(
    &mut self,
    name: &str,
    every: &[T],
  ) {
    let listed: Vec<T> = self.parse(&format!("{name}.json"));
    let mut names = every
      .iter()
      .map(|v| {
        serde_json::to_value(v)
          .unwrap()
          .as_str()
          .unwrap()
          .to_owned()
      })
      .collect::<Vec<_>>();
    names.sort();
    let listed = listed
      .iter()
      .map(|v| {
        serde_json::to_value(v)
          .unwrap()
          .as_str()
          .unwrap()
          .to_owned()
      })
      .collect::<Vec<_>>();
    assert_eq!(listed, names, "{name}.json");
  }
}

/// Tag of each variant, by an exhaustive `match`, and the list of tags.
macro_rules! variants {
  ($t:ident { $($v:ident => $s:literal),* $(,)? }) => {
    (
      &[$($s),*] as &[&str],
      (|x: &$t| match x { $($t::$v { .. } => $s),* }) as fn(&$t) -> &'static str,
    )
  };
}

/// Every value of a unit-only enum; the `match` makes the list exhaustive.
macro_rules! every {
  ($t:ident { $($v:ident),* $(,)? }) => {{
    const fn _exhaustive(x: $t) {
      match x { $($t::$v => {}),* }
    }
    [$($t::$v),*]
  }};
}

#[test]
fn every_fixture_matches_the_rust_types() {
  let mut c = Checker {
    seen: BTreeSet::new(),
  };
  singles(&mut c);
  unions(&mut c);
  enums(&mut c);
  pairings(&mut c);

  let files = fs::read_dir(dir())
    .unwrap()
    .map(|e| e.unwrap().path())
    .filter(|p| p.extension().is_some_and(|x| x == "json"))
    .map(|p| p.file_name().unwrap().to_str().unwrap().to_owned())
    .collect::<BTreeSet<_>>();
  assert_eq!(files, c.seen, "fixtures without a Rust check, or missing");
}

fn singles(c: &mut Checker) {
  c.both::<ApiError>("ApiError");
  c.single::<ServerInfo>("ServerInfo");
  c.both::<CreateAccountRequest>("CreateAccountRequest");
  c.single::<CreateAccountResponse>("CreateAccountResponse");
  c.both::<DeviceList>("DeviceList");
  c.single::<RevokeDeviceResponse>("RevokeDeviceResponse");
  c.single::<RevocationNotice>("RevocationNotice");
  c.single::<StartEnrollmentRequest>("StartEnrollmentRequest.with_op_id");
  c.single::<PairingInvite>("PairingInvite");
  c.single::<EnrollmentTicket>("EnrollmentTicket");
  c.single::<NewDeviceBundle>("NewDeviceBundle");
  c.single::<PendingEnrollments>("PendingEnrollments");
  c.both::<JobClaimRequest>("JobClaimRequest");
  c.parse::<JobClaimRequest>("JobClaimRequest.restart.json");
  c.parse::<JobClaimRequest>("JobClaimRequest.resume_approval.json");
  c.single::<ApprovalWait>("ApprovalWait");
  c.both::<JobClaim>("JobClaim");
  c.parse::<JobClaim>("JobClaim.after_sign.json");
  c.parse::<JobCompletion>("JobCompletion.begin.json");
  c.single::<StartSessionRequest>("StartSessionRequest");
  c.single::<EndSessionRequest>("EndSessionRequest");
  c.single::<ClientSession>("ClientSession");
  c.single::<ClientSessionList>("ClientSessionList");
  c.single::<StartOutboundRequest>("StartOutboundRequest");
  c.single::<OutboundJob>("OutboundJob");
  c.single::<TakeoverRequest>("TakeoverRequest");
  c.single::<TakeoverTicket>("TakeoverTicket");
  c.single::<TransferList>("TransferList");
  c.single::<PublishEpoch>("PublishEpoch");
  c.single::<EpochPart>("EpochPart");
  c.single::<EpochWraps>("EpochWraps");
  c.single::<EpochStaged>("EpochStaged");
  c.both::<JobOutcome>("JobOutcome");
  c.parse::<JobOutcome>("JobOutcome.awaiting_approval.json");
  c.parse::<JobOutcome>("JobOutcome.resuming_approval.json");
  c.parse::<JobOutcome>("JobOutcome.expired_with_response.json");
  c.parse::<JobStep>("JobStep.authorize_minimal.json");
  c.parse::<JobStepReply>("JobStepReply.request_bound_minimal.json");
  c.both::<AppendSyncRecord>("AppendSyncRecord");
  c.both::<SecurityChanges>("SecurityChanges");
  c.single::<SyncRecords>("SyncRecords");
  c.single::<SyncKeyWraps>("SyncKeyWraps");
  c.both::<JobCompletion>("JobCompletion");
  c.single::<JobCompleted>("JobCompleted");
  c.single::<JobRelease>("JobRelease");
  c.single::<PutPushSubscription>("PutPushSubscription");
  c.single::<rime_api::PutPushProbe>("PutPushProbe");
  c.single::<rime_api::PushProbeReservation>("PushProbeReservation");
  c.single::<rime_api::PushProbeStatus>("PushProbeStatus");
}

fn unions(c: &mut Checker) {
  let (tags, tag_of) = variants!(EnrollmentSpec {
    Dkg => "dkg",
    Import => "import",
    Reshare => "reshare",
  });
  c.union("EnrollmentSpec", tags, tag_of);
  let (tags, tag_of) = variants!(EnrollmentStart {
    Dkg => "dkg",
    Import => "import",
    Reshare => "reshare",
  });
  c.union("EnrollmentStart", tags, tag_of);
  let (tags, tag_of) = variants!(EnrollmentMessage {
    DkgRound1 => "dkg_round1",
    DkgRound2 => "dkg_round2",
    ImportShares => "import_shares",
    ReshareContribution => "reshare_contribution",
    StorageChallenge => "storage_challenge",
    StorageCheck => "storage_check",
    Cancel => "cancel",
  });
  c.union("EnrollmentMessage", tags, tag_of);
  let (tags, tag_of) = variants!(EnrollmentReply {
    DkgRound1 => "dkg_round1",
    DkgRound2 => "dkg_round2",
    Accepted => "accepted",
    StorageChallenge => "storage_challenge",
    Active => "active",
    Cancelled => "cancelled",
  });
  c.union("EnrollmentReply", tags, tag_of);
  let (tags, tag_of) = variants!(JobStep {
    BindRequest => "bind_request",
    Defer => "defer",
    Authorize => "authorize",
    RenewLease => "renew_lease",
    EcdhPartial => "ecdh_partial",
    PrepareRelays => "prepare_relays",
    Republish => "republish",
    SignUserEvent => "sign_user_event",
  });
  c.union("JobStep", tags, tag_of);
  let (tags, tag_of) = variants!(JobStepReply {
    RequestBound => "request_bound",
    Authorized => "authorized",
    Deferred => "deferred",
    RenewLease => "renew_lease",
    EcdhPartial => "ecdh_partial",
    PrepareRelays => "prepare_relays",
    SignUserEvent => "sign_user_event",
    Republished => "republished",
  });
  c.union("JobStepReply", tags, tag_of);
  let (tags, tag_of) = variants!(AppendSyncReply {
    Appended => "appended",
    Behind => "behind",
    TagTaken => "tag_taken",
    RotationRequired => "rotation_required",
  });
  c.union("AppendSyncReply", tags, tag_of);
  let (tags, tag_of) = variants!(SyncEntry {
    Record => "record",
    Checkpoint => "checkpoint",
  });
  c.union("SyncEntry", tags, tag_of);
  let (tags, tag_of) = variants!(SecurityChange {
    Fact => "fact",
    Gap => "gap",
  });
  c.union("SecurityChange", tags, tag_of);
  c.parse::<SecurityChange>("SecurityChange.system_actor.json");
  let (tags, tag_of) = variants!(LogRepairControl {
    Begin => "begin",
    Revoke => "revoke",
    Cancel => "cancel",
  });
  c.union("LogRepairControl", tags, tag_of);
  let (tags, tag_of) = variants!(LogRepairReply {
    Available => "available",
    Begun => "begun",
    Revoked => "revoked",
    Cancelled => "cancelled",
  });
  c.union("LogRepairReply", tags, tag_of);
  c.parse::<PushMessage>("PushMessage.repair_start.json");
  c.parse::<PushMessage>("PushMessage.job_without_lane.json");
  let (tags, tag_of) = variants!(PushMessage {
    NotificationProbe => "notification_probe",
    Job => "job",
    Enrollment => "enrollment",
    DevicesChanged => "devices_changed",
    Sync => "sync",
    Revoked => "revoked",
  });
  c.union("PushMessage", tags, tag_of);
}

fn pairings(c: &mut Checker) {
  c.single::<PairingEntry>("PairingEntry");
  c.single::<PairingMessages>("PairingMessages");
  c.union::<PairingMessage>(
    "PairingMessage",
    &[
      "commit1", "commit2", "open1", "open2", "confirm1", "confirm2", "cancel",
    ],
    |message| match message.kind {
      PairingKind::Commit1 => "commit1",
      PairingKind::Commit2 => "commit2",
      PairingKind::Open1 => "open1",
      PairingKind::Open2 => "open2",
      PairingKind::Confirm1 => "confirm1",
      PairingKind::Confirm2 => "confirm2",
      PairingKind::Cancel => "cancel",
    },
  );
  c.all(
    "PairingKind",
    &every!(PairingKind {
      Commit1,
      Commit2,
      Open1,
      Open2,
      Confirm1,
      Confirm2,
      Cancel
    }),
  );
  c.all("PairingRole", &every!(PairingRole { D1, D2 }));
}

fn probe_variants(c: &mut Checker) {
  use rime_api::PushProbeVariant;
  c.all(
    "PushProbeVariant",
    &every!(PushProbeVariant {
      V0,
      V1,
      V2,
      V3,
      V4,
      V5One,
      V5Three,
      V5Five,
      V6,
      V7,
      V8
    }),
  );
}

fn enums(c: &mut Checker) {
  probe_variants(c);
  c.all(
    "SecurityEventKind",
    &every!(SecurityEventKind {
      DeviceAdded,
      DeviceRevoked,
      KeyImported,
      TransferIn,
      TransferOut
    }),
  );
  c.all(
    "SecurityGapReason",
    &every!(SecurityGapReason {
      Retention,
      UnresolvedRestore
    }),
  );
  c.all(
    "DeviceState",
    &every!(DeviceState {
      Enrolling,
      Active,
      RevocationPending,
      Revoked,
    }),
  );
  c.all("SessionEnd", &every!(SessionEnd { Logout, Block }));
  c.all(
    "TransferState",
    &every!(TransferState {
      Pending,
      Completed,
      Cancelled,
      Expired
    }),
  );
  c.all(
    "JobOutcomeState",
    &every!(JobOutcomeState {
      Open,
      AwaitingApproval,
      Completed,
      ExpiredWithResponse,
      Closed
    }),
  );
  c.all(
    "ClientState",
    &every!(ClientState {
      Known,
      LoggedOut,
      Blocked
    }),
  );
  c.all(
    "ErrorCode",
    &every!(ErrorCode {
      BadRequest,
      Unauthorized,
      Forbidden,
      NotFound,
      Conflict,
      RegistrationClosed,
      InviteInvalid,
      EnrollmentClosed,
      KeyInUse,
      CheckFailed,
      LeaseLost,
      JobClosed,
      RateLimited,
      Unavailable,
      Internal,
    }),
  );
  c.all(
    "Registration",
    &every!(Registration {
      Invite,
      Open,
      Closed
    }),
  );
  c.all("KeyPurpose", &every!(KeyPurpose { User, Signer }));
  c.all(
    "DeviceKind",
    &every!(DeviceKind {
      Browser,
      RecoveryKit
    }),
  );
  c.all(
    "PairState",
    &every!(PairState {
      Pending,
      Active,
      Revoked
    }),
  );
}

/// Every negative fixture is refused by the type its name starts with, and
/// every type named there is known here.
#[test]
fn every_invalid_fixture_is_refused() {
  fn refused<T: DeserializeOwned>(text: &str) -> bool {
    serde_json::from_str::<T>(text).is_err()
  }
  let dir = dir().join("invalid");
  let mut count = 0;
  for entry in fs::read_dir(&dir).unwrap() {
    let path = entry.unwrap().path();
    if path.extension().is_none_or(|x| x != "json") {
      continue;
    }
    let name = path.file_name().unwrap().to_str().unwrap().to_owned();
    let text = fs::read_to_string(&path).unwrap();
    let ty = name.split('.').next().unwrap();
    let ok = match ty {
      "CreateAccountRequest" => refused::<CreateAccountRequest>(&text),
      "CreateAccountResponse" => refused::<CreateAccountResponse>(&text),
      "SecurityChange" => refused::<SecurityChange>(&text),
      "SecurityChanges" => refused::<SecurityChanges>(&text),
      "ServerInfo" => refused::<ServerInfo>(&text),
      "AppendSyncRecord" => refused::<AppendSyncRecord>(&text),
      "JobClaimRequest" => refused::<JobClaimRequest>(&text),
      "JobOutcome" => refused::<JobOutcome>(&text),
      "JobStep" => refused::<JobStep>(&text),
      "JobStepReply" => refused::<JobStepReply>(&text),
      "EnrollmentMessage" => refused::<EnrollmentMessage>(&text),
      "JobCompletion" => refused::<JobCompletion>(&text),
      "PushMessage" => refused::<PushMessage>(&text),
      "StartEnrollmentRequest" => refused::<StartEnrollmentRequest>(&text),
      "NewDeviceBundle" => refused::<NewDeviceBundle>(&text),
      "PairingMessage" => refused::<PairingMessage>(&text),
      other => panic!("{name}: no Rust check for {other}"),
    };
    assert!(ok, "{name} was accepted");
    count += 1;
  }
  assert!(count >= 10, "negative fixtures missing");
}

/// The positive `JobClaim` files are in one of the two allowed A-signature
/// states, and the two contradictory states are refused by the check the
/// server runs before sending a claim.
#[test]
fn job_claims_are_consistent() {
  let read = |name: &str| -> JobClaim {
    serde_json::from_str(&fs::read_to_string(dir().join(name)).unwrap()).unwrap()
  };
  for name in [
    "JobClaim.json",
    "JobClaim.minimal.json",
    "JobClaim.after_sign.json",
  ] {
    assert_eq!(read(name).check_consistent(), Ok(()), "{name}");
  }
  let unsigned = read("JobClaim.json");
  let signed = read("JobClaim.after_sign.json");
  let mut both = unsigned.clone();
  both.progress.user_signature = signed.progress.user_signature.clone();
  assert!(both.check_consistent().is_err());
  let mut neither = signed;
  neither.user_commitment = None;
  neither.progress.user_signature = None;
  assert!(neither.check_consistent().is_err());
}

/// The positive `JobCompletion` files never begin and end a session at once,
/// and the check refuses that combination.
#[test]
fn session_updates_are_consistent() {
  let read = |name: &str| -> JobCompletion {
    serde_json::from_str(&fs::read_to_string(dir().join(name)).unwrap()).unwrap()
  };
  for name in [
    "JobCompletion.json",
    "JobCompletion.minimal.json",
    "JobCompletion.begin.json",
  ] {
    if let Some(session) = &read(name).session {
      assert_eq!(session.check_consistent(), Ok(()), "{name}");
    }
  }
  let mut both = read("JobCompletion.begin.json").session.unwrap();
  both.end = read("JobCompletion.json").session.unwrap().end;
  assert!(both.end.is_some());
  assert!(both.check_consistent().is_err());
}

/// The shape rules the fixtures rely on: unknown fields, unknown tags,
/// `null` for an absent optional field and malformed encodings are refused.
#[test]
fn strict_parsing() {
  let info = fs::read_to_string(dir().join("ServerInfo.json")).unwrap();
  let mut json: Value = serde_json::from_str(&info).unwrap();
  json["extra"] = Value::Bool(true);
  assert!(serde_json::from_value::<ServerInfo>(json).is_err());

  assert!(serde_json::from_str::<JobStep>(r#"{"step":"sign_anything"}"#).is_err());
  assert!(serde_json::from_str::<EnrollmentMessage>(r#"{"step":"cancel","x":1}"#).is_err());
  assert!(serde_json::from_str::<CreateAccountResponse>(r#"{"account_id":"AB"}"#).is_err());
  let upper = format!(r#"{{"account_id":"{}"}}"#, "AB".repeat(32));
  assert!(serde_json::from_str::<CreateAccountResponse>(&upper).is_err());

  // `null` for an optional field is refused (senders omit it).
  let base = fs::read_to_string(dir().join("CreateAccountRequest.minimal.json")).unwrap();
  let mut json: Value = serde_json::from_str(&base).unwrap();
  assert!(serde_json::from_value::<CreateAccountRequest>(json.clone()).is_ok());
  json["invite_code"] = Value::Null;
  assert!(serde_json::from_value::<CreateAccountRequest>(json).is_err());

  // The invite code never shows in `Debug`.
  let full: CreateAccountRequest =
    serde_json::from_str(&fs::read_to_string(dir().join("CreateAccountRequest.json")).unwrap())
      .unwrap();
  let shown = format!("{full:?}");
  assert!(!shown.contains(full.invite_code.as_deref().unwrap()));
}
