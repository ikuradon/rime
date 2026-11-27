//! Server configuration from the environment.
//!
//! Only the registration switch is defined here so far; the API worker adds
//! the rest (database, VAPID keys, public origin) next to it.

use rime_api::Registration;

/// Name of the environment variable that selects who may create accounts.
pub const REGISTRATION_ENV: &str = "REGISTRATION";

/// Job and permission-log protocol offered by the server.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum JobProtocol {
  /// API v1 for existing devices.
  #[default]
  Legacy,
  /// API v2 with shared approval and durable request ownership.
  Shared,
}

impl JobProtocol {
  pub(crate) const fn api_version(self) -> u32 {
    match self {
      Self::Legacy => rime_api::API_VERSION,
      Self::Shared => 2,
    }
  }

  /// Loads the deployment mode and the approval lifetime in seconds.
  ///
  /// # Errors
  /// Returns an error for unknown modes or lifetimes outside 120–3600.
  pub fn from_env() -> anyhow::Result<(Self, u64)> {
    fn optional(name: &str) -> anyhow::Result<Option<String>> {
      match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(error) => Err(anyhow::anyhow!("invalid {name}: {error}")),
      }
    }
    let protocol = optional("RIME_JOB_PROTOCOL")?;
    let protocol = match protocol.as_deref() {
      None | Some("legacy") => Self::Legacy,
      Some("shared") => Self::Shared,
      Some(_) => anyhow::bail!("RIME_JOB_PROTOCOL must be legacy or shared"),
    };
    let timeout = optional("RIME_JOB_APPROVAL_TIMEOUT_SECONDS")?;
    let seconds = match timeout.as_deref() {
      None => 300,
      Some(value) => value
        .parse::<u64>()
        .ok()
        .filter(|seconds| {
          value.bytes().all(|byte| byte.is_ascii_digit()) && (120..=3600).contains(seconds)
        })
        .ok_or_else(|| {
          anyhow::anyhow!("RIME_JOB_APPROVAL_TIMEOUT_SECONDS must be an integer from 120 to 3600")
        })?,
    };
    Ok((protocol, seconds))
  }
}

/// The value of `REGISTRATION` is not one of `invite`, `open`, `closed`.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("REGISTRATION must be invite, open or closed")]
pub struct BadRegistration;

/// Parses `REGISTRATION` (`None` when unset). Unset means `invite`: a
/// self-hosted server is not open to the world unless the operator says so.
///
/// # Errors
///
/// [`BadRegistration`] for any other value (also a different case or
/// surrounding spaces: a typo must not silently open or close the server).
pub fn registration(value: Option<&str>) -> Result<Registration, BadRegistration> {
  match value {
    None | Some("invite") => Ok(Registration::Invite),
    Some("open") => Ok(Registration::Open),
    Some("closed") => Ok(Registration::Closed),
    Some(_) => Err(BadRegistration),
  }
}

/// Whether `POST /v1/accounts` may go ahead under `mode`. `invite_ok` says
/// whether the request carries an invite code the store has just redeemed
/// (in the same transaction that creates the account). Adding a device to
/// an existing account is never subject to this.
pub const fn admits(mode: Registration, invite_ok: bool) -> bool {
  match mode {
    Registration::Open => true,
    Registration::Invite => invite_ok,
    Registration::Closed => false,
  }
}

#[cfg(test)]
mod tests {
  use rime_api::Registration;

  use super::{BadRegistration, admits, registration};

  #[test]
  fn registration_values() {
    assert_eq!(registration(None), Ok(Registration::Invite));
    assert_eq!(registration(Some("invite")), Ok(Registration::Invite));
    assert_eq!(registration(Some("open")), Ok(Registration::Open));
    assert_eq!(registration(Some("closed")), Ok(Registration::Closed));
    for bad in ["", "Open", " open", "yes", "invite,open"] {
      assert_eq!(registration(Some(bad)), Err(BadRegistration), "{bad:?}");
    }
  }

  #[test]
  fn admission() {
    assert!(admits(Registration::Open, false));
    assert!(admits(Registration::Invite, true));
    assert!(!admits(Registration::Invite, false));
    assert!(!admits(Registration::Closed, true));
  }
}
