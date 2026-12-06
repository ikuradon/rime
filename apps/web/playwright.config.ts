// シートの部品の試験（docs/ui-sheets.md 6.3 の UI-S1 のゲート）。Playwright は開発用の依存で、製品には入らない。
// 試しのページは試験用のビルドだけにあるので、二つのビルドを target/ に作ってから動かす（`pnpm run test:ui`）:
// - shipping: `VITE_RIME_UI_HARNESS=1` だけ（離脱の確かめは出荷と同じく無効）。
// - leave: さらに `VITE_RIME_LEAVE_CONFIRM=1`（試験用のビルドの印。4.4）。
// - probe: `VITE_RIME_UI_HARNESS=1` と `VITE_RIME_NOTIFICATION_PROBE=1`（通知の診断の検証のビルド。UI-S2 のゲート）。
// - bfcache: shipping と同じビルドを、BFCache に入れる配信（`no-store` なし）と、BFCache を止めない Chromium で動かす
//   （文書を実際に離れて戻ったときのページの寿命。UI-S4 のレビュー t279 の F2）。
// - bfcache-api1: bfcache と同じ配信・Chromium で、ビルドだけ `VITE_RIME_JOB_PROTOCOL=1`（版 1）にしたもの。SAS の
//   BFCache からの復元の試験（devices-sas-bfcache-build）専用。既定の版 2 のページは、文書を離れるときの診断の書込みなどで
//   BFCache に入れたり入れなかったりする（`pageshow.persisted` が決まらない）ので、復元の経路をいつも通す試験は版 1 のビルドで動かす。
//   版 2 の既定のビルドでは、復元されても されなくても成り立つ不変条件を devices-sas-default-bfcache-build が確かめる。
// 配信のポートは、`RIME_UI_PORT_BASE` から五つ続ける（既定は 4310: shipping=4310・leave=4311・probe=4312・bfcache=4313・bfcache-api1=4314）。
// 並行して動く別の作業の木どうしで、同じポートを取り合わないための指定。CI は指定せず、既定のまま。
import { defineConfig } from "@playwright/test";

const DEFAULT_PORT_BASE = 4310;
const PORT_COUNT = 5;

/** `RIME_UI_PORT_BASE`（未指定なら既定）。五つ続けて使うので、1024 以上で 65535 に収まる整数だけ受ける。 */
function portBase(): number {
  const raw = process.env["RIME_UI_PORT_BASE"];
  if (raw === undefined || raw === "") return DEFAULT_PORT_BASE;
  const base = Number(raw);
  if (!Number.isInteger(base) || base < 1024 || base + PORT_COUNT - 1 > 65_535)
    throw new Error(
      `RIME_UI_PORT_BASE must be an integer from 1024 to ${65_535 - PORT_COUNT + 1}: ${raw}`,
    );
  return base;
}

const base = portBase();
const [shippingPort, leavePort, probePort, bfcachePort, bfcacheApi1Port] = [
  base,
  base + 1,
  base + 2,
  base + 3,
  base + 4,
];
const shipping = `http://127.0.0.1:${shippingPort}`;
const leave = `http://127.0.0.1:${leavePort}`;
const probe = `http://127.0.0.1:${probePort}`;
const bfcache = `http://127.0.0.1:${bfcachePort}`;
const bfcacheApi1 = `http://127.0.0.1:${bfcacheApi1Port}`;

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
      command: `node e2e/serve.mjs ../../target/ui-harness/build ${shippingPort}`,
      url: `${shipping}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: `node e2e/serve.mjs ../../target/ui-leave/build ${leavePort}`,
      url: `${leave}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: `node e2e/serve.mjs ../../target/ui-probe/build ${probePort}`,
      url: `${probe}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: `node e2e/serve.mjs ../../target/ui-harness/build ${bfcachePort} cache`,
      url: `${bfcache}/ui-harness`,
      reuseExistingServer: false,
    },
    {
      command: `node e2e/serve.mjs ../../target/ui-bfcache-api1/build ${bfcacheApi1Port} cache`,
      url: `${bfcacheApi1}/ui-harness`,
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
      testIgnore: /devices-sas-bfcache-build\.spec\.ts/u,
    },
    {
      name: "bfcache-api1",
      use: {
        baseURL: bfcacheApi1,
        channel: "chromium",
        launchOptions: { ignoreDefaultArgs: ["--disable-back-forward-cache"] },
      },
      testMatch: /devices-sas-bfcache-build\.spec\.ts/u,
    },
  ],
});
