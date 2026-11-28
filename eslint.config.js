// ESLint runs on `.svelte` files, plus one structural rule set for the web app's IndexedDB writes
// (the write gateway, apps/web/src/lib/storage/gateway.ts).
//
// Oxlint (via `vp check`) lints every .ts/.js file and the <script> blocks of
// .svelte files, but it cannot see Svelte templates. eslint-plugin-svelte
// fills that gap (e.g. `{@html}` XSS, invalid bindings, unused
// svelte-ignore comments). JS/TS rules stay with Oxlint so the two linters do
// not report the same problem twice; the write-gateway rules below are the exception because
// Oxlint has no way to restrict one imported name per file.
import svelte from "eslint-plugin-svelte";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

/**
 * The write gateway (apps/web/src/lib/storage/gateway.ts) is the one way to write the pairing and
 * account state in IndexedDB: it checks who owns the profile's pairing right and which generation
 * is open inside the same transaction as the write.
 *
 * - `standaloneWriter` (a writer with no pairing lease) may be imported only by the flows that are
 *   not pairing trials, listed in `STANDALONE_WRITERS`. A pairing flow gets its writers from its
 *   `Trial`.
 * - `transactGuarded` (a readwrite transaction on the guarded stores) is the gateway's alone.
 * - Inside `storage/`, nothing but the gateway (and the schema migration and test support) calls
 *   put/add/delete/clear.
 */
const STANDALONE_WRITERS = [
  "apps/web/src/lib/storage/index.ts",
  "apps/web/src/lib/storage/test-support.ts",
  "apps/web/src/lib/ui/registration-flow.ts",
  "apps/web/src/lib/ui/kit-device.ts",
  "apps/web/src/lib/account/recovery.ts",
  "apps/web/src/lib/account/recovery-kit.ts",
  "apps/web/src/lib/account/recovery-runtime.ts",
  "apps/web/src/lib/account/revocation.ts",
  "apps/web/src/lib/worker/devices.ts",
  "apps/web/src/lib/worker/revoked.ts",
  "**/*.spec.ts",
  "**/*integration-support.ts",
  "**/*.integration-support.ts",
];

const WEB_TS = ["apps/web/src/**/*.ts", "apps/kit/src/**/*.ts"];

/**
 * Selectors for one restricted name: imported, re-exported, or reached through a namespace.
 * @param {string} name
 * @param {string} message
 * @returns {{ selector: string, message: string }[]}
 */
function restrictName(name, message) {
  return [
    { selector: `ImportSpecifier[imported.name='${name}']`, message },
    { selector: `ExportSpecifier[local.name='${name}']`, message },
    { selector: `MemberExpression[property.name='${name}']`, message },
  ];
}

const NO_STANDALONE = restrictName(
  "standaloneWriter",
  "A pairing flow writes through the writers of its Trial (storage/gateway.ts). standaloneWriter is for flows that are not pairing trials: add the file to STANDALONE_WRITERS in eslint.config.js only if it really is one.",
);
const NO_TRANSACT_GUARDED = restrictName(
  "transactGuarded",
  "transactGuarded belongs to storage/gateway.ts alone.",
);
const NO_RAW_WRITES = [
  {
    selector:
      "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(put|add|delete|clear)$/]",
    message:
      "Write the pairing and account stores through the write gateway (storage/gateway.ts), not an object store directly.",
  },
];

export default defineConfig(
  {
    ignores: ["**/node_modules/**", "**/build/**", "**/.svelte-kit/**", "target/**", "crates/**"],
  },
  {
    files: WEB_TS,
    languageOptions: { parser: ts.parser },
    // Oxlint owns the other directives of these files; only the gateway rules run here.
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: { "no-restricted-syntax": ["error", ...NO_STANDALONE, ...NO_TRANSACT_GUARDED] },
  },
  {
    files: ["apps/web/src/lib/storage/**/*.ts"],
    ignores: [
      "apps/web/src/lib/storage/gateway.ts",
      "apps/web/src/lib/storage/schema.ts",
      "apps/web/src/lib/storage/index.ts",
      "apps/web/src/lib/storage/test-support.ts",
      "apps/web/src/lib/storage/**/*.spec.ts",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...NO_STANDALONE, ...NO_TRANSACT_GUARDED, ...NO_RAW_WRITES],
    },
  },
  {
    files: STANDALONE_WRITERS,
    rules: { "no-restricted-syntax": ["error", ...NO_TRANSACT_GUARDED] },
  },
  {
    files: ["apps/web/src/lib/storage/gateway.ts"],
    rules: { "no-restricted-syntax": "off" },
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
            "actions",
            "bad",
            "badge",
            "brand",
            "button",
            "card",
            "danger",
            "error",
            "inline",
            "mono",
            "muted",
            "notice",
            "ok",
            "plain",
            "row",
            "secondary",
            "success",
            "warning",
            "shell",
            "app-root",
          ],
        },
      ],
      "svelte/no-useless-mustaches": "error",
      "svelte/prefer-const": "error",
      "svelte/require-each-key": "error",
      "svelte/valid-each-key": "error",
    },
  },
);
