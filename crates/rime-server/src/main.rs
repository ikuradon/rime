//! Entry point of the Rime server binary.

use std::{
  collections::BTreeSet, ffi::OsString, future::pending, io::Write as _, net::SocketAddr,
  path::PathBuf, sync::Arc,
};

use anyhow::{Context as _, bail};
use nostr::prelude::PublicKey;
use rime_server::{
  api::Api,
  config::{JobProtocol, REGISTRATION_ENV, registration},
  observability::{self, ErrorType},
  push::{self, PushDestinations, WebPush},
  relay::{RelayConfig, RelayPolicy},
  store::{Clock as _, LegacyJobsPending, Store, SystemClock},
};
use serde::Deserialize;
use tokio::{
  signal::unix::{SignalKind, signal},
  task::JoinHandle,
};
use tracing_subscriber::EnvFilter;

const KIT_ORIGIN_ENV: &str = "RIME_KIT_ORIGIN";
const APP_ORIGIN_ENV: &str = "RIME_APP_ORIGIN";
const DEFAULT_ADDR: &str = "127.0.0.1:8080";

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct FileConfig {
  relay: RelayConfig,
  signer_keys: BTreeSet<PublicKey>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
  let command: Vec<_> = std::env::args_os().skip(1).collect();
  if !command.is_empty() {
    tracing_subscriber::fmt()
      .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
      .with_writer(std::io::stderr)
      .init();
    return administer(&command).await;
  }
  let config = observability::Config::from_env()?;
  let scrub = config.scrubs_logs();
  let _observability = config.start().await?;
  let result = serve(scrub).await;
  if scrub && let Err(error) = &result {
    observability::report(ErrorType::Server);
    if let Some(pending) = error.downcast_ref::<LegacyJobsPending>() {
      bail!("{pending}");
    }
    bail!("{}", safe_server_failure(error));
  }
  result
}

fn safe_server_failure(error: &anyhow::Error) -> &'static str {
  if error.is::<rime_server::config::BadRegistration>() {
    return "REGISTRATION must be invite, open or closed";
  }
  match error.downcast_ref::<&'static str>().copied() {
    Some(
      message @ ("RIME_MASTER_KEY_FILE is required"
      | "data directory is already locked"
      | "master key is already in use"
      | "RIME_VAPID_PRIVATE_KEY_FILE is required"
      | "RIME_RELAY_PUBLIC must be 0 or 1"
      | "invalid RIME_KIT_ORIGIN"
      | "invalid RIME_APP_ORIGIN"),
    ) => message,
    Some("RIME_ADDR must be a socket address such as 127.0.0.1:8080") => {
      "RIME_ADDR must be a socket address"
    }
    _ => "rime-server failed",
  }
}

async fn serve(scrub: bool) -> anyhow::Result<()> {
  let registration = match std::env::var(REGISTRATION_ENV) {
    Ok(value) => registration(Some(&value))?,
    Err(std::env::VarError::NotPresent) => registration(None)?,
    Err(std::env::VarError::NotUnicode(_)) => bail!("invalid REGISTRATION"),
  };
  let addr: SocketAddr = std::env::var("RIME_ADDR")
    .unwrap_or_else(|_| DEFAULT_ADDR.to_owned())
    .parse()
    .context("RIME_ADDR must be a socket address such as 127.0.0.1:8080")?;
  let config = load_config()?;
  let job_protocol = JobProtocol::from_env()?;
  let (router, maintenance, delivery, mut nip46) = if api_configured() {
    if !config.signer_keys.is_empty() {
      tracing::warn!("API mode ignores signer_keys and watches signer keys from SQLite");
    }
    let origin = required("RIME_PUBLIC_ORIGIN")?;
    let vapid = required("RIME_VAPID_PUBLIC_KEY")?;
    let relay_url = required("RIME_RELAY_URL")?;
    let store = open_store(job_protocol)?;
    let clock = Arc::new(SystemClock);
    let destinations = PushDestinations::from_env()?;
    let notification_probe =
      std::env::var("RIME_NOTIFICATION_PROBE").is_ok_and(|value| value == "1");
    let app_origin = page_origin(APP_ORIGIN_ENV, "invalid RIME_APP_ORIGIN")?;
    let vapid_path = vapid_key_path()?;
    let push = WebPush::new(
      store.clone(),
      clock.clone(),
      &vapid_path,
      &vapid,
      &origin,
      app_origin.as_deref().unwrap_or(&origin),
      destinations.clone(),
    )?;
    let api = Api::new(
      store.clone(),
      clock.clone(),
      origin,
      registration,
      vapid,
      relay_url.clone(),
    )?
    .with_push(destinations, Some(Arc::new(push.clone())))
    .with_notification_probe(notification_probe)
    .with_pairing_proxy_config(&config.relay);
    let api = allow_pages(api, app_origin.as_deref())?;
    let (router, relays, nip46) = rime_server::nip46::start(
      store.clone(),
      clock.clone(),
      Arc::new(push.clone()),
      config.relay,
      relay_url,
    )
    .await?;
    let router = api.with_job_relays(relays).attach(router);
    let maintenance = tokio::spawn(async move { store.maintain_enrollments(clock).await });
    let delivery = tokio::spawn(async move { push.maintain(notification_probe).await });
    (router, Some(maintenance), Some(delivery), Some(nip46))
  } else {
    if matches!(config.relay.policy, RelayPolicy::SignersOnly) && config.signer_keys.is_empty() {
      tracing::warn!("signers_only relay has an empty signer_keys list");
    }
    let router = rime_server::router_with_relay(config.relay, Arc::new(config.signer_keys), None)?;
    (router, None, None, None)
  };

  let listener = tokio::net::TcpListener::bind(addr)
    .await
    .with_context(|| format!("failed to bind {addr}"))?;
  let addr = listener
    .local_addr()
    .context("failed to read bound address")?;
  if scrub {
    observability::server_listening(addr);
  } else {
    tracing::info!(%addr, "rime-server listening");
  }

  let server = axum::serve(
    listener,
    router.into_make_service_with_connect_info::<SocketAddr>(),
  )
  .with_graceful_shutdown(shutdown_signal());
  let result = tokio::select! {
    result = server => result.context("server error"),
    result = wait_for_nip46(nip46.as_mut(), scrub) => result,
  };
  if let Some(maintenance) = maintenance {
    maintenance.abort();
  }
  if let Some(delivery) = delivery {
    delivery.abort();
  }
  if let Some(nip46) = nip46 {
    nip46.abort();
  }
  result
}

async fn wait_for_nip46(task: Option<&mut JoinHandle<()>>, scrub: bool) -> anyhow::Result<()> {
  let Some(task) = task else {
    return pending().await;
  };
  let reason = match task.await {
    Ok(()) => "completed",
    Err(error) if error.is_panic() => "panicked",
    Err(_) => "cancelled",
  };
  if !scrub {
    tracing::error!(reason, "NIP-46 service stopped; exiting rime-server");
  }
  bail!("NIP-46 service stopped ({reason})");
}

fn api_configured() -> bool {
  [
    "RIME_MASTER_KEY_FILE",
    "RIME_DATA_DIR",
    "RIME_PUBLIC_ORIGIN",
    KIT_ORIGIN_ENV,
    APP_ORIGIN_ENV,
    "RIME_VAPID_PUBLIC_KEY",
    "RIME_VAPID_PRIVATE_KEY_FILE",
    "RIME_RELAY_URL",
    REGISTRATION_ENV,
  ]
  .into_iter()
  .any(|name| std::env::var_os(name).is_some())
}

/// An origin whose pages may call the API. A value that is not Unicode fails like any other wrong value.
fn page_origin(name: &str, invalid: &'static str) -> anyhow::Result<Option<String>> {
  match std::env::var(name) {
    Ok(value) => Ok(Some(value)),
    Err(std::env::VarError::NotPresent) => Ok(None),
    Err(std::env::VarError::NotUnicode(_)) => Err(anyhow::Error::msg(invalid)),
  }
}

fn allow_pages(mut api: Api, app: Option<&str>) -> anyhow::Result<Api> {
  if let Some(kit) = page_origin(KIT_ORIGIN_ENV, "invalid RIME_KIT_ORIGIN")? {
    api = api.with_kit_origin(&kit)?;
  }
  if let Some(app) = app {
    api = api.with_app_origin(app)?;
  }
  Ok(api)
}

fn required(name: &str) -> anyhow::Result<String> {
  std::env::var(name)
    .ok()
    .filter(|s| !s.is_empty())
    .with_context(|| format!("{name} is required"))
}

fn vapid_key_path() -> anyhow::Result<PathBuf> {
  std::env::var_os("RIME_VAPID_PRIVATE_KEY_FILE")
    .filter(|value| !value.is_empty())
    .map(PathBuf::from)
    .context("RIME_VAPID_PRIVATE_KEY_FILE is required")
}

fn open_store((protocol, timeout): (JobProtocol, u64)) -> anyhow::Result<Store> {
  let directory =
    std::env::var_os("RIME_DATA_DIR").map_or_else(|| PathBuf::from("rime-data"), PathBuf::from);
  let key = std::env::var_os("RIME_MASTER_KEY_FILE").context("RIME_MASTER_KEY_FILE is required")?;
  Store::open_with_job_protocol(&directory, &PathBuf::from(key), protocol, timeout)
}

async fn administer(command: &[OsString]) -> anyhow::Result<()> {
  let clock = SystemClock;
  let job_protocol = JobProtocol::from_env()?;
  let message = match command {
    [verb, action] if verb == "invite" && action == "create" => {
      open_store(job_protocol)?
        .create_invite(clock.now() + 24 * 60 * 60)
        .await?
    }
    [verb, path] if verb == "backup" => {
      open_store(job_protocol)?
        .backup(PathBuf::from(path), clock.now())
        .await?;
      "Backup saved. Retain for 30 days.".into()
    }
    [verb, action] if verb == "restore" && action == "confirm" => {
      if open_store(job_protocol)?.confirm_restore().await? {
        "Restore confirmed. Any unresolved operations and isolated scopes remain closed.".into()
      } else {
        "No restore to confirm.".into()
      }
    }
    [verb, action, account] if verb == "restore" && action == "sync" => {
      let account = account.to_str().context("account ID must be hex")?;
      let account = rime_api::Hex32::try_from(account.to_owned())?;
      if open_store(job_protocol)?
        .recover_sync_log(account.to_bytes())
        .await?
      {
        "Permission log verified. Restore isolation released.".into()
      } else {
        "Permission log has no isolation to release.".into()
      }
    }
    [verb, action] if verb == "repair" && action == "status" => {
      open_store(job_protocol)?.repair_status().await?
    }
    [verb, action, account] if verb == "repair" && action == "release" => {
      let account = account.to_str().context("account ID must be hex")?;
      let account = rime_api::Hex32::try_from(account.to_owned())?;
      if open_store(job_protocol)?
        .release_repair(account.to_bytes())
        .await?
      {
        "Repair publication reconciled during startup. No release needed.".into()
      } else {
        "Repair publication verified and reconciled.".into()
      }
    }
    [verb, action] if verb == "vapid" && action == "generate" => {
      push::generate(&vapid_key_path()?)?
    }
    [verb, action] if verb == "keys" && action == "rotate" => {
      open_store(job_protocol)?
        .rotate_keys(Arc::new(clock))
        .await?;
      "Key rotation complete. Older keys overlap for 30 days.".into()
    }
    [verb, action] if verb == "keys" && action == "retire" => {
      let retired = open_store(job_protocol)?.retire_keys(clock.now()).await?;
      format!("Retired {retired} key version(s).")
    }
    _ => bail!(
      "usage: rime-server [invite create | backup PATH | restore confirm | restore sync ACCOUNT | repair status | repair release ACCOUNT | keys rotate | keys retire | vapid generate]"
    ),
  };
  writeln!(std::io::stdout().lock(), "{message}")?;
  Ok(())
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

/// Waits for SIGINT, or for SIGTERM, which service managers send.
async fn shutdown_signal() {
  let result = match signal(SignalKind::terminate()) {
    Ok(mut terminate) => tokio::select! {
      result = tokio::signal::ctrl_c() => result,
      _ = terminate.recv() => Ok(()),
    },
    Err(error) => Err(error),
  };
  if let Err(error) = result {
    tracing::error!(%error, "failed to listen for a stop signal");
  }
}

#[cfg(test)]
mod tests {
  use super::wait_for_nip46;

  #[tokio::test]
  async fn nip46_task_exit_is_a_server_error() {
    let mut finished = tokio::spawn(async {});
    let mut cancelled = tokio::spawn(std::future::pending::<()>());
    cancelled.abort();
    for (task, reason) in [(&mut finished, "completed"), (&mut cancelled, "cancelled")] {
      let result = wait_for_nip46(Some(task), false).await;
      assert_eq!(
        result.err().map(|error| error.to_string()),
        Some(format!("NIP-46 service stopped ({reason})")),
      );
    }
  }
}
