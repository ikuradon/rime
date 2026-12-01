// @vitest-environment node
// oxlint-disable eslint/max-lines -- The table covers the configured storage boundary in one suite.
import { globSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import {
  sourceRoots,
  verifySyncStorageExports,
} from "../../../../../scripts/eslint-storage-boundary.js";
import { Connection } from "./connection.ts";
import { transact, write } from "./db.ts";
import { STORES } from "./schema.ts";
import { beforeAll, expect, it } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const eslint = new ESLint({ cwd: root });
const eslintTimeout = 30_000;

beforeAll(async () => {
  await eslint.calculateConfigForFile("apps/web/src/lib/boundary-probe.ts");
}, eslintTimeout);

const examples = [
  'import { runTransaction } from "./storage/db.ts";',
  'export * from "$lib/storage/db.ts";',
  'import { open } from "#lib/storage/connection-state.ts";',
  'import { rawPut } from "./storage/test-support.ts";',
  'const module = "./storage/connection-state.ts"; await import(module);',
  'const open = globalThis["indexedDB"].open;',
  "const open = globalThis.indexedDB.open;",
  'import { Connection } from "./storage/index.ts"; new Connection({ factory: indexedDB });',
  "const { indexedDB: database } = globalThis;",
  'declare const db: unknown; (db as IDBDatabase)["transaction"]("shares", "readwrite");',
  'declare const db: { transaction: Function }; const { transaction } = db; transaction(dynamicStore, "readwrite");',
  'const h = import.meta.glob("../storage/test-support.ts", { eager: true }); h["../storage/test-support.ts"].rawPut(db, "shares", k, v);',
  'import.meta.glob(["./storage/db.ts", "./storage/connection-state.ts"]);',
  'const pattern = "./storage/db.ts"; import.meta.glob(pattern);',
  'import.meta.glob(["./storage/**"]);',
  'globalThis["indexed" + "DB"];',
  "globalThis[`indexed${part}`];",
  'db["trans" + "action"](name)["object" + "Store"](name);',
  'const field = "trans" + "action"; db[field](name);',
  "window[field]; self[field];",
  "(window as unknown as Record<string, unknown>)[field];",
  "const a: typeof globalThis = globalThis; const b = a!; (b satisfies object)[field];",
  "const a = self; Reflect.get(a, field);",
  'const a = self; const r = Reflect; r["get"]((a as object), field);',
  "(0, globalThis)[field];",
  "(condition ? globalThis : self)[field];",
  "(condition ? globalThis : ordinary)[field];",
  "(condition ? ordinary : self)[field];",
  "globalThis.window[field];",
  "let b; b = globalThis; b[field];",
  "Object.getOwnPropertyDescriptor(globalThis, field)?.value;",
  "const get = Reflect.get; get(globalThis, field);",
  "Reflect.get.call(null, globalThis, field);",
  "Reflect.get.apply(null, [globalThis, field]);",
  "const { get } = Reflect; get(globalThis, field);",
  "Reflect.getOwnPropertyDescriptor(globalThis, field);",
  "Object.getOwnPropertyDescriptors(globalThis)[field];",
  "[globalThis][0][field];",
  "({ g: globalThis }).g[field];",
  "Object.entries(globalThis);",
  "Function.prototype.call.call(Reflect.get, null, globalThis, field);",
  "Object.entries.apply(null, [globalThis]);",
  "Object.getOwnPropertyDescriptors.apply(null, [globalThis]);",
  "Reflect.get.apply(null, args);",
  "[globalThis, ...items][0][field];",
  'import { browser } from "./ui/flow-support.js";',
  'import * as helper from "./worker/handler-support.js?raw";',
  'export * from "./sync/integration-support.mjs?fixture";',
];

it.each(examples)("rejects a raw storage entry in a product file (%s)", async (snippet) => {
  const result = await eslint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages.some((message) => message.ruleId === "rime/storage-boundary")).toBe(
    true,
  );
});

it.each([
  ["removes DbSource", ""],
  ["exports DbSource as a value", 'export { DbSource } from "./db.ts";'],
  ["renames DbSource", 'export type { DbSource as OtherDbSource } from "./db.ts";'],
  ["changes the source of DbSource", 'export type { DbSource } from "./connection.ts";'],
])("rejects a storage barrel that %s", (_change, replacement) => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const binding = 'export type { DbSource } from "./db.ts";';
  expect(index.split(binding)).toHaveLength(2);
  expect(() => {
    verifySyncStorageExports(index.replace(binding, replacement));
  }).toThrow("Expected storage/index.ts to re-export type DbSource from ./db.ts");
});

it("accepts an equivalent inline type re-export from the storage barrel", () => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const binding = 'export type { DbSource } from "./db.ts";';
  expect(index.split(binding)).toHaveLength(2);
  expect(() => {
    verifySyncStorageExports(index.replace(binding, 'export { type DbSource } from "./db.ts";'));
  }).not.toThrow();
});

it.each([
  ["ui/runtime.ts", 'import type { DbSource } from "../storage/db.ts";'],
  ["sync/log.ts", 'import { write, type DbSource } from "../storage/db.ts";'],
  ["sync/log.ts", 'import { DbSource } from "../storage/db.ts";'],
  ["sync/log.ts", 'import { CurrentDeviceRef } from "../storage/current-device.ts";'],
  ["sync/log.ts", 'import { JobWriter } from "../storage/job-writer.ts";'],
  ["account/wasm.ts", 'import { JsShareStore } from "../storage/share-store.ts";'],
  ["sync/store.ts", 'export { LocalLog } from "../storage/permission-store.ts";'],
  ["sync/store.ts", 'export * from "../storage/permission-store.ts";'],
  ["api/durable.ts", 'import * as ops from "../storage/ops.ts";'],
  ["api/durable.ts", 'await import("../storage/ops.ts");'],
  ["account/protocol.ts", 'import { readShare } from "../storage/share-store.ts";'],
])("rejects storage imports outside the sync exception in %s (%s)", async (file, snippet) => {
  const result = await eslint.lintText(snippet, { filePath: `apps/web/src/lib/${file}` });
  expect(result[0]?.messages).toEqual([
    expect.objectContaining({
      ruleId: "rime/storage-boundary",
      messageId: "internal",
      severity: 2,
    }),
  ]);
});

it.each([
  ["sync/log.ts", 'import type { DbSource } from "../storage/db.ts";'],
  [
    "account/protocol.ts",
    'import { type JsShareStore as Store } from "../storage/share-store.ts";',
  ],
  ["api/durable.ts", 'import { loadOp } from "../storage/ops.ts";'],
  ["sync/store.ts", 'export { LogStore, type LocalLog } from "../storage/permission-store.ts";'],
  ["sync/store.ts", 'export type { LocalLog } from "../storage/permission-store.ts";'],
])("allows the listed sync storage bindings in %s (%s)", async (file, snippet) => {
  const result = await eslint.lintText(snippet, { filePath: `apps/web/src/lib/${file}` });
  expect(result[0]?.messages).toEqual([]);
});

it.each(["#lib", "$lib", "/src/lib"])(
  "requires relative sync storage imports for %s",
  async (alias) => {
    const [imported, reexported] = await Promise.all([
      eslint.lintText(`import type { DbSource } from "${alias}/storage/db.ts";`, {
        filePath: "apps/web/src/lib/sync/log.ts",
      }),
      eslint.lintText(`export { LogStore } from "${alias}/storage/permission-store.ts";`, {
        filePath: "apps/web/src/lib/sync/store.ts",
      }),
    ]);
    for (const result of [imported, reexported]) {
      expect(result[0]?.messages).toEqual([
        expect.objectContaining({
          ruleId: "rime/storage-boundary",
          messageId: "internal",
          severity: 2,
        }),
      ]);
    }
  },
);

it.each([
  `Object.entries(ordinary);
  Object.getOwnPropertyDescriptors(ordinary)[field];
  Reflect.getOwnPropertyDescriptor(globalThis, "navigator");
  Function.prototype.call.call(Reflect.get, null, globalThis, "navigator");`,
  "const args = [{ a: 1 }]; Object.entries.apply(null, args);",
  "const args = [{ a: 1 }]; Object.getOwnPropertyDescriptors.apply(null, args);",
  'const field = "a"; [...[{ a: 1 }, { a: 2 }], globalThis][1][field];',
])("allows ordinary reflection or property access in a product file (%s)", async (snippet) => {
  const result = await eslint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages).toEqual([]);
});

it.each([
  ["mjs", 'export { onSuccess } from "./storage/db.ts";'],
  ["cjs", 'module.exports = require("./storage/db.ts");'],
  ["mts", 'export { onSuccess } from "./storage/db.ts";'],
  ["cts", 'import storage = require("./storage/db.ts"); export = storage;'],
])("rejects an internal re-export through a .%s dependency", async (extension, intermediary) => {
  const importer = await eslint.lintText(`import "./boundary-proxy.${extension}";`, {
    filePath: "apps/web/src/lib/boundary-probe.ts",
  });
  expect(importer[0]?.messages).toEqual([]);
  const dependency = await eslint.lintText(intermediary, {
    filePath: `apps/web/src/lib/boundary-proxy.${extension}`,
  });
  expect(dependency[0]?.messages).toEqual([
    expect.objectContaining({
      ruleId: "rime/storage-boundary",
      messageId: "internal",
      severity: 2,
    }),
  ]);
});

it("rejects the entry to a transitive import outside src", async () => {
  const result = await eslint.lintText('import "../../boundary-proxy.ts";', {
    filePath: "apps/web/src/lib/boundary-probe.ts",
  });
  expect(result[0]?.messages).toEqual([
    expect.objectContaining({ ruleId: "rime/storage-boundary", messageId: "outside", severity: 2 }),
  ]);
});

it("rejects a directory entry whose package metadata could route outside src", async () => {
  const result = await eslint.lintText('import "./boundary-proxy";', {
    filePath: "apps/web/src/lib/boundary-probe.ts",
  });
  expect(result[0]?.messages).toEqual([
    expect.objectContaining({ ruleId: "rime/storage-boundary", messageId: "outside", severity: 2 }),
  ]);
});

it.each([
  'import "/src/lib/storage/db.ts";',
  'export * from "/src/lib/storage/connection-state.ts?raw";',
])("rejects Vite-root-relative access to internal storage (%s)", async (source) => {
  const result = await eslint.lintText(source, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages).toEqual([
    expect.objectContaining({
      ruleId: "rime/storage-boundary",
      messageId: "internal",
      severity: 2,
    }),
  ]);
});

it("accepts a static import of the generated WASM binding", async () => {
  const result = await eslint.lintText(
    'import "../../../../../crates/rime-wasm/pkg/rime_wasm.js";',
    {
      filePath: "apps/web/src/lib/ui/runtime.ts",
    },
  );
  expect(result[0]?.messages).toEqual([]);
});

const directives = [
  ["/* eslint-disable */\nimport { write } from './storage/db.ts';", "no-unlimited-disable"],
  [
    "// eslint-disable-next-line rime/storage-boundary\nglobalThis.indexedDB;",
    "no-restricted-disable",
  ],
  ["globalThis.indexedDB; // eslint-disable-line rime/storage-boundary", "no-restricted-disable"],
] as const;

it.each(directives)("rejects storage boundary suppression (%s)", async (snippet, rule) => {
  const result = await eslint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ruleId: `eslint-comments/${rule}`, severity: 2 }),
    ]),
  );
});

it.each(["ui/runtime.ts", "account/recovery-runtime.ts"])(
  "accepts the generated WASM glob in %s",
  async (file) => {
    const result = await eslint.lintFiles(`apps/web/src/lib/${file}`);
    expect(result[0]?.messages).toEqual([]);
  },
);

// Enforce the directive policy even if a directive tries to disable its own lint check.
function forbiddenDirectives(source: string): string[] {
  const eslintComment =
    /(?:\/\*\s*(eslint[\s\S]*?)\*\/|<!--\s*(eslint[\s\S]*?)-->|\/\/\s*(eslint[^\r\n]*))/gu;
  const disable = /^eslint-disable(?:-next-line|-line)?(?:\s|$)/u;
  const boundary =
    /(?:rime\/storage-boundary|eslint-comments\/no-(?:restricted|unlimited)-disable)/u;
  return [...source.matchAll(eslintComment)].flatMap(([, block, html, line]) => {
    const contents = (block ?? html ?? line ?? "").split(/\s+--\s+/u, 1)[0]?.trim() ?? "";
    const rules = contents.replace(disable, "").trim();
    return (disable.test(contents) && rules === "") ||
      (/^eslint(?:-disable[\w-]*)?(?:\s|$)/u.test(contents) && boundary.test(rules))
      ? [contents]
      : [];
  });
}

it.each([
  "/* eslint-disable */",
  "/* eslint-disable eslint-comments/no-restricted-disable, rime/storage-boundary */",
  "/* eslint rime/storage-boundary: off */",
  "<!-- eslint-disable-next-line rime/storage-boundary -->",
])("audits directives that could hide their own diagnostics (%s)", (snippet) => {
  expect(forbiddenDirectives(snippet)).toHaveLength(1);
});

async function inspectDirectives(lint: ESLint, file: string) {
  const config: unknown = await lint.calculateConfigForFile(file);
  if (
    typeof config !== "object" ||
    config === null ||
    !("rules" in config) ||
    typeof config.rules !== "object" ||
    config.rules === null ||
    !("rime/storage-boundary" in config.rules)
  )
    return [];
  return forbiddenDirectives(readFileSync(join(root, file), "utf8")).map((directive) => ({
    file,
    directive,
  }));
}

function filesIn(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

it("keeps every configured product file free of boundary-disabling directives", async () => {
  const files = globSync(sourceRoots, { cwd: root }).flatMap((directory) => filesIn(directory));
  const audited = await Promise.all(files.map((file) => inspectDirectives(eslint, file)));
  expect(audited.flat()).toEqual([]);
});

it("audits inline suppression in a hidden directory covered by ESLint", async () => {
  const directory = mkdtempSync(join(root, "apps/web/src/lib/.boundary-"));
  try {
    const file = join(directory, "relay.mjs");
    const source = 'export { onSuccess } from "../storage/db.ts";';
    writeFileSync(file, source);
    const [result] = await eslint.lintFiles(file);
    expect(result?.messages).toEqual([
      expect.objectContaining({ ruleId: "rime/storage-boundary", severity: 2 }),
    ]);
    const directive = "eslint rime/storage-boundary: off";
    writeFileSync(file, `/* ${directive} */\n${source}`);
    const path = relative(root, file);
    const files = filesIn("apps/web/src");
    expect(files).toContain(path);
    expect(await inspectDirectives(eslint, path)).toEqual([{ file: path, directive }]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

it(
  "rejects internal imports and raw transaction access in a kit component",
  async () => {
    const result = await eslint.lintText(
      '<script lang="ts">import { rawGet } from "../../../web/src/lib/storage/test-support.ts"; const source = window["indexedDB"];</script>',
      { filePath: "apps/kit/src/routes/CreateKit.svelte" },
    );
    expect(
      result[0]?.messages.filter((message) => message.ruleId === "rime/storage-boundary"),
    ).toHaveLength(2);
  },
  eslintTimeout,
);

it("accepts the service worker's public storage API", async () => {
  const result = await eslint.lintText(
    'import { Connection } from "../lib/storage/index.ts"; export const db = new Connection();',
    { filePath: "apps/web/src/service-worker/boundary-probe.ts" },
  );
  expect(result[0]?.messages).toEqual([]);
});

it("rejects a readwrite mode at the read entry even if the caller bypasses typing", () => {
  expect(() => {
    Reflect.apply(transact, undefined, [
      new Connection(),
      [STORES.meta],
      "readwrite",
      undefined,
      () => {},
    ]);
  }).toThrow(/read-only storage mode/u);
});

it("rejects an unlisted write operation at runtime", () => {
  expect(() => {
    Reflect.apply(write, undefined, [new Connection(), "meta", undefined, () => {}]);
  }).toThrow(/unknown storage operation/u);
});
