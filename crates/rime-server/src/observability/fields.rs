//! The part of a log event that may leave the process when logs are scrubbed.

use std::fmt::Write as _;

use serde_json::{Map, Value};
use tracing::field::{Field, Visit};

/// Names of the fields that are shown. Everything else stays hidden, also a field added later.
///
/// `cidr` is an address and `error` is free text, so neither is here.
const SHOWN: &[&str] = &[
  "category",
  "count",
  "device",
  "dropped",
  "expired_deliveries",
  "failures",
  "intent",
  "job_id",
  "job_ids",
  "kind",
  "reason",
  "seconds",
  "sqlite_code",
  "sqlite_extended_code",
  "status",
  "total",
];
/// Longer words may be keys. The longest word in a message is a fixed event name.
const MAX_WORD: usize = 32;
const MAX_TEXT: usize = 160;
const MAX_IDS: usize = 20;

/// The message and the shown fields of one event.
#[derive(Default)]
pub(super) struct Shown {
  pub(super) message: Option<String>,
  pub(super) fields: Map<String, Value>,
}

impl Shown {
  pub(super) fn of(event: &tracing::Event<'_>) -> Self {
    let mut shown = Self::default();
    event.record(&mut shown);
    shown
  }

  /// The fields as in the text log: ` name=value` for each.
  pub(super) fn text(&self) -> String {
    self
      .fields
      .iter()
      .fold(String::new(), |mut text, (name, value)| {
        let _ = write!(text, " {name}={value}");
        text
      })
  }

  fn insert(&mut self, field: &Field, value: impl FnOnce() -> Option<Value>) {
    if SHOWN.contains(&field.name())
      && let Some(value) = value()
    {
      self.fields.insert(field.name().into(), value);
    }
  }
}

impl Visit for Shown {
  fn record_u64(&mut self, field: &Field, value: u64) {
    self.insert(field, || Some(value.into()));
  }

  fn record_i64(&mut self, field: &Field, value: i64) {
    self.insert(field, || Some(value.into()));
  }

  fn record_str(&mut self, field: &Field, value: &str) {
    self.insert(field, || match field.name() {
      "job_id" => hex_id(value).map(Value::from),
      _ => plain(value).then(|| value.into()),
    });
  }

  fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
    if field.name() == "message" {
      // The messages of this crate are fixed texts, which a test checks. This is the second guard.
      let text = format!("{value:?}");
      self.message = plain(&text).then_some(text);
      return;
    }
    self.insert(field, || {
      let text = format!("{value:?}");
      if field.name() == "job_ids" {
        return Some(text.split('"').filter_map(hex_id).take(MAX_IDS).collect());
      }
      plain(&text).then(|| text.into())
    });
  }
}

fn hex_id(text: &str) -> Option<&str> {
  (text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(text)
}

/// Whether a text is made of ordinary words: no address, URL, host name, key or encoded data.
fn plain(text: &str) -> bool {
  text.len() <= MAX_TEXT
    && text.split(' ').all(|word| {
      let word = word.trim_end_matches(['.', ',', ';']);
      // One colon, as in "rate-limited: ...". An address can end with two.
      let word = word.strip_suffix(':').unwrap_or(word);
      word.len() <= MAX_WORD
        && word
          .bytes()
          .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'\''))
    })
}
