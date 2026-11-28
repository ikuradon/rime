// @vitest-environment node
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { Connection } from "./connection.ts";
import { transact, write } from "./db.ts";
import { STORES } from "./schema.ts";
import { expect, it } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));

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
  'import { browser } from "./ui/flow-support.js";',
  'import * as helper from "./worker/handler-support.js?raw";',
  'export * from "./sync/integration-support.mjs?fixture";',
];

it.each(examples)("rejects a raw storage entry in a product file (%s)", async (snippet) => {
  const lint = new ESLint({ cwd: root });
  const result = await lint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages.some((message) => message.ruleId === "rime/storage-boundary")).toBe(
    true,
  );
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
  const lint = new ESLint({ cwd: root });
  const result = await lint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ruleId: `eslint-comments/${rule}`, severity: 2 }),
    ]),
  );
});

it.each(["ui/runtime.ts", "account/recovery-runtime.ts"])(
  "accepts the generated WASM glob in %s",
  async (file) => {
    const lint = new ESLint({ cwd: root });
    const result = await lint.lintFiles(`apps/web/src/lib/${file}`);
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

it("keeps every configured product file free of boundary-disabling directives", async () => {
  const lint = new ESLint({ cwd: root });
  const files = globSync(["apps/web/src/**/*", "apps/kit/src/**/*", "packages/*/src/**/*"], {
    cwd: root,
  }).filter((file) => /\.(?:ts|js|svelte)$/u.test(file));
  const audited = await Promise.all(files.map((file) => inspectDirectives(lint, file)));
  expect(audited.flat()).toEqual([]);
});

it("rejects internal imports and raw transaction access in a kit component", async () => {
  const lint = new ESLint({ cwd: root });
  const result = await lint.lintText(
    '<script lang="ts">import { rawGet } from "../../../web/src/lib/storage/test-support.ts"; const source = window["indexedDB"];</script>',
    { filePath: "apps/kit/src/routes/CreateKit.svelte" },
  );
  expect(
    result[0]?.messages.filter((message) => message.ruleId === "rime/storage-boundary"),
  ).toHaveLength(2);
});

it("accepts the service worker's public storage API", async () => {
  const lint = new ESLint({ cwd: root });
  const result = await lint.lintText(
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
