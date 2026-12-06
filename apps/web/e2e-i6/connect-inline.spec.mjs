/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t436: the connect sheet's inline approval in the API 2 product against the real server, Relay and service worker
// (docs/ui-sheets.md 4.5). The result text is read from the product's own verified log, not from a classified result.
import { expect } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, register } from "./browser.mjs";
import { jobAfter, stage, test } from "./flow.mjs";
import { relayUrl, webOrigin } from "./server.mjs";

test("an inline allow on the connect sheet shows the verified connection and stops waiting on the spent URI", async ({
  world,
}) => {
  const { server } = world;
  const device = await world.newDevice();
  const { page } = device;
  await stage("register and receive Push", async () => {
    await register(page);
    await device.ready(server.membership()[0].key);
  });
  await page.goto(`${webOrigin}/connect`);
  const sheet = page.getByRole("dialog", { name: "アプリをつなぐ" });
  await button(sheet, "bunker URI を作る").click();
  const uri = sheet.getByLabel("bunker URI", { exact: true });
  await expect(uri).toBeVisible();
  const waiting = sheet.getByText("このシートを開いたままお待ちください。", { exact: false });
  await expect(waiting).toBeVisible();
  const client = await c3Client(await uri.inputValue(), relayUrl);
  try {
    await client.ready;
    const request = await client.connect();
    await stage("defer the real connect request to this sheet", async () => {
      const job = await jobAfter(server, client);
      await device.deliver(job);
      await expect.poll(() => server.latest(client.key).state).toBe("awaiting_approval");
      await expect(
        sheet.getByText("この bunker URI を使った接続の要求が、この端末に届きました。"),
      ).toBeVisible();
    });
    await stage("allow inline and answer the client once", async () => {
      await sheet.getByRole("button", { name: /^つなぐ（最小/u }).click();
      await expect.poll(() => server.latest(client.key).state).toBe("completed");
      await expect.poll(() => client.connected(request)).toBe(true);
      expect(client.count(request)).toBe(1);
    });
    await stage("show the verified connection and no longer wait on the spent URI", async () => {
      const result = sheet.getByTestId("inline-result");
      await expect(result).toContainText("つながりました。クライアントの画面で確かめてください。");
      await expect(result).not.toContainText("処理済み");
      await expect(waiting).toHaveCount(0);
    });
  } finally {
    client.close();
  }
});
