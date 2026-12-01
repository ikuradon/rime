// シートの部品の試験（docs/ui-sheets.md 6.3 の UI-S1 のゲート）。Playwright は開発用の依存で、製品には入らない。
// 試しのページは試験用のビルドだけにあるので、二つのビルドを target/ に作ってから動かす（`pnpm run test:ui`）:
// - shipping: `VITE_RIME_UI_HARNESS=1` だけ（離脱の確かめは出荷と同じく無効）。
// - leave: さらに `VITE_RIME_LEAVE_CONFIRM=1`（試験用のビルドの印。4.4）。
// - probe: `VITE_RIME_UI_HARNESS=1` と `VITE_RIME_NOTIFICATION_PROBE=1`（通知の診断の検証のビルド。UI-S2 のゲート）。
// - bfcache: shipping と同じビルドを、BFCache に入れる配信（`no-store` なし）と、BFCache を止めない Chromium で動かす
//   （文書を実際に離れて戻ったときのページの寿命。UI-S4 のレビュー t279 の F2）。
import { defineConfig } from "@playwright/test";

const shipping = "http://127.0.0.1:4310";
const leave = "http://127.0.0.1:4311";
const probe = "http://127.0.0.1:4312";
const bfcache = "http://127.0.0.1:4313";

export default defineConfig({
  testDir: "e2e",
  outputDir: "../../target/playwright/results",
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  reporter: [["list"]],
  use: { browserName: "chromium", trace: "retain-on-failure" },
  webServer: [
    {
      command: "node e2e/serve.mjs ../../target/ui-harness/build 4310",
      url: `${shipping}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: "node e2e/serve.mjs ../../target/ui-leave/build 4311",
      url: `${leave}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: "node e2e/serve.mjs ../../target/ui-probe/build 4312",
      url: `${probe}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: "node e2e/serve.mjs ../../target/ui-harness/build 4313 cache",
      url: `${bfcache}/ui-harness`,
      reuseExistingServer: false,
    },
  ],
  projects: [
    {
      name: "shipping",
      use: { baseURL: shipping },
      testIgnore: /(?:leave|probe|bfcache)-build\.spec\.ts/u,
    },
    { name: "leave", use: { baseURL: leave }, testMatch: /leave-build\.spec\.ts/u },
    { name: "probe", use: { baseURL: probe }, testMatch: /probe-build\.spec\.ts/u },
    {
      name: "bfcache",
      use: {
        baseURL: bfcache,
        // 新しい headless（`chromium` のチャンネル）でだけ BFCache が効く。
        channel: "chromium",
        launchOptions: { ignoreDefaultArgs: ["--disable-back-forward-cache"] },
      },
      testMatch: /bfcache-build\.spec\.ts/u,
    },
  ],
});
