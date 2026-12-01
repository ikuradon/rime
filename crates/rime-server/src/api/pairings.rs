use std::{
  net::{IpAddr, Ipv4Addr, SocketAddr},
  sync::{Arc, Mutex},
  time::Duration,
};

use axum::{
  Json,
  extract::{ConnectInfo, Request, State},
  http::{HeaderValue, Method, StatusCode, header::CACHE_CONTROL, request::Parts},
  middleware::Next,
  response::{IntoResponse as _, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ipnet::IpNet;
use rime_api::{ErrorCode, Hex, Hex32, PairingKind, PairingMessage};
use rime_core::sas::{SasKind, SasMessage};
use tokio::time::Instant;

use super::{Api, Failure};
use crate::{
  relay::{ForwardedHeader, RelayConfig, source},
  store::{
    CreateLimits, CreationRate, Id,
    pairings::{PairingAction, source_group},
  },
};

pub(super) const MAX_BODY: usize = 1024;
pub(super) const BODY_TIMEOUT: Duration = Duration::from_secs(10);
const CREATE_LIMIT: CreateLimits = CreateLimits {
  total: 120,
  per_ip: 10,
};
const MESSAGE_LIMIT: CreateLimits = CreateLimits {
  total: 1800,
  per_ip: 180,
};

#[derive(Default)]
struct Rate {
  epoch: Option<Instant>,
  create: CreationRate,
  messages: CreationRate,
}

#[derive(Clone, Default)]
pub(super) struct Sources {
  trusted_proxies: Vec<IpNet>,
  forwarded_header: ForwardedHeader,
}

impl From<&RelayConfig> for Sources {
  fn from(config: &RelayConfig) -> Self {
    let mut trusted_proxies = config.trusted_proxies.clone();
    source::prepare_trusted_proxies(&mut trusted_proxies);
    Self {
      trusted_proxies,
      forwarded_header: config.forwarded_header,
    }
  }
}

pub(super) struct Guard {
  sources: Sources,
  rate: Mutex<Rate>,
}

impl Guard {
  pub(super) fn new(sources: Sources) -> Self {
    Self {
      sources,
      rate: Mutex::default(),
    }
  }
}

#[derive(Clone, Copy)]
struct SourceGroup(IpAddr);

pub(super) fn path(target: &str) -> bool {
  target == "/v1/pairings" || target.starts_with("/v1/pairings/")
}

pub(super) async fn guard(
  State(guard): State<Arc<Guard>>,
  mut request: Request,
  next: Next,
) -> Response {
  if !path(request.uri().path()) {
    return next.run(request).await;
  }
  let group = request
    .extensions()
    .get::<ConnectInfo<SocketAddr>>()
    .map_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED), |peer| {
      source_group(source::client_ip(
        peer.0.ip(),
        request.headers(),
        guard.sources.forwarded_header,
        &guard.sources.trusted_proxies,
      ))
    });
  let admitted = guard
    .rate
    .lock()
    .map_err(|_| Failure::from(ErrorCode::Unavailable))
    .and_then(|mut rate| {
      let now = rate
        .epoch
        .get_or_insert_with(Instant::now)
        .elapsed()
        .as_secs();
      let (bucket, limit) = if request.method() == Method::PUT {
        (&mut rate.create, CREATE_LIMIT)
      } else {
        (&mut rate.messages, MESSAGE_LIMIT)
      };
      bucket
        .admit(group, now, limit)
        .map_err(|delay| (ErrorCode::RateLimited, Some(delay)).into())
    });
  let mut response = match admitted {
    Ok(()) => {
      request.extensions_mut().insert(SourceGroup(group));
      next.run(request).await
    }
    Err(error) => error.into_response(),
  };
  response
    .headers_mut()
    .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
  response
}

pub(super) async fn handle(
  api: &Api,
  key: Id,
  signed_at: u64,
  parts: &Parts,
  target: &str,
  body: &[u8],
) -> Result<Response, Failure> {
  let segments: Vec<_> = target.split('/').collect();
  let (raw, action) = match (&parts.method, segments.as_slice()) {
    (&Method::PUT, ["", "v1", "pairings", sid]) => (*sid, Method::PUT),
    (&Method::GET, ["", "v1", "pairings", sid, "messages"]) => (*sid, Method::GET),
    (&Method::POST, ["", "v1", "pairings", sid, "messages"]) => (*sid, Method::POST),
    _ => return Err(ErrorCode::NotFound.into()),
  };
  let sid = Hex::<16>::try_from(raw.to_owned())
    .map_err(|_| ErrorCode::BadRequest)?
    .to_bytes();
  let action = if action == Method::GET {
    PairingAction::Read
  } else {
    let message: PairingMessage =
      serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)?;
    if (action == Method::PUT) != (message.kind == PairingKind::Commit2) {
      return Err(ErrorCode::BadRequest.into());
    }
    check_message(sid, key, &message)?;
    if action == Method::PUT {
      let source = parts
        .extensions
        .get::<SourceGroup>()
        .ok_or(ErrorCode::Unavailable)?;
      PairingAction::Create(message, source.0)
    } else {
      PairingAction::Append(message)
    }
  };
  let clock = api.clock.clone();
  let result = api
    .store
    .run(move |db| db.pairing(sid, key, signed_at, clock.now(), action))
    .await
    .map_err(Failure::store)?;
  Ok(match result {
    Some(messages) => Json(messages).into_response(),
    None => StatusCode::NO_CONTENT.into_response(),
  })
}

fn check_message(sid: [u8; 16], key: Id, message: &PairingMessage) -> Result<(), Failure> {
  use PairingKind::{Cancel, Commit1, Commit2, Confirm1, Confirm2, Open1, Open2};
  let kind = match message.kind {
    Commit1 => SasKind::Commit1,
    Commit2 => SasKind::Commit2,
    Open1 => SasKind::Open1,
    Open2 => SasKind::Open2,
    Confirm1 => SasKind::Confirm1,
    Confirm2 => SasKind::Confirm2,
    Cancel => SasKind::Cancel,
  };
  let value = URL_SAFE_NO_PAD
    .decode(&message.value)
    .map_err(|_| ErrorCode::BadRequest)?;
  SasMessage::from_parts(sid, kind, &value).map_err(|_| ErrorCode::BadRequest)?;
  // The relay checks the framing and binds the opening's role and public K
  // to its HTTP signer. Cryptographic validation belongs to the devices.
  let prefix: &[u8] = match message.kind {
    Open1 => b"\0\0\0\x02D1\0\0\0\x20",
    Open2 => b"\0\0\0\x02D2\0\0\0\x20",
    _ => return Ok(()),
  };
  let opening = value.strip_prefix(prefix).ok_or(ErrorCode::BadRequest)?;
  let opening = opening.strip_prefix(&key).ok_or(ErrorCode::Forbidden)?;
  // After K come the length-prefixed E and nonce, both 32 bytes.
  if opening[..4] != 32_u32.to_be_bytes() || opening[36..40] != 32_u32.to_be_bytes() {
    return Err(ErrorCode::BadRequest.into());
  }
  if kind == SasKind::Open1 {
    let account = opening[72..]
      .strip_prefix(&64_u32.to_be_bytes())
      .ok_or(ErrorCode::BadRequest)?;
    let account = std::str::from_utf8(account).map_err(|_| ErrorCode::BadRequest)?;
    Hex32::try_from(account.to_owned()).map_err(|_| ErrorCode::BadRequest)?;
  }
  Ok(())
}
