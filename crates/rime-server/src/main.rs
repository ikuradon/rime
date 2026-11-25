//! Entry point of the Rime server binary.

use std::net::SocketAddr;

use anyhow::Context as _;
use tracing_subscriber::EnvFilter;

const DEFAULT_ADDR: &str = "127.0.0.1:8080";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
  tracing_subscriber::fmt()
    .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
    .init();

  let addr: SocketAddr = std::env::var("RIME_ADDR")
    .unwrap_or_else(|_| DEFAULT_ADDR.to_owned())
    .parse()
    .context("RIME_ADDR must be a socket address such as 127.0.0.1:8080")?;

  let listener = tokio::net::TcpListener::bind(addr)
    .await
    .with_context(|| format!("failed to bind {addr}"))?;
  tracing::info!(%addr, "rime-server listening");

  axum::serve(listener, rime_server::router())
    .with_graceful_shutdown(shutdown_signal())
    .await
    .context("server error")
}

async fn shutdown_signal() {
  if let Err(error) = tokio::signal::ctrl_c().await {
    tracing::error!(%error, "failed to listen for ctrl-c");
  }
}
