//! Rime server.
//!
//! One binary will serve the HTTP API for the WebApp, handle NIP-46 requests,
//! send Web Push notifications and run a built-in relay that only accepts
//! kind 24133 events. For now it only exposes `/healthz`; the interfaces
//! between its parts are in [`ports`], the registration switch in
//! [`config`] (see `docs/architecture.md`).

pub mod config;
pub mod ports;

use axum::{Router, routing::get};

/// Builds the HTTP router.
pub fn router() -> Router {
  Router::new().route("/healthz", get(healthz))
}

async fn healthz() -> &'static str {
  "ok"
}

#[cfg(test)]
mod tests {
  use axum::{
    body::Body,
    http::{Request, StatusCode},
  };
  use http_body_util::BodyExt;
  use tower::ServiceExt;

  use super::router;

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
