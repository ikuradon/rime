import { defineConfig } from "vite-plus";

// Workspace-wide lint/format settings. Package-level vite.config.ts files only
// hold Vite/Vitest/SvelteKit settings; `vp check` always uses this file.
export default defineConfig({
  fmt: {
    // The owner wants 2-space indentation everywhere.
    useTabs: false,
    tabWidth: 2,
    printWidth: 100,
    endOfLine: "lf",
    ignorePatterns: [
      "**/build/**",
      "**/.svelte-kit/**",
      "crates/**",
      "target/**",
      "pnpm-lock.yaml",
    ],
  },
  lint: {
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "vitest"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
      pedantic: "error",
    },
    options: { typeAware: true, typeCheck: true },
    // scripts/ holds tooling that needs packages outside the workspace (sharp).
    ignorePatterns: ["**/build/**", "**/.svelte-kit/**", "crates/**", "target/**", "scripts/**"],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "eslint/eqeqeq": "error",
      "eslint/no-console": ["error", { allow: ["warn", "error"] }],
      "eslint/no-var": "error",
      "eslint/prefer-const": "error",
      "typescript/consistent-type-imports": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      "typescript/strict-boolean-expressions": "error",
      "typescript/switch-exhaustiveness-check": "error",

      // Rules from the categories above that are turned off, with reasons:
      // - DOM events and third-party callback parameters (e.g. `ExtendableEvent`)
      //   can never be deeply readonly, so this fires on nearly every handler.
      "typescript/prefer-readonly-parameter-types": "off",
    },
  },
});
