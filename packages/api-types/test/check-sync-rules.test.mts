import { doesNotThrow, equal, match, notEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

void test("CI preserves pre-release history and enforces the immutable repair reread baseline", () => {
  const spec = "apps/web/src/lib/sync/repair-reread.spec.ts";
  const alternative = "apps/web/src/lib/sync/other.spec.ts";
  const files = { [spec]: "", [alternative]: "" };
  const repair_reread = { decision: "unchanged", test: spec };
  const start = { ...next, repair_reread_start: true, repair_reread };
  const successor = { ...next, rules_id: "03".repeat(32) };
  const compatible = { ...successor, repair_reread };
  const before = snapshot([original, start], files);
  const check = (...entries: (typeof original)[]) => {
    checkRulesChange(before, snapshot(entries, files), [manifestFile]);
  };
  doesNotThrow(check.bind(null, original, start, compatible));
  doesNotThrow(
    check.bind(null, original, start, { ...successor, series: 2, decision: "incompatible" }),
  );
  throws(check.bind(null, original, start, successor), /require the release repair_reread test/u);
  const invalid = [
    { ...compatible, repair_reread: { ...repair_reread, decision: "changed" } },
    { ...compatible, repair_reread: { ...repair_reread, test: "missing.spec.ts" } },
  ];
  for (const entry of invalid) {
    throws(check.bind(null, original, start, entry), /Invalid repair_reread decision or test/u);
  }
  const differentTest = { ...compatible, repair_reread: { ...repair_reread, test: alternative } };
  throws(
    check.bind(null, original, start, differentTest),
    /require the release repair_reread test/u,
  );
  const duplicateStart = { ...compatible, repair_reread_start: true };
  throws(check.bind(null, original, start, duplicateStart), /Invalid repair_reread_start/u);
  throws(check.bind(null, original, next, compatible), /append-only/u);
  const rewrittenStart = { ...start, repair_reread: differentTest.repair_reread };
  throws(check.bind(null, original, rewrittenStart), /append-only/u);
});

void test("CI rejects malformed repair reread start markers", () => {
  const web = "apps/web/src/lib/sync/repair-reread.spec.ts";
  const wasm = "crates/rime-wasm/tests/check-api.mjs";
  const files = { [web]: "", [wasm]: "" };
  const before = snapshot([original], files);
  const repair_reread = { decision: "unchanged", test: web };
  const start = { ...next, repair_reread_start: true, repair_reread };
  const cases = [
    [
      "non-Web test",
      { ...start, repair_reread: { ...repair_reread, test: wasm } },
      /Web reread test/u,
    ],
    [
      "incompatible release",
      { ...start, series: 2, decision: "incompatible" },
      /Invalid repair_reread_start/u,
    ],
    [
      "extra key",
      { ...start, repair_reread: { ...repair_reread, extra: true } },
      /Invalid repair_reread decision or test/u,
    ],
    ["false marker", { ...start, repair_reread_start: false }, /Invalid repair_reread_start/u],
  ] as const;
  for (const [name, entry, expected] of cases) {
    throws(
      () => {
        checkRulesChange(before, snapshot([original, entry], files), [manifestFile]);
      },
      expected,
      name,
    );
  }
});

const repo = new URL("../../../", import.meta.url);

function checkout() {
  const files = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0"),
  );
  const sources = new Map<string, string>();
  return {
    has: (file: string) => files.has(file),
    read(file: string): string | undefined {
      if (!files.has(file)) return undefined;
      const cached = sources.get(file);
      if (cached !== undefined) return cached;
      const source = readFileSync(new URL(file, repo), "utf8");
      sources.set(file, source);
      return source;
    },
  };
}

type Mutation = readonly [file: string, original: string, replacement: string];

function mutate(before: ReturnType<typeof checkout>, [file, needle, replacement]: Mutation) {
  const source = before.read(file) ?? "";
  equal(source.split(needle).length, 2, `Mutation must match once in ${file}`);
  const changed = source.replace(needle, replacement);
  notEqual(changed, source);
  return {
    has: before.has,
    read: (path: string) => (path === file ? changed : before.read(path)),
  };
}

void test("CI rejects local aliases that would hide a sync storage dependency", async (t) => {
  const before = checkout();
  const store = "apps/web/src/lib/sync/store.ts";
  const permissionStore = "apps/web/src/lib/storage/permission-store.ts";
  const permissionChange: Mutation = [
    permissionStore,
    "if (saved === null) throw revoked;",
    'if (saved === null) throw new Error("Save failed");',
  ];
  await Promise.all(
    ["#lib", "$lib", "/src/lib"].map((prefix) =>
      t.test(prefix, () => {
        const alias = `${prefix}/storage/permission-store.ts`;
        const aliased = mutate(before, [store, "../storage/permission-store.ts", alias]);
        const changed = mutate(aliased, permissionChange);
        const expected = {
          message: `Sync validation requires a relative import in ${store}: ${alias}`,
        };
        throws(() => {
          checkRulesChange(before, aliased, [store]);
        }, expected);
        throws(() => {
          checkRulesChange(aliased, changed, [permissionStore]);
        }, expected);
      }),
    ),
  );
});

void test("CI requires a decision for mutations in the checked-out sync validators", async (t) => {
  const before = checkout();
  const mutations: Mutation[] = [
    [reader, "provisional ? 4096 : 32 * 1024", "provisional ? 4095 : 32 * 1024"],
    [
      "apps/web/src/lib/sync/state.ts",
      "withinScope(effect.permissionsV2, bunker.permissions),",
      "withinScope(bunker.permissions, effect.permissionsV2),",
    ],
    [
      "apps/web/src/lib/sync/record-tags.ts",
      'keys.uniqueTag("issue", [encodeSecret(record.secret)])',
      'keys.uniqueTag("issue-secret", [encodeSecret(record.secret)])',
    ],
    [
      "apps/web/src/lib/sync/shared-wire.ts",
      "return u64(x) && x <= 65535;",
      "return u64(x) && x < 65535;",
    ],
    [
      "apps/web/src/lib/sync/checkpoint.ts",
      "if (version > maximumVersion) throw updateRequired;",
      "if (version >= maximumVersion) throw updateRequired;",
    ],
    [
      "apps/web/src/lib/sync/read.ts",
      "(header.rules_id === undefined || knownSyncRules(header.rules_id) !== undefined)",
      "(header.rules_id !== undefined && knownSyncRules(header.rules_id) !== undefined)",
    ],
  ];
  await Promise.all(
    mutations.map((mutation) =>
      t.test(mutation[0], () => {
        const [file] = mutation;
        const after = mutate(before, mutation);
        throws(
          () => {
            checkRulesChange(before, after, [file]);
          },
          (error: Error) => {
            match(error.message, /without a new rules_id/u);
            equal(error.message.split("\n").at(-1), file);
            return true;
          },
        );
      }),
    ),
  );
});

void test("CI accepts checked-out diagnostics allowlist mutations", async (t) => {
  const before = checkout();
  const mutations: Mutation[] = [
    [
      "apps/web/src/lib/storage/diagnostics.ts",
      '  "probe-reserved",\n  "probe-showing",',
      '  "probe-showing",',
    ],
    [
      "apps/web/src/lib/storage/diagnostic-fields.ts",
      'const routes = ["home", "connect", "other"] as const;',
      'const routes = ["home", "connect", "other", "settings"] as const;',
    ],
  ];
  await Promise.all(
    mutations.map((mutation) =>
      t.test(mutation[0], () => {
        const [file] = mutation;
        const after = mutate(before, mutation);
        doesNotThrow(() => {
          checkRulesChange(before, after, [file]);
        });
      }),
    ),
  );
});
