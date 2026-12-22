import { syncRulesManifest } from "./sync-rules-manifest.ts";

export interface SyncRules {
  readonly api_protocol: number;
  readonly rules_id: string;
  readonly series: number;
}

// oxlint-disable-next-line typescript/no-unsafe-assignment -- the embedded manifest is checked in CI
const manifest: { rules: SyncRules[] } = JSON.parse(syncRulesManifest);
const rules: readonly SyncRules[] = manifest.rules.map(({ api_protocol, rules_id, series }) =>
  Object.freeze({ api_protocol, rules_id, series }),
);

/** The final entry is the current release's rule. */
export function currentSyncRules(): SyncRules {
  const current = rules.at(-1);
  if (current === undefined) throw new Error("empty sync rules manifest");
  return current;
}

export function knownSyncRules(id: string): SyncRules | undefined {
  return rules.find(({ rules_id }) => rules_id === id);
}

/** `id` names the entry `first` or a later one. Tied to the ID, so an entry merged in front of `first` changes nothing. */
export function isSyncRulesFrom(id: string | undefined, first: string): boolean {
  const start = rules.findIndex(({ rules_id }) => rules_id === first);
  return start >= 0 && rules.slice(start).some(({ rules_id }) => rules_id === id);
}

/** The entire interval, including both endpoints, must be in one series. */
export function isSyncRulesInSeries(id: string | undefined, through: SyncRules): boolean {
  return inSyncRulesSeries(rules, id, through);
}

export function inSyncRulesSeries(
  history: readonly SyncRules[],
  id: string | undefined,
  through: SyncRules,
): boolean {
  const from = history.findIndex(({ rules_id }) => rules_id === id);
  const end = history.findIndex(
    (rule) =>
      rule.rules_id === through.rules_id &&
      rule.api_protocol === through.api_protocol &&
      rule.series === through.series,
  );
  return (
    from >= 0 &&
    end >= from &&
    history
      .slice(from, end + 1)
      .every((rule) => rule.api_protocol === through.api_protocol && rule.series === through.series)
  );
}
