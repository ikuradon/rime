import { throws, doesNotThrow } from "node:assert/strict";
import { test } from "node:test";

import { checkRulesChange } from "./check-sync-rules.mts";

const manifestFile = "packages/api-types/src/sync-rules-manifest.ts";
const reader = "apps/web/src/lib/sync/append-record.ts";
const fold = "apps/web/src/lib/sync/fold.ts";
const dependency = "apps/web/src/lib/sync/fold-check.ts";
const original = {
  api_protocol: 2,
  rules_id: "01".repeat(32),
  series: 1,
  decision: "initial",
  basis: "Baseline",
};
const next = {
  ...original,
  rules_id: "02".repeat(32),
  decision: "compatible",
  basis: "Old vectors pass",
};

function snapshot(rules: (typeof original)[], files: Record<string, string> = {}) {
  const source: Record<string, string> = {
    [manifestFile]: `export const syncRulesManifest = String.raw\`${JSON.stringify({ rules })}\`;`,
    [reader]: "import './fold.ts';",
    [fold]: "export * from './fold-check.ts';",
    [dependency]: "export const accepts = () => true;",
    ...files,
  };
  return {
    has: (name: string) => Object.hasOwn(source, name),
    read: (name: string) => source[name],
  };
}

void test("CI refuses changes to transitive TS and Rust validation without an appended decision", () => {
  for (const file of [
    reader,
    dependency,
    "crates/rime-core/src/sync.rs",
    "crates/rime-core/src/nip44.rs",
  ]) {
    throws(() => {
      checkRulesChange(snapshot([original]), snapshot([original]), [file]);
    }, /without a new rules_id/u);
    doesNotThrow(() => {
      checkRulesChange(snapshot([original]), snapshot([original, next]), [file]);
    });
  }
});

void test("CI accepts unrelated changes and rejects rewrites or an undeclared series break", () => {
  doesNotThrow(() => {
    checkRulesChange(snapshot([original]), snapshot([original]), ["docs/architecture.md"]);
  });
  throws(() => {
    checkRulesChange(snapshot([original]), snapshot([next]), [manifestFile]);
  }, /compatibility decision|append-only/u);
  throws(() => {
    checkRulesChange(snapshot([original]), snapshot([original, { ...next, series: 2 }]), [
      manifestFile,
    ]);
  }, /compatibility decision/u);
  doesNotThrow(() => {
    checkRulesChange(
      snapshot([original]),
      snapshot([original, { ...next, series: 2, decision: "incompatible" }]),
      [dependency],
    );
  });
});

void test("CI also checks a dependency removed by the candidate", () => {
  const before = snapshot([original]);
  const after = snapshot([original], { [fold]: "" });
  throws(() => {
    checkRulesChange(before, after, [dependency]);
  }, /without a new rules_id/u);
});
