import { assert, expect, test } from "vite-plus/test";
import { syncRulesManifest } from "../src/sync-rules-manifest.ts";
import {
  currentSyncRules,
  inSyncRulesSeries,
  isSyncRulesInSeries,
  knownSyncRules,
  type SyncRules,
} from "../src/sync-rules.ts";

// oxlint-disable-next-line typescript/no-unsafe-assignment -- the embedded manifest is checked in CI
const manifest: { rules: SyncRules[] } = JSON.parse(syncRulesManifest);

test("the published rules admit older marks through the current series", () => {
  const [old] = manifest.rules;
  assert(old !== undefined);
  expect(knownSyncRules(old.rules_id)?.api_protocol).toBe(2);
  expect(isSyncRulesInSeries(old.rules_id, currentSyncRules())).toBe(true);
  expect(isSyncRulesInSeries(old.rules_id, { ...currentSyncRules(), series: 99 })).toBe(false);
  expect(knownSyncRules("ff".repeat(32))).toBeUndefined();
  expect(isSyncRulesInSeries(undefined, currentSyncRules())).toBe(false);
});

test("a known rule across an incompatible boundary cannot justify repair", () => {
  const newer = { ...currentSyncRules(), rules_id: "12".repeat(32), series: 2 };
  const history = [...manifest.rules, newer];
  expect(inSyncRulesSeries(history, currentSyncRules().rules_id, newer)).toBe(false);
  expect(inSyncRulesSeries(history, newer.rules_id, newer)).toBe(true);
});
