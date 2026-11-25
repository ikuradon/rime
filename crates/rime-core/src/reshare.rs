//! Adding a device: build a new pair (D2, server) from an existing pair
//! (D1, server) without anyone assembling the full key, and without D1 or the
//! server learning D2's share.
//!
//! **REVIEW: this module is our own construction, not taken from a library.**
//! FROST's `refresh` keeps the participant set, and `repairable` puts the new
//! share on the *same* polynomial (so D1 and D2 together could rebuild the
//! key, and the server share would be shared between pairs). Neither fits.
//!
//! # Construction
//!
//! A pair is a degree-1 sharing `f(z) = x + c·z` with the device at `z = 1`
//! and the server at `z = 2`: `d = f(1)`, `s = f(2)`, `x = λ_D·d + λ_S·s` with
//! `λ_D = 2`, `λ_S = -1`. The new pair is `f'(z) = f(z) + r·z` for a random
//! `r` nobody knows alone, i.e. a proactive refresh with the zero-sharing
//! `g(z) = r·z`:
//!
//! ```text
//! d' = d + r          s' = s + 2r          (λ_D·d' + λ_S·s' = x)
//! r  = δ + ε          δ chosen by D1,  ε chosen by the server
//! ```
//!
//! Messages (all must travel over channels that are confidential and
//! authenticated end-to-end; the server relays only ciphertext):
//!
//! 1. D1 → D2: `u = d + δ` and the group key A.     ([`ForNewDevice`])
//! 2. D1 → server: `δ`.                             ([`ForServer`])
//! 3. server → D2: `ε` and `S' = s'·G`.             ([`ServerToNewDevice`])
//! 4. D2: `d' = u + ε`, checks `λ_D·d'·G + λ_S·S' = A`, sends `D' = d'·G`.
//! 5. server: checks `λ_D·D' + λ_S·s'·G = A`, then activates `s'`.
//!
//! Who knows what (honest-but-curious, no collusion):
//! - D1 knows `d, δ` but not `ε`, so `d' = d + δ + ε` is uniform to D1.
//! - The server knows `s, δ, ε` (so `r`) but not `d`, so `d'` is uniform to it.
//! - D2 learns `u = d + δ` (uniform, since `δ` is) and `ε`, i.e. only `d'`.
//!   D2 must not see `δ`, or it learns `d`.
//! - D1 and the server together know `x` anyway (they are a valid pair).
//!
//! The old pair stays valid until the server deletes `s` (revocation). `d`
//! with `s'` does not interpolate to `x` (it is off by `2r`), and `d` with
//! `d'` cannot be combined at all (same identifier, different polynomials).
//!
//! Tampering by D1 or the server makes a check in step 4 or 5 fail before
//! anything is activated. These checks prove the new pair is consistent with
//! A; they do not prove *who* cheated.

use k256::elliptic_curve::Field;
use k256::{ProjectivePoint, Scalar};
use rand_core::{CryptoRng, RngCore};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::point;
use crate::share::{KeyPurpose, PairShare, PublicKey, Role};

/// Factor `k` with `d' = d + r`, `s' = s + k·r`: `k = -λ_D / λ_S` (= 2).
fn server_factor() -> Result<Scalar> {
  let inv = Option::<Scalar>::from(point::lagrange(Role::Server).invert())
    .ok_or(Error::Reshare("lagrange coefficient is zero"))?;
  Ok(-point::lagrange(Role::Device) * inv)
}

/// D1 → D2 (secret, end-to-end encrypted to D2; the server must not see it).
pub struct ForNewDevice {
  purpose: KeyPurpose,
  group_key: PublicKey,
  blinded: Zeroizing<Scalar>,
}

/// D1 → server (secret, encrypted to the server; D2 must not see it).
pub struct ForServer {
  purpose: KeyPurpose,
  group_key: PublicKey,
  delta: Zeroizing<Scalar>,
}

/// Server → D2 (secret, end-to-end encrypted to D2; D1 must not see it).
pub struct ServerToNewDevice {
  purpose: KeyPurpose,
  group_key: PublicKey,
  epsilon: Zeroizing<Scalar>,
  server_share: ProjectivePoint,
}

/// The server's new share, not usable until [`server_activate`].
pub struct PendingServerShare {
  purpose: KeyPurpose,
  group_key: ProjectivePoint,
  secret: Zeroizing<Scalar>,
}

/// D2 → server (public): D2's verifying share.
#[derive(Clone, Copy, Debug)]
pub struct NewDeviceConfirmation {
  device_share: ProjectivePoint,
}

macro_rules! redacted_debug {
  ($($t:ty),*) => {$(
    impl std::fmt::Debug for $t {
      fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(concat!(stringify!($t), "(<redacted>)"))
      }
    }
  )*};
}
redacted_debug!(
  ForNewDevice,
  ForServer,
  ServerToNewDevice,
  PendingServerShare
);

/// Step 1-2, on D1.
///
/// # Errors
///
/// Fails unless `old` is a device share.
pub fn device_start<R: RngCore + CryptoRng>(
  old: &PairShare,
  rng: &mut R,
) -> Result<(ForNewDevice, ForServer)> {
  if old.role() != Role::Device {
    return Err(Error::WrongRole("reshare starts on the old device"));
  }
  let delta = Zeroizing::new(Scalar::random(&mut *rng));
  let blinded = Zeroizing::new(*old.secret_scalar()? + *delta);
  let group_key = old.public_key();
  Ok((
    ForNewDevice {
      purpose: old.purpose(),
      group_key,
      blinded,
    },
    ForServer {
      purpose: old.purpose(),
      group_key,
      delta,
    },
  ))
}

/// Step 3, on the server, with its share of the old pair.
///
/// # Errors
///
/// Fails unless `old` is a server share for the same key as the message.
pub fn server_step<R: RngCore + CryptoRng>(
  old: &PairShare,
  from_device: ForServer,
  rng: &mut R,
) -> Result<(PendingServerShare, ServerToNewDevice)> {
  if old.role() != Role::Server {
    return Err(Error::WrongRole("server step needs the server share"));
  }
  let ForServer {
    purpose,
    group_key,
    delta,
  } = from_device;
  if purpose != old.purpose() || group_key != old.public_key() {
    return Err(Error::PurposeMismatch);
  }
  let epsilon = Zeroizing::new(Scalar::random(&mut *rng));
  let r = Zeroizing::new(*delta + *epsilon);
  let secret = Zeroizing::new(*old.secret_scalar()? + server_factor()? * *r);
  let server_share = ProjectivePoint::GENERATOR * *secret;
  Ok((
    PendingServerShare {
      purpose: old.purpose(),
      group_key: old.group_point()?,
      secret,
    },
    ServerToNewDevice {
      purpose: old.purpose(),
      group_key: old.public_key(),
      epsilon,
      server_share,
    },
  ))
}

/// Step 4, on D2. `from_old` must come from D1 over an authenticated channel:
/// its group key is the one D2 trusts.
///
/// # Errors
///
/// Fails if the messages disagree or the new shares do not add up to the group
/// key.
pub fn new_device_finish(
  from_old: ForNewDevice,
  from_server: ServerToNewDevice,
) -> Result<(PairShare, NewDeviceConfirmation)> {
  let ForNewDevice {
    purpose,
    group_key,
    blinded,
  } = from_old;
  let ServerToNewDevice {
    purpose: server_purpose,
    group_key: server_key,
    epsilon,
    server_share,
  } = from_server;
  if purpose != server_purpose {
    return Err(Error::PurposeMismatch);
  }
  if group_key != server_key {
    return Err(Error::Reshare(
      "server and old device disagree on the group key",
    ));
  }
  let group = group_key.point()?;
  let secret = Zeroizing::new(*blinded + *epsilon);
  let device_share = ProjectivePoint::GENERATOR * *secret;
  check_sum(&device_share, &server_share, &group)?;
  let share = PairShare::from_parts(
    purpose,
    Role::Device,
    &secret,
    &device_share,
    &server_share,
    &group,
  )?;
  Ok((share, NewDeviceConfirmation { device_share }))
}

/// Step 5, on the server.
///
/// # Errors
///
/// Fails if the new shares do not add up to the group key.
pub fn server_activate(
  pending: PendingServerShare,
  confirmation: NewDeviceConfirmation,
) -> Result<PairShare> {
  let PendingServerShare {
    purpose,
    group_key,
    secret,
  } = pending;
  let device_share = confirmation.device_share;
  let server_share = ProjectivePoint::GENERATOR * *secret;
  check_sum(&device_share, &server_share, &group_key)?;
  PairShare::from_parts(
    purpose,
    Role::Server,
    &secret,
    &device_share,
    &server_share,
    &group_key,
  )
}

/// `λ_D·D' + λ_S·S' = A`.
fn check_sum(
  device: &ProjectivePoint,
  server: &ProjectivePoint,
  group: &ProjectivePoint,
) -> Result<()> {
  let sum = *device * point::lagrange(Role::Device) + *server * point::lagrange(Role::Server);
  if sum == *group {
    Ok(())
  } else {
    Err(Error::Reshare("new shares do not add up to the group key"))
  }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
impl ForNewDevice {
  pub(crate) fn blinded_for_tests(&self) -> Scalar {
    *self.blinded
  }
  pub(crate) fn copy_for_tests(&self) -> Self {
    Self {
      purpose: self.purpose,
      group_key: self.group_key,
      blinded: self.blinded.clone(),
    }
  }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
impl ForServer {
  pub(crate) fn delta_for_tests(&self) -> Scalar {
    *self.delta
  }
  pub(crate) fn clone_for_tests(&self) -> Self {
    Self {
      purpose: self.purpose,
      group_key: self.group_key,
      delta: self.delta.clone(),
    }
  }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
impl ServerToNewDevice {
  pub(crate) fn tamper_epsilon_for_tests(&mut self) {
    *self.epsilon += Scalar::ONE;
  }
}
