/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
// t502: a client connects by nostrconnect:// on the product built with no flags. The client is nostr-tools; the
// Relay is reached at `/relay/`, the spelling some clients rewrite a Relay URL to.
import { expect } from "@playwright/test";
import {
  firstRelayAnswer,
  nostrConnectClient,
} from "../../../packages/crypto-interop/tools/nostrconnect-client.ts";
import { button, register } from "./browser.mjs";
import { jobAfter, signsPostsAndAsksTheRest, stage, test } from "./flow.mjs";
import { relayUrl, webOrigin } from "./server.mjs";

async function paste(page, uri) {
  const sheet = page.getByRole("dialog", { name: "アプリをつなぐ" });
  await sheet.getByLabel("nostrconnect://", { exact: true }).fill(uri);
  await button(sheet, "内容を確かめる").click();
  return sheet;
}

test("a pasted nostrconnect:// code connects the client, which then gets a signature", async ({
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
  const client = nostrConnectClient();

  await stage("say why a code whose Relays cannot be used does not connect", async () => {
    const sheet = await paste(page, client.code(["wss://192.0.2.1", "ws://relay.example"]));
    await sheet.getByRole("button", { name: /^つなぐ（基本/u }).click();
    await expect(
      sheet.getByText("Relay のどれも、このサーバーから使えません", { exact: false }),
    ).toBeVisible();
  });

  const slashed = `${relayUrl}/`;
  expect(await firstRelayAnswer(slashed)).toBe('["EOSE","s"]');
  const uri = client.code([slashed]);
  const connecting = client.listen(uri);
  const signer = await stage("approve the code and answer the client", async () => {
    const sheet = await paste(page, uri);
    // Nothing is chosen, and the code asks for `sign_event` with no kind: the preselected scope stays whole.
    await sheet.getByRole("button", { name: /^つなぐ（基本/u }).click();
    await expect(sheet.getByText("接続の応答を確認しました。", { exact: false })).toBeVisible();
    return connecting;
  });
  try {
    await stage("sign for the connected client", async () => {
      const created = Math.floor(Date.now() / 1000);
      const signing = signer.author({ kind: 1, content: "journey", tags: [], created_at: created });
      await device.deliver(await jobAfter(server, client));
      expect(await signing).toBe(server.keys().find(({ purpose }) => purpose === "user").key);
    });
    await stage("sign a post and a reaction with no tap, and ask for the rest", () =>
      signsPostsAndAsksTheRest(server, device, client, (kind) => signer.askKind(kind)),
    );
  } finally {
    await signer.close();
  }
});
