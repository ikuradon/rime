import { defineConfig, lazyPlugins } from "vite-plus";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";

export default defineConfig({
  // `lazyPlugins` returns undefined when Vite+ only lints/formats; `?? []` keeps
  // the type compatible with `exactOptionalPropertyTypes`.
  plugins:
    lazyPlugins(() => [
      sveltekit({
        compilerOptions: {
          // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
          runes: ({ filename }) =>
            filename.split(/[/\\]/u).includes("node_modules") ? undefined : true,
        },
        // SPA: every route falls back to index.html (see src/routes/+layout.ts).
        adapter: adapter({ fallback: "index.html" }),
      }),
    ]) ?? [],
  test: {
    expect: { requireAssertions: true },
    projects: [
      {
        extends: "./vite.config.ts",
        test: {
          name: "server",
          environment: "node",
          include: ["src/**/*.{test,spec}.{js,ts}"],
          exclude: ["src/**/*.svelte.{test,spec}.{js,ts}"],
        },
      },
    ],
  },
});
