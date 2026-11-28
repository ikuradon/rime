//! Rust NIP-46 client used by the Node integration suite.

use std::{
  env,
  io::{self, Write as _},
  time::Duration,
};

use anyhow::{Context as _, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::StreamExt as _;
use nostr_connect::client::NostrConnect;
use nostr_sdk::prelude::{
  AsyncGetPublicKey as _, AsyncNip04 as _, AsyncNip44 as _, AsyncSignEvent as _, Client,
  ClientNotification, EventBuilder, Filter, FinalizeEvent as _, FinalizeUnsignedEvent as _, Keys,
  Kind, NostrConnectEventBuilder, NostrConnectMessage, NostrConnectRequest, NostrConnectUri,
  PublicKey, RelayUrl, Tag, nip04, nip44,
};
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(120);

#[tokio::main]
async fn main() -> Result<()> {
  let mut args = env::args().skip(1);
  let case = args.next().context("missing test case")?;
  let input = args.next().context("missing URI or relay")?;
  let user = PublicKey::from_hex(&args.next().context("missing A public key")?)?;
  let keys = Keys::generate();
  if case == "outbound" {
    let expected = RelayUrl::parse(&args.next().context("missing expected relay")?)?;
    return rust_nostrconnect_uri(&input, expected, user, keys).await;
  }
  let uri = NostrConnectUri::parse(input)?;
  if case == "reconnect" {
    return rust_bunker_reconnect(uri, keys, user).await;
  }
  let signer = NostrConnect::new(uri, keys.clone(), WAIT, None)?;
  let bunker = signer.bunker_uri().await?;
  let signer_key = *bunker
    .remote_signer_public_key()
    .context("missing B public key")?;
  let relay = bunker.relays().first().context("missing bunker relay")?;
  match case.as_str() {
    "connect" => ensure!(signer.get_public_key_async().await? == user),
    "sign" => rust_sign_event_verify(&signer, user).await?,
    "nip04" => rust_nip04_round_trip(&signer, user).await?,
    "nip44" => rust_nip44_round_trip(&signer, user).await?,
    "ping" => ensure!(rpc(&keys, signer_key, relay, "ping").await? == "pong"),
    "switch-success" => {
      let result = rpc(&keys, signer_key, relay, "switch_relays").await?;
      let urls: Vec<RelayUrl> = serde_json::from_str(&result)?;
      let expected = RelayUrl::parse(&args.next().context("missing expected relay")?)?;
      ensure!(urls == std::slice::from_ref(&expected));
      ensure!(rpc(&keys, signer_key, &expected, "ping").await? == "pong");
    }
    "switch-failure" => {
      ensure!(rpc(&keys, signer_key, relay, "switch_relays").await? == "null");
      ensure!(rpc(&keys, signer_key, relay, "ping").await? == "pong");
    }
    "logout" => {
      ensure!(rpc(&keys, signer_key, relay, "logout").await? == "ack");
      let event = EventBuilder::new(Kind::TextNote, "after logout").finalize_unsigned(user);
      let error = signer
        .sign_event_async(event)
        .await
        .err()
        .context("logout allowed signing")?;
      ensure!(error.to_string().contains("not_connected"));
    }
    _ => anyhow::bail!("unknown Rust client test"),
  }
  signer.shutdown().await;
  Ok(())
}

async fn rust_bunker_reconnect(uri: NostrConnectUri, keys: Keys, user: PublicKey) -> Result<()> {
  let mut without_secret = uri.clone();
  let NostrConnectUri::Bunker { secret, .. } = &mut without_secret else {
    anyhow::bail!("expected a bunker URI");
  };
  ensure!(secret.take().is_some());
  // Recreate the client as on reload, retaining only its key and URI.
  for uri in [uri.clone(), uri, without_secret] {
    let signer = NostrConnect::new(uri, keys.clone(), WAIT, None)?;
    let result = signer.get_public_key_async().await;
    signer.shutdown().await;
    ensure!(result? == user);
  }
  Ok(())
}

async fn rust_sign_event_verify(signer: &NostrConnect, user: PublicKey) -> Result<()> {
  let draft = EventBuilder::new(Kind::TextNote, "rust-nostr signed").finalize_unsigned(user);
  let event = signer.sign_event_async(draft).await?;
  event.verify()?;
  ensure!(
    event.pubkey == user && event.kind == Kind::TextNote && event.content == "rust-nostr signed"
  );
  Ok(())
}

async fn rust_nip04_round_trip(signer: &NostrConnect, user: PublicKey) -> Result<()> {
  let peer = Keys::generate();
  let public_key = peer.public_key();
  let ciphertext = signer.nip04_encrypt_async(&public_key, "端末→相手").await?;
  ensure!(nip04::decrypt(peer.secret_key(), &user, ciphertext)? == "端末→相手");
  let ciphertext = nip04::encrypt(peer.secret_key(), &user, "相手→端末")?;
  ensure!(signer.nip04_decrypt_async(&public_key, &ciphertext).await? == "相手→端末");
  let single_block = nip04::encrypt(peer.secret_key(), &user, "x")?;
  let invalid_padding = change_iv(&single_block, 15, 0x0f)?;
  let invalid_utf8 = change_iv(&single_block, 0, b'x' ^ 0xff)?;
  let mut expected_error = None;
  for invalid in ["invalid", "AAAA?iv=AAAA", &invalid_padding, &invalid_utf8] {
    let error = signer
      .nip04_decrypt_async(&public_key, invalid)
      .await
      .err()
      .context("invalid NIP-04 ciphertext accepted")?;
    ensure!(error.to_string().contains("nip04_failed"));
    let display = error.to_string();
    let expected = expected_error.get_or_insert_with(|| display.clone());
    ensure!(display == *expected);
  }
  Ok(())
}

fn change_iv(encrypted: &str, index: usize, mask: u8) -> Result<String> {
  let (ciphertext, encoded) = encrypted.split_once("?iv=").context("missing NIP-04 IV")?;
  let mut iv = STANDARD.decode(encoded)?;
  *iv.get_mut(index).context("short NIP-04 IV")? ^= mask;
  Ok(format!("{ciphertext}?iv={}", STANDARD.encode(iv)))
}

async fn rust_nip44_round_trip(signer: &NostrConnect, user: PublicKey) -> Result<()> {
  let peer = Keys::generate();
  let public_key = peer.public_key();
  let ciphertext = signer.nip44_encrypt_async(&public_key, "端末→相手").await?;
  ensure!(nip44::decrypt(peer.secret_key(), &user, ciphertext)? == "端末→相手");
  let ciphertext = nip44::encrypt(peer.secret_key(), &user, "相手→端末", nip44::Version::V2)?;
  ensure!(signer.nip44_decrypt_async(&public_key, &ciphertext).await? == "相手→端末");
  Ok(())
}

async fn rust_nostrconnect_uri(
  relay: &str,
  expected: RelayUrl,
  user: PublicKey,
  keys: Keys,
) -> Result<()> {
  let relay = RelayUrl::parse(relay)?;
  let relays = [relay.clone()];
  let secret = Keys::generate().public_key().to_hex();
  let uri = NostrConnectUri::client_with_secret(keys.public_key(), relays, "rime-e2e", secret);
  writeln!(io::stdout(), "{uri}")?;
  let signer = NostrConnect::new(uri, keys.clone(), WAIT, None)?;
  let bunker = signer.bunker_uri().await?;
  let signer_key = *bunker
    .remote_signer_public_key()
    .context("missing B public key")?;
  // nostr-connect has no switch_relays API. Use the SDK RPC transport, then
  // bootstrap on only the returned relay with a client-originated connect.
  let response = rpc(&keys, signer_key, &relay, "switch_relays").await?;
  let relays: Vec<RelayUrl> = serde_json::from_str(&response)?;
  ensure!(relays == [expected]);
  signer.shutdown().await;
  let switched = NostrConnect::new(
    NostrConnectUri::Bunker {
      remote_signer_public_key: signer_key,
      relays,
      secret: None,
    },
    keys,
    WAIT,
    None,
  )?;
  let actual = switched.get_public_key_async().await;
  switched.shutdown().await;
  ensure!(actual? == user);
  Ok(())
}

async fn rpc(keys: &Keys, signer: PublicKey, relay: &RelayUrl, method: &str) -> Result<String> {
  let client = Client::default();
  client.add_relay(relay).await?;
  client.connect().await;
  let public_key = keys.public_key();
  let mut notifications = client.notifications();
  client
    .subscribe(
      Filter::new()
        .kind(Kind::NostrConnect)
        .pubkey(public_key)
        .limit(0),
    )
    .await?;
  let (request, id) = if method == "ping" {
    let message = NostrConnectMessage::request(&NostrConnectRequest::Ping);
    let id = message.id().to_owned();
    (
      NostrConnectEventBuilder::new(signer, message).finalize(keys)?,
      id,
    )
  } else {
    let id = Keys::generate().public_key().to_hex();
    let plaintext = json!({"method": method, "id": id, "params": []}).to_string();
    let content = nip44::encrypt(keys.secret_key(), &signer, plaintext, nip44::Version::V2)?;
    let request = EventBuilder::new(Kind::NostrConnect, content)
      .tag(Tag::public_key(signer))
      .finalize(keys)?;
    (request, id)
  };
  client.send_event(&request).await?;
  let result = tokio::time::timeout(WAIT, async {
    while let Some(notice) = notifications.next().await {
      if let ClientNotification::Event { event, .. } = notice
        && event.kind == Kind::NostrConnect
        && event.pubkey == signer
        && event
          .tags
          .iter()
          .any(|tag| tag == &Tag::public_key(public_key))
      {
        event.verify()?;
        let text = nip44::decrypt(keys.secret_key(), &signer, event.content.as_str())?;
        let response: Value = serde_json::from_str(&text)?;
        if response["id"] == id {
          return Ok(
            response["result"]
              .as_str()
              .context("missing RPC result")?
              .to_owned(),
          );
        }
      }
    }
    anyhow::bail!("client closed while waiting for RPC response")
  })
  .await?;
  client.shutdown().await;
  result
}
