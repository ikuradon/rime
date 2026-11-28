// Oxlint handles general TS/JS rules. ESLint applies the storage boundary to
// product scripts and also checks Svelte templates.
import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import svelte from "eslint-plugin-svelte";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

import { sourceFiles, storageBoundary, testFiles } from "./scripts/eslint-storage-boundary.js";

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
