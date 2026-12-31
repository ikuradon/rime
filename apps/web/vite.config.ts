import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig, lazyPlugins } from "vite-plus";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { recoveryOrigins } from "./src/lib/account/recovery-origin.ts";
import { validateJobProtocol } from "./src/lib/api/protocol-build.ts";
import {
  connectSrc,
  observabilityBuild,
  type Origin,
} from "./src/lib/observability/build-config.ts";

const { webOrigin, kitOrigin, apiOrigin } = recoveryOrigins(
  process.env["PUBLIC_RIME_WEB_ORIGIN"],
  process.env["PUBLIC_RIME_KIT_ORIGIN"],
  process.env["PUBLIC_RIME_API_ORIGIN"],
);
// The canonical origin above is a CSP host source. SvelteKit models a finite hostname grammar.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const apiSource = apiOrigin as Origin | null;

// 開発・検証用の観測（Sentry）。`PUBLIC_RIME_OBS_BUILD=1` のときだけ SDK をバンドルに入れ、
// そのときだけ DSN の origin を connect-src に足す。既定（フラグなし）はどちらも変わらない。
const observability = observabilityBuild(
  process.env["PUBLIC_RIME_OBS_BUILD"],
  process.env["PUBLIC_RIME_OBS_SENTRY_DSN"],
);

// シートの部品の試しのページ（`/ui-harness`）と、文書の離脱の確かめ（beforeunload）は、試験用のビルドの印が
// あるときだけ入れる（docs/ui-sheets.md 4.4・6.1）。製品のビルドに入らないことは scripts/check-ui-harness.mjs が
// 確かめる。試験用のビルドは別の出力先（`RIME_WEB_BUILD_DIR`）に作り、製品の build/ を上書きしない。
const uiHarness = process.env["VITE_RIME_UI_HARNESS"] === "1";
const leaveConfirm = process.env["VITE_RIME_LEAVE_CONFIRM"] === "1";
const buildDir = process.env["RIME_WEB_BUILD_DIR"] ?? "build";
// このビルドの ID（SvelteKit の版の名前と同じ値）。診断の行と保存の印が、どのビルドが書いたかを持つ。
const buildId = String(Date.now());

// L50 の書き手の門（src/lib/signer/client-metadata-gate.ts）は環境変数を読まず、試験は vi.mock で値を注入する。
// 前の設計の試験用の変数がビルドの環境（親のプロセスや mode 別の dotenv）に残っていても、Vite が
// import.meta.env の一式として SW・クライアントに埋め込まないよう、Vite が環境ファイルを解決した後の公開の環境
// から外す（I6 PR 2、t291 の指摘 3 と再レビューの指摘 1）。成果物は scripts/check-client-metadata-gate.mjs と
// scripts/check-client-metadata-gate-env.mjs が確かめる。
const retiredPublicEnv = "VITE_RIME_SHARED_CLIENT_METADATA";
delete process.env[retiredPublicEnv];
const dropRetiredPublicEnv = {
  name: "rime:drop-retired-public-env",
  configResolved(config: { env: Record<string, unknown> }) {
    delete config.env[retiredPublicEnv];
  },
};

// The guard of the start in app.html (t578) comes in by its hash, beside the one SvelteKit adds for its own script.
const guard = /<script>([\s\S]*?)<\/script>/u.exec(
  readFileSync(new URL("src/app.html", import.meta.url), "utf8"),
)?.[1];
if (guard === undefined) throw new Error("app.html has no guard");
const guardHash = `sha256-${createHash("sha256").update(guard).digest("base64")}` as const;

type Config = NonNullable<Parameters<typeof sveltekit>[0]>;
type Directives = NonNullable<NonNullable<Config["csp"]>["directives"]>;

// 秘密を扱う専用のオリジン（設計書 1 章）。サードパーティのスクリプト・フォント・画像は読み込まない。
// SvelteKit はスクリプトのハッシュを入れた <meta http-equiv> を出す。静的ホストでは同じ内容を
// HTTP ヘッダーでも付け、さらに `frame-ancestors 'none'`（meta では効かない）を足すこと。
const directives: Directives = {
  "default-src": ["none"],
  "script-src": ["self", "wasm-unsafe-eval", guardHash],
  "style-src": ["self"],
  // API は同じオリジンか、ビルドで分けた API の origin。Relay への接続はサーバが行い、アプリは行わない。
  "connect-src": connectSrc(observability, apiSource),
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

// WebKit は、`<link rel="modulepreload">` で届かなかったファイルを、文書を読み込み直しても失敗のまま扱う。Vite が
// `import()` の前に JS のリンクを足すと、つながった後も画面が開かない（t568。scripts/check-module-preload.mjs）。
const build = { modulePreload: false } as const;

export default defineConfig(({ command }) => ({
  define: {
    RIME_WEB_ORIGIN: JSON.stringify(webOrigin),
    RIME_KIT_ORIGIN: JSON.stringify(kitOrigin),
    RIME_API_ORIGIN: JSON.stringify(apiOrigin),
    RIME_BUILD_ID: JSON.stringify(buildId),
    RIME_OBS_BUILD: JSON.stringify(observability.enabled),
    RIME_OBS_DSN: JSON.stringify(observability.dsn),
    RIME_NOTIFICATION_PROBE: JSON.stringify(process.env["VITE_RIME_NOTIFICATION_PROBE"] === "1"),
    RIME_UI_HARNESS: JSON.stringify(uiHarness),
    RIME_LEAVE_CONFIRM: JSON.stringify(leaveConfirm),
    // R1d-2 本体の試し: SW の push の処理の中の承認の知らせを落とす（試験用のビルドだけ。`check-ui-harness.mjs`）。
    RIME_PUSH_DELIVERY_DROP: JSON.stringify(
      uiHarness && process.env["VITE_RIME_PUSH_DELIVERY_DROP"] === "1",
    ),
  },
  server: {
    port: 5173,
    strictPort: true,
    // rime-server owns the CORS allowlist, even through the dev proxy.
    cors: false,
    // 開発サーバーが rime-wasm の生成物（.wasm）を配れるようにする。
    fs: { allow: ["../../crates/rime-wasm/pkg"] },
    proxy: { "/v1": "http://127.0.0.1:8080" },
  },
  // `lazyPlugins` returns undefined when Vite+ only lints/formats; `?? []` keeps
  // the type compatible with `exactOptionalPropertyTypes`.
  plugins: [
    validateJobProtocol(),
    ...(lazyPlugins(() => [
      dropRetiredPublicEnv,
      sveltekit({
        compilerOptions: {
          // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
          runes: ({ filename }) =>
            filename.split(/[/\\]/u).includes("node_modules") ? undefined : true,
        },
        // SPA: every route falls back to index.html (see src/routes/+layout.ts).
        adapter: adapter({ fallback: "index.html", pages: buildDir, assets: buildDir }),
        version: { name: buildId },
        // 自動登録は使わない。機能の検査を通ったあとに routes/+layout.svelte が登録する。
        serviceWorker: { register: false },
        // 開発サーバーは Vite が style を差し込むので、CSP は作ったものにだけ付ける。
        ...(command === "build" ? { csp: { mode: "hash" as const, directives } } : {}),
      }),
    ]) ?? []),
  ],
  build,
  test,
}));
