// Oxlint handles general TS/JS rules. ESLint applies the storage boundary to
// product scripts and also checks Svelte templates.
import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import { getStaticValue } from "@eslint-community/eslint-utils";
import { dirname, resolve } from "node:path";
import svelte from "eslint-plugin-svelte";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

const sourceFiles = ["apps/{web,kit}/src/**/*.{ts,js,svelte}", "packages/*/src/**/*.{ts,js}"];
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
const testFiles = ["**/*.spec.*", ...helperNames.map((name) => `**/${name}.ts`)];
const storagePath = "/apps/web/src/lib/storage/";
const publicStorage = new Set(["index.ts", "connection.ts", "bytes.ts"]);
const rawMembers = new Set([
  "indexedDB",
  "transaction",
  "objectStore",
  "openCursor",
  "openKeyCursor",
]);
const webLib = resolve(import.meta.dirname, "apps/web/src/lib");
const wasmEntry = resolve(import.meta.dirname, "crates/rime-wasm/pkg/rime_wasm.js");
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
const storageBoundary = {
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

export default defineConfig(
  {
    ignores: ["**/node_modules/**", "**/build/**", "**/.svelte-kit/**", "target/**", "crates/**"],
  },
  {
    files: ["**/*.svelte"],
    extends: [svelte.configs.recommended],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: {
        parser: ts.parser,
        extraFileExtensions: [".svelte"],
        projectService: true,
      },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "svelte/block-lang": ["error", { script: "ts", style: [null] }],
      "svelte/button-has-type": "error",
      "svelte/no-at-html-tags": "error",
      "svelte/no-target-blank": "error",
      // apps/web の共通クラス（apps/web/src/lib/ui/app.css）は全ページで使う。
      "svelte/no-unused-class-name": [
        "error",
        {
          allowedClassNames: [
            "actionbar",
            "actions",
            "app-root",
            "attn",
            "bad",
            "badge",
            "banner",
            "big",
            "body",
            "brand",
            "button",
            "card",
            "check",
            "chip",
            "choice",
            "choices",
            "ck",
            "danger",
            "deco",
            "error",
            "flat",
            "grants",
            "hd",
            "hero",
            "ic",
            "inline",
            "keybox",
            "lead",
            "legend",
            "list",
            "locked",
            "low",
            "mono",
            "muted",
            "n",
            "nm",
            "note-title",
            "notice",
            "ok",
            "plain",
            "row",
            "secondary",
            "section",
            "shell",
            "small",
            "sr-only",
            "stack",
            "stat",
            "steps",
            "strong",
            "sub",
            "success",
            "sw",
            "switch-row",
            "tabbar",
            "tagu",
            "timer",
            "two",
            "tx",
            "unv",
            "vio",
            "violet",
            "warn",
            "warning",
          ],
        },
      ],
      "svelte/no-useless-mustaches": "error",
      "svelte/prefer-const": "error",
      "svelte/require-each-key": "error",
      "svelte/valid-each-key": "error",
    },
  },
  {
    files: sourceFiles,
    ignores: testFiles,
    plugins: {
      rime: { rules: { "storage-boundary": storageBoundary } },
      "eslint-comments": eslintComments,
    },
    rules: {
      "rime/storage-boundary": "error",
      "eslint-comments/no-unlimited-disable": "error",
      "eslint-comments/no-restricted-disable": [
        "error",
        "rime/storage-boundary",
        "eslint-comments/*",
      ],
    },
  },
  {
    files: ["apps/{web,kit}/src/**/*.{ts,js}", "packages/*/src/**/*.{ts,js}"],
    ignores: testFiles,
    languageOptions: { parser: ts.parser },
  },
);
