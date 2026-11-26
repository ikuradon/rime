//! Entry point of the Rime server binary.

use std::{collections::BTreeSet, net::SocketAddr, path::PathBuf, sync::Arc};

use anyhow::Context as _;
use nostr::prelude::PublicKey;
use rime_server::relay::{RelayConfig, RelayPolicy};
use serde::Deserialize;
use tracing_subscriber::EnvFilter;

const DEFAULT_ADDR: &str = "127.0.0.1:8080";

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct FileConfig {
  relay: RelayConfig,
  signer_keys: BTreeSet<PublicKey>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
  tracing_subscriber::fmt()
    .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
    .init();

  let addr: SocketAddr = std::env::var("RIME_ADDR")
    .unwrap_or_else(|_| DEFAULT_ADDR.to_owned())
    .parse()
    .context("RIME_ADDR must be a socket address such as 127.0.0.1:8080")?;
  let config = load_config()?;
  if matches!(config.relay.policy, RelayPolicy::SignersOnly) && config.signer_keys.is_empty() {
    tracing::warn!("signers_only relay has an empty signer_keys list");
  }
  let router = rime_server::router_with_relay(config.relay, Arc::new(config.signer_keys), None)?;

  let listener = tokio::net::TcpListener::bind(addr)
    .await
    .with_context(|| format!("failed to bind {addr}"))?;
  let addr = listener
    .local_addr()
    .context("failed to read bound address")?;
  tracing::info!(%addr, "rime-server listening");

  axum::serve(
    listener,
    router.into_make_service_with_connect_info::<SocketAddr>(),
  )
  .with_graceful_shutdown(shutdown_signal())
  .await
  .context("server error")
}

fn load_config() -> anyhow::Result<FileConfig> {
  let Some(path) = std::env::var_os("RIME_RELAY_CONFIG") else {
    return Ok(FileConfig::default());
  };
  let path = PathBuf::from(path);
  let bytes = std::fs::read(&path).with_context(|| format!("failed to read {}", path.display()))?;
  serde_json::from_slice(&bytes)
    .with_context(|| format!("invalid relay configuration in {}", path.display()))
}

async fn shutdown_signal() {
  if let Err(error) = tokio::signal::ctrl_c().await {
    tracing::error!(%error, "failed to listen for ctrl-c");
  }
}
