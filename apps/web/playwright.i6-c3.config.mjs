import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e-i6",
  outputDir: "../../target/i6-c3/results",
  globalTimeout: 300_000,
  timeout: 140_000,
  expect: { timeout: 20_000 },
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: "./e2e-i6/reporter.mjs",
  use: {
    browserName: "chromium",
    channel: "chromium",
    launchOptions: {
      args: [`--ignore-certificate-errors-spki-list=${process.env["RIME_C3_SPKI"]}`],
    },
    trace: { mode: "retain-on-failure", screenshots: false, snapshots: false, sources: false },
    actionTimeout: 20_000,
  },
});
