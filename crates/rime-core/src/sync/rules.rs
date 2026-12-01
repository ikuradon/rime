//! Release rules shared with Web, SW and the kit via the API types package.

use std::sync::LazyLock;

use rime_api::Hex32;
use serde::Deserialize;

/// The API protocol and acceptance rules for a signed log entry.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
pub struct SyncRules {
  /// API protocol under which the rule operates.
  pub api_protocol: u32,
  /// Identifier committed to by the author's signature.
  pub rules_id: Hex32,
  /// Monotone compatibility series.
  pub series: u32,
}

#[derive(Deserialize)]
struct Manifest {
  rules: Vec<SyncRules>,
}

#[allow(
  clippy::expect_used,
  reason = "CI verifies the embedded release manifest"
)]
static MANIFEST: LazyLock<Manifest> = LazyLock::new(|| {
  let source = include_str!("../../../../packages/api-types/src/sync-rules-manifest.ts");
  let json = source
    .trim()
    .strip_prefix("export const syncRulesManifest = String.raw`")
    .and_then(|body| body.strip_suffix("`;"))
    .expect("checked sync rules manifest envelope");
  serde_json::from_str(json).expect("checked sync rules manifest")
});

/// The current release's rule.
///
/// # Panics
///
/// A build with an invalid or empty embedded manifest fails here. The
/// manifest is validated in CI before a release is built.
#[allow(
  clippy::expect_used,
  reason = "CI verifies the embedded release manifest"
)]
pub fn current_sync_rules() -> &'static SyncRules {
  MANIFEST.rules.last().expect("nonempty sync rules manifest")
}

/// A rule in the local release manifest.
pub fn known_sync_rules(id: &Hex32) -> Option<&'static SyncRules> {
  MANIFEST.rules.iter().find(|rule| rule.rules_id == *id)
}

pub(super) fn history() -> &'static [SyncRules] {
  &MANIFEST.rules
}

/// Manifest position if the whole interval through `through` is in one series.
pub(super) fn series_position(id: &Hex32, through: &SyncRules) -> Option<usize> {
  position_in(history(), id, through)
}

pub(super) fn position_in(rules: &[SyncRules], id: &Hex32, through: &SyncRules) -> Option<usize> {
  let from = rules.iter().position(|rule| rule.rules_id == *id)?;
  let end = rules.iter().position(|rule| rule == through)?;
  if from > end {
    return None;
  }
  rules
    .get(from..=end)?
    .iter()
    .all(|rule| rule.api_protocol == through.api_protocol && rule.series == through.series)
    .then_some(from)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn refuses_a_series_boundary_between_a_record_and_diagnosis() {
    let first = MANIFEST.rules.first().unwrap().clone();
    let current = current_sync_rules();
    assert!(series_position(&first.rules_id, current).is_some());
    let wider = SyncRules {
      rules_id: Hex32::from_bytes(&[255; 32]),
      series: 2,
      ..current.clone()
    };
    let rules = [first.clone(), current.clone(), wider.clone()];
    assert_eq!(position_in(&rules, &first.rules_id, &wider), None);
    assert_eq!(position_in(&rules, &wider.rules_id, current), None);
    assert_eq!(position_in(&rules, &wider.rules_id, &wider), Some(2));
  }
}
