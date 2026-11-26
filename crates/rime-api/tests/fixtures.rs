//! Drift check between these types and `packages/api-types` (TypeScript).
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
  ApiError, CreateAccountRequest, CreateAccountResponse, DeviceKind, DeviceList, EnrollmentMessage,
  EnrollmentReply, EnrollmentStart, EnrollmentTicket, ErrorCode, JobClaim, JobClaimRequest,
  JobCompleted, JobCompletion, JobRelease, JobStep, JobStepReply, KeyPurpose, NewDeviceBundle,
  PairState, PairingInvite, PendingEnrollments, PushMessage, PutPushSubscription, Registration,
  RevokeDeviceResponse, ServerInfo, StartEnrollmentRequest,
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

  let files = fs::read_dir(dir())
    .unwrap()
    .map(|e| e.unwrap().path())
    .filter(|p| p.extension().is_some_and(|x| x == "json"))
    .map(|p| p.file_name().unwrap().to_str().unwrap().to_owned())
    .collect::<BTreeSet<_>>();
  assert_eq!(files, c.seen, "fixtures without a Rust check, or missing");
}

fn singles(c: &mut Checker) {
  c.single::<ApiError>("ApiError");
  c.single::<ServerInfo>("ServerInfo");
  c.single::<CreateAccountRequest>("CreateAccountRequest");
  c.single::<CreateAccountResponse>("CreateAccountResponse");
  c.single::<DeviceList>("DeviceList");
  c.single::<RevokeDeviceResponse>("RevokeDeviceResponse");
  c.single::<PairingInvite>("PairingInvite");
  c.single::<EnrollmentTicket>("EnrollmentTicket");
  c.single::<NewDeviceBundle>("NewDeviceBundle");
  c.single::<PendingEnrollments>("PendingEnrollments");
  c.single::<JobClaimRequest>("JobClaimRequest");
  c.single::<JobClaim>("JobClaim");
  c.single::<JobCompletion>("JobCompletion");
  c.single::<JobCompleted>("JobCompleted");
  c.single::<JobRelease>("JobRelease");
  c.single::<PutPushSubscription>("PutPushSubscription");
}

fn unions(c: &mut Checker) {
  let (tags, tag_of) = variants!(StartEnrollmentRequest {
    Dkg => "dkg",
    Import => "import",
    Reshare => "reshare",
  });
  c.union("StartEnrollmentRequest", tags, tag_of);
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
    RenewLease => "renew_lease",
    EcdhPartial => "ecdh_partial",
    SignUserEvent => "sign_user_event",
  });
  c.union("JobStep", tags, tag_of);
  let (tags, tag_of) = variants!(JobStepReply {
    RenewLease => "renew_lease",
    EcdhPartial => "ecdh_partial",
    SignUserEvent => "sign_user_event",
  });
  c.union("JobStepReply", tags, tag_of);
  let (tags, tag_of) = variants!(PushMessage {
    Job => "job",
    Enrollment => "enrollment",
    Revoked => "revoked",
  });
  c.union("PushMessage", tags, tag_of);
}

fn enums(c: &mut Checker) {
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

  // `null` parses as absent (serde's `Option`) but never round-trips, so
  // a fixture with `null` fails the round trip above; senders omit it.
  let with_null = r#"{"device_key":"1111111111111111111111111111111111111111111111111111111111111111","device_name":"x","invite_code":null}"#;
  let parsed: CreateAccountRequest = serde_json::from_str(with_null).unwrap();
  assert!(!serde_json::to_string(&parsed).unwrap().contains("null"));
}
