// ESLint runs only on `.svelte` files.
//
// Oxlint (via `vp check`) lints every .ts/.js file and the <script> blocks of
// .svelte files, but it cannot see Svelte templates. eslint-plugin-svelte
// fills that gap (e.g. `{@html}` XSS, invalid bindings, unused
// svelte-ignore comments). JS/TS rules stay with Oxlint so the two linters do
// not report the same problem twice.
import svelte from "eslint-plugin-svelte";
import { defineConfig } from "eslint/config";
import globals from "globals";
import ts from "typescript-eslint";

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
);
