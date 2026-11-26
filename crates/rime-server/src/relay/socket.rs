use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde_json::{Value, json, value::RawValue};
use tokio::time::{Instant, sleep_until, timeout};

use super::{
  Relay,
  connections::{Connection, Delivery, SocketQueues},
  protocol::{self, Command},
  warn_overload,
};

const RATE_LIMITED: &str = "rate-limited: too many messages";

struct Session {
  last_received: Instant,
  has_command: bool,
  rate: MessageRate,
}

struct MessageRate {
  last_message: Instant,
  tokens: f64,
  capacity: f64,
  exceeded: bool,
}

impl MessageRate {
  fn allow(&mut self, now: Instant) -> bool {
    self.tokens =
      (self.tokens + (now - self.last_message).as_secs_f64() * self.capacity).min(self.capacity);
    self.last_message = now;
    self.exceeded = self.tokens < 1.0;
    if !self.exceeded {
      self.tokens -= 1.0;
    }
    !self.exceeded
  }
}

impl Session {
  fn text_reply(
    &mut self,
    relay: &Relay,
    connection: &Connection,
    text: &str,
    allowed: bool,
  ) -> Option<Value> {
    let parts: Vec<&RawValue> = serde_json::from_str(text).unwrap_or_default();
    match (protocol::command(&parts), allowed) {
      (Some(Command::Event(raw)), true) => {
        let reply = relay.publish(connection.source, raw);
        self.has_command |= reply[2].as_bool() == Some(true);
        Some(reply)
      }
      (Some(Command::Req(id, filters)), true) => {
        let reply = connection.subscribe(&relay.config, id, filters);
        self.has_command |= reply[0] == "EOSE";
        Some(reply)
      }
      (Some(Command::Close(id)), true) => {
        connection.unsubscribe(&id);
        None
      }
      (Some(Command::Event(raw)), false) => Some(protocol::rejected_event(raw, RATE_LIMITED)),
      (Some(Command::Req(id, _)), false) => {
        connection.unsubscribe(&id);
        Some(json!(["CLOSED", id, RATE_LIMITED]))
      }
      (_, false) => Some(protocol::notice(RATE_LIMITED)),
      (None, true) => Some(protocol::notice("invalid: expected EVENT, REQ or CLOSE")),
    }
  }
}

pub(super) async fn serve(
  mut socket: WebSocket,
  relay: &Relay,
  connection: Connection,
  mut queues: SocketQueues,
) {
  let now = Instant::now();
  let capacity = f64::from(relay.config.messages_per_second);
  let mut session = Session {
    last_received: now,
    has_command: false,
    rate: MessageRate {
      last_message: now,
      tokens: capacity,
      capacity,
      exceeded: false,
    },
  };
  let idle = relay.config.idle_timeout();
  let handshake_deadline =
    now + Duration::from_secs(u64::from(relay.config.initial_command_timeout_seconds));
  let ping_interval = (idle / 3).min(Duration::from_secs(30));
  let mut next_ping = now + ping_interval;
  let mut ping_number = 0_u64;
  let mut outstanding_ping = None;

  let overloaded = loop {
    let mut deadline = session.last_received + idle;
    if !session.has_command {
      deadline = deadline.min(handshake_deadline);
    }
    tokio::select! {
      _ = &mut queues.overloaded => break true,
      () = sleep_until(deadline) => break false,
      () = sleep_until(next_ping) => {
        next_ping = Instant::now() + ping_interval;
        if outstanding_ping.is_none() {
          ping_number += 1;
          let payload = ping_number.to_be_bytes();
          outstanding_ping = Some(payload);
          if !send(&mut socket, relay, Message::Ping(payload.to_vec().into())).await {
            return;
          }
        }
      }
      incoming = socket.recv() => {
        let Some(Ok(message)) = incoming else { return };
        if matches!(message, Message::Close(_)) {
          break false;
        }
        let now = Instant::now();
        if let Message::Pong(bytes) = &message
          && outstanding_ping.is_some_and(|payload| bytes.as_ref() == payload)
        {
          outstanding_ping = None;
          session.last_received = now;
          continue;
        }

        let exceeded_before = session.rate.exceeded;
        let allowed = session.rate.allow(now);
        if allowed {
          session.last_received = now;
        }
        let reply = match message {
          Message::Text(text) => session.text_reply(relay, &connection, text.as_str(), allowed),
          _ if !allowed => Some(protocol::notice(RATE_LIMITED)),
          Message::Binary(_) => Some(protocol::notice("invalid: use WebSocket text messages")),
          Message::Close(_) | Message::Ping(_) | Message::Pong(_) => None,
        };
        if let Some(reply) = reply && !send(&mut socket, relay, text(&reply)).await {
          return;
        }
        if exceeded_before && !allowed {
          warn_overload(&relay.rate_disconnects, "relay disconnected a rate-limited client");
          break false;
        }
      }
      delivery = queues.events.recv() => {
        let Some(delivery) = delivery else { break false };
        if !send_delivery(&mut socket, relay, delivery).await {
          return;
        }
      }
    }
  };

  let _ = timeout(relay.config.write_timeout(), async {
    if overloaded {
      for id in connection.subscription_ids() {
        let closed = json!(["CLOSED", id, "error: subscriber fell behind"]);
        socket.send(text(&closed)).await?;
      }
    }
    socket.send(Message::Close(None)).await
  })
  .await;
}

fn text(value: &Value) -> Message {
  Message::Text(value.to_string().into())
}

async fn send(socket: &mut WebSocket, relay: &Relay, message: Message) -> bool {
  timeout(relay.config.write_timeout(), socket.send(message))
    .await
    .is_ok_and(|result| result.is_ok())
}

async fn send_delivery(socket: &mut WebSocket, relay: &Relay, delivery: Delivery) -> bool {
  timeout(relay.config.write_timeout(), async {
    for id in delivery
      .subscriptions
      .iter()
      .filter_map(std::sync::Weak::upgrade)
    {
      socket
        .send(text(&json!(["EVENT", &*id, &*delivery.event])))
        .await?;
    }
    Ok::<(), axum::Error>(())
  })
  .await
  .is_ok_and(|result| result.is_ok())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
  use std::{collections::BTreeSet, net::SocketAddr, sync::Arc};

  use futures_util::{SinkExt as _, StreamExt as _};
  use nostr::prelude::{EventBuilder, FinalizeEvent as _, Keys, Kind};
  use tokio::net::TcpListener;
  use tokio_tungstenite::{connect_async, tungstenite::Message as ClientMessage};

  use crate::relay::RelayConfig;

  use super::*;

  #[tokio::test]
  async fn full_socket_queue_sends_closed_and_disconnects() {
    let config = RelayConfig {
      max_pending_events: 1,
      ..RelayConfig::default()
    };
    let relay = Arc::new(Relay::new(config, Arc::new(BTreeSet::new()), None));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/relay", listener.local_addr().unwrap());
    let service = Arc::clone(&relay)
      .router()
      .into_make_service_with_connect_info::<SocketAddr>();
    let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let deadline = Duration::from_secs(5);
    let (mut client, _) = timeout(deadline, connect_async(url))
      .await
      .unwrap()
      .unwrap();
    client
      .send(ClientMessage::text(r#"["REQ","s",{}]"#))
      .await
      .unwrap();
    let eose = timeout(deadline, client.next())
      .await
      .unwrap()
      .unwrap()
      .unwrap();
    assert_eq!(eose.into_text().unwrap(), r#"["EOSE","s"]"#);

    let event = Arc::new(
      EventBuilder::new(Kind::NostrConnect, "live")
        .finalize(&Keys::generate())
        .unwrap(),
    );
    // The current-thread executor cannot drain the first delivery between these sends.
    relay.connections.forward(&event);
    relay.connections.forward(&event);

    let mut reply = timeout(deadline, client.next())
      .await
      .unwrap()
      .unwrap()
      .unwrap();
    if reply.to_text().unwrap().starts_with(r#"["EVENT","#) {
      reply = timeout(deadline, client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    }
    assert_eq!(
      reply.into_text().unwrap(),
      r#"["CLOSED","s","error: subscriber fell behind"]"#
    );
    assert!(matches!(
      timeout(deadline, client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap(),
      ClientMessage::Close(_)
    ));
    server.abort();
  }
}
