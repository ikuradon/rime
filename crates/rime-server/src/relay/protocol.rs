use std::collections::{BTreeSet, HashMap, HashSet};

use nostr::prelude::{Event, EventId, Kind, PublicKey, Timestamp};
use serde::{Deserialize, Deserializer, de::Error as _};
use serde_json::{Value, json, value::RawValue};

pub(super) const KIND: Kind = Kind::NostrConnect;

pub(super) type IndexedTags<'a> = HashMap<&'a str, HashSet<&'a str>>;

pub(super) fn index_tags(event: &Event) -> IndexedTags<'_> {
  let mut index = IndexedTags::new();
  for tag in event.tags.iter() {
    if let [name, value, ..] = tag.as_slice()
      && matches!(name.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z'])
    {
      index.entry(name).or_default().insert(value);
    }
  }
  index
}

#[derive(Debug)]
pub(super) enum Command<'a> {
  Event(&'a RawValue),
  Req(String, &'a [&'a RawValue]),
  Close(String),
}

pub(super) fn command<'a>(parts: &'a [&'a RawValue]) -> Option<Command<'a>> {
  let (name, args) = parts.split_first()?;
  match (
    serde_json::from_str::<String>(name.get()).ok()?.as_str(),
    args,
  ) {
    ("EVENT", [event]) => Some(Command::Event(event)),
    ("REQ", [id, filters @ ..]) => {
      Some(Command::Req(serde_json::from_str(id.get()).ok()?, filters))
    }
    ("CLOSE", [id]) => {
      let id: String = serde_json::from_str(id.get()).ok()?;
      valid_subscription_id(&id).then_some(Command::Close(id))
    }
    _ => None,
  }
}

pub(super) fn valid_subscription_id(id: &str) -> bool {
  !id.is_empty() && id.chars().count() <= 64
}

#[derive(Deserialize)]
struct EventIdField {
  id: String,
}

#[derive(Deserialize)]
struct EventEncoding {
  pubkey: String,
  sig: String,
}

pub(super) fn event_id(raw: &RawValue) -> Option<String> {
  let EventIdField { id } = serde_json::from_str(raw.get()).ok()?;
  is_hex(&id, 64).then_some(id)
}

pub(super) fn verified_event(raw: &RawValue) -> Result<Event, &'static str> {
  let event = parse_event(raw)?;
  event
    .verify()
    .map_err(|_| "invalid: event ID or signature verification failed")?;
  Ok(event)
}

pub(super) fn parse_event(raw: &RawValue) -> Result<Event, &'static str> {
  let invalid = "invalid: malformed event";
  let encoding: EventEncoding = serde_json::from_str(raw.get()).map_err(|_| invalid)?;
  if !raw.get().starts_with('{') || !is_hex(&encoding.pubkey, 64) || !is_hex(&encoding.sig, 128) {
    return Err(invalid);
  }
  let event: Event = serde_json::from_str(raw.get()).map_err(|_| invalid)?;
  if event.kind != KIND {
    return Err("restricted: this relay accepts only kind 24133");
  }
  Ok(event)
}

pub(super) fn recipient(event: &Event) -> Option<PublicKey> {
  let mut tags = event
    .tags
    .iter()
    .filter(|tag| tag.as_slice().first().is_some_and(|name| name == "p"));
  let value = tags.next()?.as_slice().get(1)?;
  if tags.next().is_none() && is_hex(value, 64) {
    PublicKey::from_hex(value)
      .ok()
      .filter(|key| key.xonly().is_ok())
  } else {
    None
  }
}

fn is_hex(value: &str, length: usize) -> bool {
  value.len() == length
    && value
      .bytes()
      .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Debug, Deserialize)]
pub(super) struct Filter {
  ids: Option<BTreeSet<EventId>>,
  authors: Option<BTreeSet<PublicKey>>,
  #[serde(default, deserialize_with = "event_kinds")]
  kinds: Option<BTreeSet<Kind>>,
  since: Option<Timestamp>,
  until: Option<Timestamp>,
  // The relay has no initial results. The limit does not apply to live events.
  #[serde(rename = "limit")]
  _limit: Option<usize>,
  #[serde(flatten)]
  tags: HashMap<String, BTreeSet<String>>,
}

/// The largest kind a filter may name: 2^53 - 1, up to which a JSON number is exact in every client.
const MAX_FILTER_KIND: u64 = (1 << 53) - 1;

/// Keeps the kinds an event can have. A filter may also name larger ones, which match nothing: NDK
/// asks an idle relay for kind 99999 and leaves it unless the answer is EOSE.
fn event_kinds<'de, D: Deserializer<'de>>(raw: D) -> Result<Option<BTreeSet<Kind>>, D::Error> {
  let kinds = Vec::<u64>::deserialize(raw)?;
  if kinds.iter().any(|&kind| kind > MAX_FILTER_KIND) {
    return Err(D::Error::custom("kind out of range"));
  }
  let possible = kinds
    .into_iter()
    .filter_map(|kind| u16::try_from(kind).ok());
  Ok(Some(possible.map(Kind::from_u16).collect()))
}

impl Filter {
  pub(super) fn parse(raw: &RawValue) -> Result<Self, &'static str> {
    let invalid = "invalid: malformed NIP-01 filter";
    let fields: serde_json::Map<String, Value> =
      serde_json::from_str(raw.get()).map_err(|_| invalid)?;
    for (field, value) in &fields {
      match field.as_str() {
        "ids" | "authors" | "#e" | "#p" => {
          if !value.as_array().is_some_and(|values| {
            values
              .iter()
              .all(|value| value.as_str().is_some_and(|hex| is_hex(hex, 64)))
          }) {
            return Err(invalid);
          }
        }
        "kinds" | "since" | "until" | "limit" if !value.is_null() => {}
        tag if matches!(tag.as_bytes(), [b'#', b'a'..=b'z' | b'A'..=b'Z']) => {}
        _ => return Err("invalid: unsupported filter field"),
      }
    }
    serde_json::from_str(raw.get()).map_err(|_| invalid)
  }

  pub(super) fn matches(&self, event: &Event, indexed_tags: &IndexedTags<'_>) -> bool {
    self.ids.as_ref().is_none_or(|ids| ids.contains(&event.id))
      && self
        .authors
        .as_ref()
        .is_none_or(|authors| authors.contains(&event.pubkey))
      && self
        .kinds
        .as_ref()
        .is_none_or(|kinds| kinds.contains(&event.kind))
      && self.since.is_none_or(|since| since <= event.created_at)
      && self.until.is_none_or(|until| event.created_at <= until)
      && self.tags.iter().all(|(name, values)| {
        indexed_tags.get(&name[1..]).is_some_and(|actual| {
          if values.len() <= actual.len() {
            values.iter().any(|value| actual.contains(value.as_str()))
          } else {
            actual.iter().any(|value| values.contains(*value))
          }
        })
      })
  }
}

pub(super) fn rejected_event(raw: &RawValue, reason: &str) -> Value {
  event_id(raw).map_or_else(|| notice(reason), |id| json!(["OK", id, false, reason]))
}

pub(super) fn notice(reason: &str) -> Value {
  json!(["NOTICE", reason])
}
