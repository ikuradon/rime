//! HTTP endpoints for discovery, accounts, enrollment, and devices.

mod audit;
mod cors;
mod enrollment;
mod error;
mod jobs;
mod pairings;
mod push_probe;
mod sessions;
mod sync;

use std::{net::SocketAddr, sync::Arc};

use anyhow::{Context as _, Result, ensure};
use axum::{
  Json, Router,
  body::{HttpBody as _, to_bytes},
  extract::{ConnectInfo, Request, State},
  http::{HeaderValue, Method, StatusCode, request::Parts},
  middleware::{self, Next},
  response::{IntoResponse as _, Response},
  routing::{any, get},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rime_api::{
  B64, CreateAccountRequest, ErrorCode, Registration, ServerInfo, auth::check_origin,
};
use url::Url;

use crate::{
  auth,
  config::JobProtocol,
  nip46::JobRelays,
  ports::PushSender,
  push::PushDestinations,
  relay::RelayConfig,
  store::{AccountInput, Clock, CreateLimits, Device, Id, Operation, Store, hash},
};

use self::error::Failure;

const MAX_BODY: usize = 64 * 1024;

/// Configuration and state shared by the v1 API routes.
#[derive(Clone)]
pub struct Api {
  store: Store,
  clock: Arc<dyn Clock>,
  origin: String,
  info: ServerInfo,
  limits: CreateLimits,
  page_origins: Vec<HeaderValue>,
  push_destinations: PushDestinations,
  push_sender: Option<Arc<dyn PushSender>>,
  notification_probe: bool,
  job_operations: jobs::JobOperations,
  job_relays: Option<Arc<JobRelays>>,
  pairing_sources: pairings::Sources,
}

impl std::fmt::Debug for Api {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Api").finish_non_exhaustive()
  }
}

impl Api {
  /// Validates the configured public origin and discovery values.
  /// # Errors
  /// The origin, VAPID key or relay URL is invalid.
  pub fn new(
    store: Store,
    clock: Arc<dyn Clock>,
    origin: String,
    registration: Registration,
    vapid_public_key: String,
    relay_url: String,
  ) -> Result<Self> {
    check_origin(&origin).map_err(|_| anyhow::anyhow!("invalid RIME_PUBLIC_ORIGIN"))?;
    let vapid = B64::try_from(vapid_public_key).context("invalid RIME_VAPID_PUBLIC_KEY")?;
    let bytes = URL_SAFE_NO_PAD
      .decode(vapid.as_str())
      .context("invalid RIME_VAPID_PUBLIC_KEY")?;
    ensure!(
      bytes.len() == 65 && bytes[0] == 4 && p256::PublicKey::from_sec1_bytes(&bytes).is_ok(),
      "RIME_VAPID_PUBLIC_KEY must encode an uncompressed P-256 public key"
    );
    let url = Url::parse(&relay_url).context("invalid RIME_RELAY_URL")?;
    let api_version = store.job_protocol().api_version();
    ensure!(
      url.scheme() == "wss"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none(),
      "RIME_RELAY_URL must be a wss URL"
    );
    Ok(Self {
      store,
      clock,
      origin,
      info: ServerInfo {
        api_version,
        rules_id: Some(rime_core::sync::current_sync_rules())
          .filter(|rule| rule.api_protocol == api_version)
          .map(|rule| rule.rules_id.clone()),
        server_version: env!("CARGO_PKG_VERSION").into(),
        registration,
        vapid_public_key: vapid,
        relay_url,
        server_time: 0,
      },
      page_origins: Vec::new(),
      push_destinations: PushDestinations::default(),
      push_sender: None,
      notification_probe: false,
      job_operations: jobs::JobOperations::default(),
      job_relays: None,
      pairing_sources: pairings::Sources::default(),
      limits: CreateLimits {
        total: 60,
        per_ip: 5,
      },
    })
  }

  /// Shares the supervised NIP-46 service's relay preparations and watches.
  #[must_use]
  pub fn with_job_relays(mut self, relays: Arc<JobRelays>) -> Self {
    self.job_relays = Some(relays);
    self
  }

  /// Uses the built-in relay's trusted proxy settings for SAS pairing limits.
  #[must_use]
  pub fn with_pairing_proxy_config(mut self, relay: &RelayConfig) -> Self {
    self.pairing_sources = pairings::Sources::from(relay);
    self
  }

  /// Configures subscription validation and outgoing best-effort enrollment pushes.
  #[must_use]
  pub fn with_push(
    mut self,
    destinations: PushDestinations,
    sender: Option<Arc<dyn PushSender>>,
  ) -> Self {
    self.push_destinations = destinations;
    self.push_sender = sender;
    self
  }

  /// Exposes the development-only test push scheduler when explicitly enabled.
  #[must_use]
  pub fn with_notification_probe(mut self, enabled: bool) -> Self {
    self.notification_probe = enabled;
    self
  }

  /// Allows API requests from the configured recovery-kit origin.
  ///
  /// # Errors
  /// The origin is not a canonical Rime origin.
  pub fn with_kit_origin(self, origin: &str) -> Result<Self> {
    self.with_page_origin(origin, "invalid RIME_KIT_ORIGIN")
  }

  /// Allows API requests from the WebApp when it is served from an origin of its own.
  ///
  /// # Errors
  /// The origin is not a canonical Rime origin.
  pub fn with_app_origin(self, origin: &str) -> Result<Self> {
    self.with_page_origin(origin, "invalid RIME_APP_ORIGIN")
  }

  fn with_page_origin(mut self, origin: &str, invalid: &'static str) -> Result<Self> {
    check_origin(origin).map_err(|_| anyhow::Error::msg(invalid))?;
    self.page_origins.push(origin.parse().context(invalid)?);
    Ok(self)
  }

  /// Adds v1 routes and the restore gate to the server router.
  pub fn attach(self, router: Router) -> Router {
    let page_origins: Arc<[HeaderValue]> = self.page_origins.clone().into();
    let router = router
      .merge(
        Router::new()
          .route("/v1", any(handle))
          .route("/v1/ready", get(ready).fallback(handle))
          .route("/v1/{*target}", any(handle))
          .route("/v1/", any(handle))
          .fallback(fallback)
          .with_state(self.clone()),
      )
      .layer(middleware::from_fn_with_state(
        (self.store, self.notification_probe),
        restore_gate,
      ))
      .layer(middleware::from_fn_with_state(
        Arc::new(pairings::Guard::new(self.pairing_sources)),
        pairings::guard,
      ));
    if page_origins.is_empty() {
      return router;
    }
    router.layer(middleware::from_fn_with_state(page_origins, cors::pages))
  }
}

async fn fallback(State(api): State<Api>, request: Request) -> Failure {
  let has_rime_auth = request
    .headers()
    .get(axum::http::header::AUTHORIZATION)
    .is_some_and(|header| {
      header
        .as_bytes()
        .starts_with(rime_api::auth::AUTH_SCHEME.as_bytes())
    });
  if has_rime_auth && auth::target(&api.origin, request.method(), request.uri()).is_err() {
    return ErrorCode::BadRequest.into();
  }
  ErrorCode::NotFound.into()
}

async fn restore_gate(
  State((store, notification_probe)): State<(Store, bool)>,
  request: Request,
  next: Next,
) -> Result<Response, Failure> {
  if !notification_probe && request.uri().path() == push_probe::PATH {
    return Err(ErrorCode::NotFound.into());
  }
  let public = match request.uri().path() {
    "/healthz" | "/v1/server" => request.method() == Method::GET,
    "/v1/ready" => matches!(*request.method(), Method::GET | Method::HEAD),
    _ => false,
  };
  if !public
    && store
      .run(|db| Ok(db.in_safe_mode()))
      .await
      .map_err(Failure::store)?
  {
    return Err(ErrorCode::Unavailable.into());
  }
  Ok(next.run(request).await)
}

async fn ready(State(api): State<Api>) -> Response {
  if api.store.ready() {
    StatusCode::NO_CONTENT.into_response()
  } else {
    error::not_ready()
  }
}

async fn handle(State(api): State<Api>, request: Request) -> Result<Response, Failure> {
  let (parts, body) = request.into_parts();
  let public = parts.method == Method::GET && parts.uri.path() == "/v1/server";
  let header = (!public).then(|| auth::parse(&parts.headers));
  let target = auth::target(&api.origin, &parts.method, &parts.uri)?;
  let pairing = pairings::path(target);
  let max_body = if pairing {
    pairings::MAX_BODY
  } else {
    MAX_BODY
  };
  if target == "/v1/outbound"
    || target == "/v1/sessions"
    || target.starts_with("/v1/sessions/")
    || target.starts_with("/v1/jobs/")
    || target.starts_with("/v1/sync/")
  {
    let mut versions = parts.headers.get_all("x-rime-protocol").iter();
    let matches_protocol = match (api.store.job_protocol(), versions.next(), versions.next()) {
      (JobProtocol::Legacy, None, None) => true,
      (JobProtocol::Legacy, Some(version), None) => version == "1",
      (JobProtocol::Shared, Some(version), None) => version == "2",
      _ => false,
    };
    if !matches_protocol {
      return Err(ErrorCode::Unavailable.into());
    }
  }
  if body.size_hint().lower() > max_body as u64 {
    return Err(ErrorCode::BadRequest.into());
  }
  let read_body = to_bytes(body, max_body);
  let body = if pairing {
    let deadline = tokio::time::Instant::now() + pairings::BODY_TIMEOUT;
    let result = tokio::time::timeout_at(deadline, read_body)
      .await
      .map_err(|_| ErrorCode::BadRequest)?;
    // timeout_at can return a ready body even when polled after its deadline.
    if tokio::time::Instant::now() >= deadline {
      return Err(ErrorCode::BadRequest.into());
    }
    result
  } else {
    read_body.await
  }
  .map_err(|_| ErrorCode::BadRequest)?;
  if matches!(parts.method, Method::GET | Method::DELETE) && !body.is_empty() {
    return Err(ErrorCode::BadRequest.into());
  }
  let now = api.clock.now();
  let Some(header) = header else {
    let mut info = api.info;
    info.server_time = now;
    return Ok(Json(info).into_response());
  };
  let header = header?;
  let key = auth::authenticate(
    &api.store,
    &header,
    &api.origin,
    parts.method.as_str(),
    target,
    &body,
    now,
  )
  .await?;
  if pairing {
    return pairings::handle(&api, key, header.ts, &parts, target, &body).await;
  }
  if target == push_probe::PATH {
    return push_probe::handle(&api, key, &parts.method, &body, now).await;
  }

  if parts.method == Method::POST && target == "/v1/accounts" {
    return create_account(&api, &parts, key, target, &body, now).await;
  }
  if parts.method == Method::GET
    && let Some(cursor) = target.strip_prefix("/v1/security-changes/after/")
  {
    return audit::page(&api, key, cursor.to_owned(), now).await;
  }
  if let Some(route) = enrollment::route(&parts.method, target, &body, &api.origin, header.ts)? {
    return enrollment::handle(&api, key, route).await;
  }
  if let Some(request) = sync::route(&parts.method, target, &body)? {
    return sync::handle(&api, key, request).await;
  }
  if let Some(request) = jobs::route(&parts.method, target)? {
    return jobs::handle(&api, key, request, &body).await;
  }
  if parts.method == Method::POST && target == "/v1/outbound" {
    return jobs::outbound(&api, key, &body).await;
  }
  if let Some(route) = sessions::route(&parts.method, target, &body)? {
    return sessions::handle(&api, key, route).await;
  }
  unmatched_route(&api, key, now).await
}

async fn unmatched_route(api: &Api, key: Id, now: u64) -> Result<Response, Failure> {
  let device = api
    .store
    .run(move |db| db.device(&key, now))
    .await
    .map_err(Failure::store)?;
  // Later routes must also check ownership, role, and operation-specific scopes on the writer.
  Err(
    match device {
      Device::Unknown => ErrorCode::Unauthorized,
      Device::Active => ErrorCode::NotFound,
      _ => ErrorCode::Forbidden,
    }
    .into(),
  )
}

async fn create_account(
  api: &Api,
  parts: &Parts,
  key: Id,
  target: &str,
  body: &[u8],
  now: u64,
) -> Result<Response, Failure> {
  let request: CreateAccountRequest =
    serde_json::from_slice(body).map_err(|_| ErrorCode::BadRequest)?;
  let ip = parts
    .extensions
    .get::<ConnectInfo<SocketAddr>>()
    .map(|peer| peer.0.ip().to_canonical());
  let input = AccountInput {
    key,
    now,
    ip,
    request,
    registration: api.info.registration,
    operation: Operation {
      method: parts.method.as_str().to_owned(),
      target: target.to_owned(),
      body_hash: hash(body),
    },
  };
  let limits = api.limits;
  api
    .store
    .run(move |db| db.create_account(&input, limits))
    .await
    .map_err(Failure::store)?
    .map(|response| Json(response).into_response())
    .map_err(Failure::from)
}
