// F9 R-b の製品の Chromium（scripts/test-f9-rb.sh から）。C3 の loopback の fixture を使う。
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e-f9",
  outputDir: "../../target/f9-rb/results",
  timeout: 300_000,
  expect: { timeout: 30_000 },
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: [["list"], ["./e2e-f9/diagnostics.mjs"]],
  use: {
    browserName: "chromium",
    channel: "chromium",
    launchOptions: {
      args: [`--ignore-certificate-errors-spki-list=${process.env["RIME_C3_SPKI"]}`],
    },
    trace: "retain-on-failure",
    actionTimeout: 30_000,
  },
});
