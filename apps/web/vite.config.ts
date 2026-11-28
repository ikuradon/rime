import { defineConfig, lazyPlugins } from "vite-plus";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { recoveryOrigins } from "./src/lib/account/recovery-origin.ts";
import { connectSrc, observabilityBuild } from "./src/lib/observability/build-config.ts";

const { webOrigin, kitOrigin } = recoveryOrigins(
  process.env["PUBLIC_RIME_WEB_ORIGIN"],
  process.env["PUBLIC_RIME_KIT_ORIGIN"],
);

// 開発・検証用の観測（Sentry）。`PUBLIC_RIME_OBS_BUILD=1` のときだけ SDK をバンドルに入れ、
// そのときだけ DSN の origin を connect-src に足す。既定（フラグなし）はどちらも変わらない。
const observability = observabilityBuild(
  process.env["PUBLIC_RIME_OBS_BUILD"],
  process.env["PUBLIC_RIME_OBS_SENTRY_DSN"],
);

type Config = NonNullable<Parameters<typeof sveltekit>[0]>;
type Directives = NonNullable<NonNullable<Config["csp"]>["directives"]>;

// 秘密を扱う専用のオリジン（設計書 1 章）。サードパーティのスクリプト・フォント・画像は読み込まない。
// SvelteKit はスクリプトのハッシュを入れた <meta http-equiv> を出す。静的ホストでは同じ内容を
// HTTP ヘッダーでも付け、さらに `frame-ancestors 'none'`（meta では効かない）を足すこと。
const directives: Directives = {
  "default-src": ["none"],
  "script-src": ["self", "wasm-unsafe-eval"],
  "style-src": ["self"],
  // API は同じオリジン。Relay への接続は SW・サーバが行い、画面は行わない。
  "connect-src": connectSrc(observability),
  "img-src": ["self", "data:"],
  "manifest-src": ["self"],
  "worker-src": ["self"],
  "base-uri": ["none"],
  "form-action": ["none"],
};

const test = {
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
    {
      extends: "./vite.config.ts",
      // Svelte を DOM 側（browser 条件）で解決して、画面を jsdom に描画する。
      resolve: { conditions: ["browser"] },
      test: {
        name: "components",
        environment: "jsdom",
        include: ["src/**/*.svelte.{test,spec}.{js,ts}"],
      },
    },
  ],
};

export default defineConfig(({ command }) => ({
  define: {
    RIME_WEB_ORIGIN: JSON.stringify(webOrigin),
    RIME_KIT_ORIGIN: JSON.stringify(kitOrigin),
    RIME_OBS_BUILD: JSON.stringify(observability.enabled),
    RIME_OBS_DSN: JSON.stringify(observability.dsn),
    RIME_NOTIFICATION_PROBE: JSON.stringify(process.env["VITE_RIME_NOTIFICATION_PROBE"] === "1"),
  },
  server: {
    port: 5173,
    strictPort: true,
    // rime-server owns the kit's CORS allowlist, even through the dev proxy.
    cors: false,
    // 開発サーバーが rime-wasm の生成物（.wasm）を配れるようにする。
    fs: { allow: ["../../crates/rime-wasm/pkg"] },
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
        // 自動登録は使わない。機能の検査を通ったあとに routes/+layout.svelte が登録する。
        serviceWorker: { register: false },
        // 開発サーバーは Vite が style を差し込むので、CSP は作ったものにだけ付ける。
        ...(command === "build" ? { csp: { mode: "hash" as const, directives } } : {}),
      }),
    ]) ?? [],
  test,
}));
