import { getStaticValue } from "@eslint-community/eslint-utils";
import { dirname, resolve } from "node:path";

export const sourceFiles = [
  "apps/{web,kit}/src/**/*.{ts,js,svelte}",
  "packages/*/src/**/*.{ts,js}",
];
const helperNames = [
  "clients-logout-test-support",
  "confirm-support",
  "flow-support",
  "handler-support",
  "handoff-e2e-locks",
  "handoff-e2e-server",
  "handoff-e2e-support",
  "integration-support",
  "recovery.integration-support",
  "recovery-assertions",
  "session-support",
  "signed-record-support",
  "test-support",
  "wasm-support",
];
export const testFiles = ["**/*.spec.*", ...helperNames.map((name) => `**/${name}.ts`)];
const storagePath = "/apps/web/src/lib/storage/";
const publicStorage = new Set(["index.ts", "connection.ts", "bytes.ts"]);
const rawMembers = new Set([
  "indexedDB",
  "transaction",
  "objectStore",
  "openCursor",
  "openKeyCursor",
]);
const webLib = resolve(import.meta.dirname, "../apps/web/src/lib");
const wasmEntry = resolve(import.meta.dirname, "../crates/rime-wasm/pkg/rime_wasm.js");
const globalNames = new Set(["globalThis", "window", "self"]);

/** @param {string} name */
function rawIndexedDb(name) {
  return rawMembers.has(name) || /^IDB[A-Z]/u.test(name);
}

/**
 * @param {string} filename
 * @param {string} specifier
 * @returns {"test" | "internal" | null}
 */
function blockedImport(filename, specifier) {
  const path = specifier.replace(/[?#].*$/u, "");
  const stem = path.replace(/\.(?:js|ts|mjs)$/u, "");
  if (
    path.startsWith("fake-indexeddb") ||
    helperNames.some((name) => stem.endsWith(`/${name}`)) ||
    /\.spec\./u.test(path)
  ) {
    return "test";
  }
  const resolved = resolve(
    dirname(filename),
    specifier.replace(/^(?:\$lib|#lib)\//u, webLib + "/"),
  );
  const marker = resolved.indexOf(storagePath);
  if (marker === -1 || filename.includes(storagePath)) return null;
  const target = resolved.slice(marker + storagePath.length);
  return publicStorage.has(target) ? null : "internal";
}

/**
 * @param {import("eslint").Rule.Node} node
 * @returns {node is Extract<import("eslint").Rule.Node, {type: "CallExpression"}>}
 */
function isViteGlob(node) {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "MetaProperty" &&
    callee.object.meta.name === "import" &&
    callee.object.property.name === "meta" &&
    (callee.computed
      ? callee.property.type === "Literal" && callee.property.value === "glob"
      : callee.property.type === "Identifier" && callee.property.name === "glob")
  );
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {import("eslint").Rule.Node} node
 */
function checkGlob(context, node) {
  if (!isViteGlob(node)) return;
  const first = node.arguments[0];
  const patterns = first?.type === "ArrayExpression" ? first.elements : [first];
  for (const pattern of patterns) {
    if (pattern?.type !== "Literal" || typeof pattern.value !== "string") {
      context.report({ node, messageId: "dynamic" });
      continue;
    }
    if (resolve(dirname(context.filename), pattern.value) === wasmEntry) continue;
    context.report({
      loc: pattern.loc ?? node.loc,
      messageId: blockedImport(context.filename, pattern.value) ?? "dynamic",
    });
  }
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {import("eslint").Rule.Node} node
 */
function checkComputed(context, node) {
  if (node.type !== "MemberExpression" || !node.computed || context.filename.includes(storagePath))
    return;
  const { object, property } = node;
  if (property.type !== "Literal" && object.type === "Identifier" && globalNames.has(object.name)) {
    context.report({ node, messageId: "raw" });
    return;
  }
  // The Literal visitor checks this case.
  if (property.type === "Literal") return;
  const result = getStaticValue(property, context.sourceCode.getScope(node));
  if (typeof result?.value === "string" && rawIndexedDb(result.value)) {
    context.report({ node, messageId: "raw" });
  }
}

/**
 * @param {import("eslint").Rule.RuleContext} context
 * @param {import("eslint").Rule.Node | null | undefined} source
 */
function checkImport(context, source) {
  if (source === null || source === undefined) return;
  if (source.type !== "Literal" || typeof source.value !== "string") {
    context.report({ node: source, messageId: "dynamic" });
    return;
  }
  const messageId = blockedImport(context.filename, source.value);
  if (messageId !== null) context.report({ node: source, messageId });
}

/** @type {import("eslint").Rule.RuleModule} */
export const storageBoundary = {
  meta: {
    messages: {
      internal: "Import the public storage API.",
      test: "Test helpers cannot be imported by product code.",
      raw: "Use a typed storage operation for IndexedDB access.",
      dynamic: "Use a static import so the storage boundary can be checked.",
    },
    schema: [],
  },
  create(context) {
    const file = context.filename;

    /**
     * @param {import("eslint").Rule.Node} node
     * @param {unknown} name
     */
    function checkRaw(node, name) {
      if (file.includes(storagePath) || typeof name !== "string" || !rawIndexedDb(name)) return;
      context.report({ node, messageId: "raw" });
    }

    return {
      CallExpression: (node) => {
        checkGlob(context, node);
      },
      MemberExpression: (node) => {
        checkComputed(context, node);
      },
      ImportDeclaration: (node) => {
        checkImport(context, node.source);
      },
      ExportNamedDeclaration: (node) => {
        checkImport(context, node.source);
      },
      ExportAllDeclaration: (node) => {
        checkImport(context, node.source);
      },
      ImportExpression: (node) => {
        checkImport(context, node.source);
      },
      Identifier: (node) => {
        checkRaw(node, node.name);
      },
      Literal: (node) => {
        checkRaw(node, node.value);
      },
      TemplateElement: (node) => {
        checkRaw(node, node.value.cooked);
      },
    };
  },
};
