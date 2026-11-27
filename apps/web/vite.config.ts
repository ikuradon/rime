import { defineConfig, lazyPlugins } from "vite-plus";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { recoveryOrigins } from "./src/lib/account/recovery-origin.ts";

const { webOrigin, kitOrigin } = recoveryOrigins(
  process.env["PUBLIC_RIME_WEB_ORIGIN"],
  process.env["PUBLIC_RIME_KIT_ORIGIN"],
);

export default defineConfig({
  define: {
    RIME_WEB_ORIGIN: JSON.stringify(webOrigin),
    RIME_KIT_ORIGIN: JSON.stringify(kitOrigin),
  },
  server: {
    port: 5173,
    strictPort: true,
    // rime-server owns the kit's CORS allowlist, even through the dev proxy.
    cors: false,
    proxy: { "/v1": "http://127.0.0.1:8080" },
  },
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
