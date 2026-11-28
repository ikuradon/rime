//! Rime server.
//!
//! One binary will serve the HTTP API for the WebApp, handle NIP-46 requests,
//! send Web Push notifications and run a built-in relay that only accepts
//! kind 24133 events. The interfaces between its parts are in [`ports`], the
//! registration switch in [`config`] (see `docs/architecture.md`).

pub mod api;
mod auth;
pub mod config;
pub mod kms;
mod net;
pub mod nip46;
pub mod observability;
pub mod ports;
pub mod push;
pub mod relay;
pub mod store;

use std::{collections::BTreeSet, sync::Arc};

use axum::{Router, routing::get};
use tokio::sync::mpsc;

use crate::relay::{RelayConfig, RelayRequest, SignerKeys};

/// Builds the HTTP router with the default relay settings.
///
/// Serve the router with TCP peer connection metadata for WebSocket upgrades.
pub fn router() -> Router {
  health_routes().merge(relay::routes(
    RelayConfig::default(),
    Arc::new(BTreeSet::new()),
    None,
  ))
}

/// Builds the HTTP router with a local signer registry and optional NIP-46 inbox.
///
/// Serve it with `Router::into_make_service_with_connect_info::<SocketAddr>()`
/// so the relay can enforce the per-IP limits against the real TCP peer.
///
/// # Errors
///
/// Returns an error if the relay settings contain invalid limits.
pub fn router_with_relay(
  config: RelayConfig,
  signers: Arc<dyn SignerKeys>,
  requests: Option<mpsc::Sender<RelayRequest>>,
) -> anyhow::Result<Router> {
  config.validate()?;
  Ok(health_routes().merge(relay::routes(config, signers, requests)))
}

fn health_routes() -> Router {
  Router::new().route("/healthz", get(healthz))
}

async fn healthz() -> &'static str {
  "ok"
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use std::{collections::BTreeSet, sync::Arc};

  use axum::{
    body::Body,
    http::{Request, StatusCode},
  };
  use http_body_util::BodyExt;
  use tower::ServiceExt;

  use super::{RelayConfig, router, router_with_relay};

  #[test]
  fn router_rejects_undersized_replay_capacity_at_startup_without_an_inbox() {
    let config: RelayConfig =
      serde_json::from_str(r#"{"signer_requests_total_per_second":2048}"#).unwrap();
    let error = router_with_relay(config, Arc::new(BTreeSet::new()), None).unwrap_err();
    assert!(error.to_string().contains("must be at least 1355776"));
  }

  #[tokio::test]
  async fn healthz_returns_ok() {
    let response = router()
      .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
      .await
      .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"ok");
  }
}
