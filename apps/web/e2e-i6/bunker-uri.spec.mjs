/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t507: the API 2 product against the real server, Relay and service worker (docs/ui-sheets.md 4.5). An app that
// pastes the bunker URI connects without a tap; the open sheet shows it with its scope and leads to 「切断」.
import { expect } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, register } from "./browser.mjs";
import { jobAfter, makeBunkerUri, signsPostsAndAsksTheRest, stage, test } from "./flow.mjs";
import { relayUrl, webOrigin } from "./server.mjs";

test("with nothing chosen, a pasted URI signs posts and reactions only; the sheet shows the app and the way to disconnect it", async ({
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
  const uri = await makeBunkerUri(page);
  await expect(uri).toBeVisible();
  const status = sheet.getByTestId("bunker-status");
  await expect(status).toContainText("アプリの接続を待っています");
  const client = await c3Client(await uri.inputValue(), relayUrl);
  try {
    await client.ready;
    const request = await client.connect(null);
    await stage("connect without an approval", async () => {
      await device.deliver(await jobAfter(server, client));
      await expect.poll(() => client.connected(request)).toBe(true);
      expect(server.latest(client.key).state).toBe("completed");
      expect(client.count(request)).toBe(1);
    });
    await stage("show the connected app and its scope in the sheet", async () => {
      await expect(status).toContainText("アプリがつながりました。");
      await expect(status).toContainText("自己申告");
      await expect(
        status.getByText(
          "追加した自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト ほか 1 種類",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(uri).toHaveCount(0);
    });
    await stage("open the app's own sheet with 「切断」", async () => {
      await status.getByRole("link", { name: "許可を見る・切断する" }).click();
      await expect(page).toHaveURL(new RegExp(`sheet=client&c=${client.key.slice(0, 16)}`, "u"));
      await expect(button(page, "切断")).toBeVisible();
    });
    await stage("sign a post and a reaction with no tap, and ask for the rest", () =>
      signsPostsAndAsksTheRest(server, device, client, (kind) => client.askKind(kind)),
    );
  } finally {
    client.close();
  }
});
