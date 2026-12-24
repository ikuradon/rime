/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";
import { currentSyncRules } from "../../../packages/api-types/src/sync-rules.ts";
import { requestSignature, stage, test, twoDevices, verifySignature } from "./flow.mjs";
import { kitOrigin, webOrigin } from "./server.mjs";
import { button, createKit, recover, replaceKit, revokeAndKeepKit } from "./browser.mjs";
import { unreachableDeviceList } from "./device-list.mjs";

// t528: the longest journey runs with the API away from both pages, so that no step can lean on a shared origin.
test.describe("three origins", () => {
  test.use({ origins: "three" });

  test(
    "register, pair, sign, revoke and recover from the original kit, with the app, the API and the kit page apart",
    lifecycle,
  );
});

// oxlint-disable-next-line eslint/max-lines-per-function -- Lifecycle assertions follow the product workflow.
async function lifecycle({ world }) {
  const { server } = world;
  const expectedRules = currentSyncRules().rules_id;
  await stage("observe API 2 and the current rules from the unset server", async () => {
    const response = await fetch(`${server.apiOrigin}/v1/server`);
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({ api_version: 2, rules_id: expectedRules });
  });
  const original = server.kitPath("original.rime");
  const replacement = server.kitPath("replacement.rime");
  const { first, second, paired, client, keys } = await twoDevices(
    world,
    (ownerDevice) =>
      stage("save and read back the original kit", async () => {
        await createKit(ownerDevice.page, await world.kitPage(), original);
        await revokeAndKeepKit(ownerDevice.page);
      }),
    { slow: true },
  );
  const oldKit = server.membership().find(({ kit }) => kit !== null);
  expect(Boolean(oldKit), "Original kit is registered").toBe(true);
  const publicKey = keys.find(({ purpose }) => purpose === "user").key;
  await stage("deliver the same Push to both devices and verify one response", async () => {
    const { request, job } = await requestSignature(server, client, "C3 simultaneous delivery");
    await Promise.all([first.deliver(job), second.deliver(job)]);
    await verifySignature(server, client, request, publicKey);
  });

  await stage("an unreadable device list never shows old states as current", () =>
    unreachableDeviceList(first.page),
  );

  await stage("a controlled page load gets the app's no-store header from the server", () =>
    cacheHeaders(first.page),
  );

  await stage("revoke the paired device and reject its next Push", async () => {
    await first.page.goto(`${webOrigin}/devices`);
    await first.page.getByRole("button", { name: new RegExp(`^${paired.name}`, "u") }).click();
    await button(first.page.getByRole("dialog", { name: paired.name }), "失効する").click();
    await button(
      first.page.getByRole("alertdialog", { name: "失効しますか？" }),
      "失効する",
    ).click();
    await expect
      .poll(() => server.membership().find(({ key }) => key === paired.key)?.state)
      .toBe("revoked");
    const { request, job } = await requestSignature(server, client, "C3 revoked device");
    await second.deliver(job);
    await expect.poll(() => server.refusals(paired.key, job.job)).toBeGreaterThan(0);
    // Allow the worker to finish processing the Push and any Relay reply to arrive.
    await delay(1_000);
    expect(server.latest(client.key).state).toBe("queued");
    expect(server.latest(client.key).fence).toBe(0);
    expect(client.count(request.id)).toBe(0);
  });

  const restored = await world.newDevice();
  await stage("open the original kit, recover, and confirm its self-revocation", async () => {
    await recover(restored, original);
    await expect
      .poll(() => server.membership().find(({ key }) => key === oldKit.key)?.state)
      .toBe("revoked");
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys), "Recovery keeps A and B").toBe(
      true,
    );
  });
  await stage("verify the existing client with the recovered signer", async () => {
    await restored.page.goto(webOrigin);
    const fresh = server
      .membership()
      .findLast(({ state, kit }) => state === "active" && kit === null);
    await restored.ready(fresh.key);
    const { request, job } = await requestSignature(server, client, "C3 recovered device");
    await restored.deliver(job);
    await verifySignature(server, client, request, publicKey, fresh.key);
  });
  await stage("save and read back the replacement kit", async () => {
    await restored.page.goto(kitOrigin);
    await replaceKit(restored.page, replacement);
    const newKit = server.membership().find(({ state, kit }) => state === "active" && kit !== null);
    expect(Boolean(newKit && newKit.kit > oldKit.kit), "A new kit generation is active").toBe(true);
  });
  await stage("observe current rules on Web checkpoints and SW appends", () => {
    const marks = server.rulesInLog();
    expect(marks.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["checkpoint", "record"]));
    expect([...new Set(marks.map(({ rules }) => rules))]).toEqual([expectedRules]);
  });
  await stage("the kit names the API, and nothing asked a page's origin for it", async () => {
    const files = await Promise.all([original, replacement].map((path) => readFile(path, "utf8")));
    expect(files.map((file) => JSON.parse(file).server)).toEqual([
      server.apiOrigin,
      server.apiOrigin,
    ]);
    expect(server.strays()).toEqual([]);
  });
}

/**
 * t534: WebKit keeps no page served `no-store` in its back/forward cache. Whether a phone then stays free of the stall is
 * nothing this browser can show: Playwright's pages never enter that cache in WebKit.
 */
async function cacheHeaders(page) {
  const response = await page.goto(`${webOrigin}/connect`);
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  // t569: the worker stands in between and passes the answer of the server on, unchanged.
  expect(response.fromServiceWorker()).toBe(true);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const [asset] = /\/_app\/immutable\/[^"]+\.js/u.exec(await response.text());
  const files = await Promise.all(
    [asset, "/service-worker.js"].map((path) => fetch(webOrigin + path)),
  );
  expect(files.map(({ headers }) => headers.get("cache-control"))).toEqual([
    "public, max-age=31536000, immutable",
    "no-cache",
  ]);
}

test("another device takes over after a stopped service worker loses its lease", async ({
  world,
}) => {
  const { server } = world;
  const { first, second, owner, paired, client, keys } = await twoDevices(world);
  const publicKey = keys.find(({ purpose }) => purpose === "user").key;
  const { request, job } = await stage("receive a new signing request", () =>
    requestSignature(server, client, "C3 lease takeover"),
  );
  const lease = await stage(
    "stop the first worker after claim and before a signing step",
    async () => {
      server.hold(true);
      await first.deliver(job);
      await expect.poll(server.held).toBe(true);
      const leased = server.latest(client.key);
      expect(leased.state).toBe("leased");
      expect(leased.owner === owner.key).toBe(true);
      expect(leased.signed).toBe(0);
      await first.stop();
      server.hold(false);
      return leased;
    },
  );
  await stage("expire the first lease and sign from the other device", async () => {
    await expect
      .poll(() => Math.floor(Date.now() / 1000) >= lease.expires, {
        timeout: 35_000,
        message: "The original server lease expires without altering the database",
      })
      .toBe(true);
    await second.deliver(job);
    const completed = await verifySignature(server, client, request, publicKey, paired.key);
    expect(completed.fence).toBe(lease.fence + 1);
  });
});
