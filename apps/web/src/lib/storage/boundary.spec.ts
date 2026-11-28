// @vitest-environment node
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
];

it.each(examples)("rejects a raw storage entry in a product file (%s)", async (snippet) => {
  const lint = new ESLint({ cwd: root });
  const result = await lint.lintText(snippet, { filePath: "apps/web/src/lib/boundary-probe.ts" });
  expect(result[0]?.messages.some((message) => message.ruleId === "rime/storage-boundary")).toBe(
    true,
  );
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
