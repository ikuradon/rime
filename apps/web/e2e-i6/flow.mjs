/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
/* oxlint-disable import/max-dependencies -- The scenario composes the product UI, Relay, and Push fixture. */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test as playwright } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, device, pair, register } from "./browser.mjs";
import { relayUrl, startServer, webOrigin } from "./server.mjs";

export const test = playwright.extend({
  protocol: ["shared", { option: true }],
  world: async ({ browser, protocol }, use) => {
    const server = await startServer(protocol);
    const contexts = [];
    let client;
    async function newDevice() {
      const result = await device(browser, server);
      contexts.push(result.context);
      return result;
    }
    try {
      await use({
        server,
        newDevice,
        async kitPage() {
          const context = await browser.newContext();
          contexts.push(context);
          return context.newPage();
        },
        async connect(ownerDevice) {
          client = await connectClient(ownerDevice, server, protocol);
          return client;
        },
      });
    } finally {
      client?.close();
      try {
        await Promise.all(contexts.map((context) => context.close()));
      } finally {
        await server.close();
      }
    }
  },
});

export function stage(label, action) {
  return test.step(label, () => {
    appendFileSync(
      join(process.env["CARGO_TARGET_DIR"], "i6-c3/diagnostics/stages.log"),
      `${new Date().toISOString()} ${test.info().title} | ${label}\n`,
    );
    return action();
  });
}

export async function jobAfter(server, client, previous) {
  await expect
    .poll(
      () => {
        const job = server.latest(client.key);
        return Boolean(job && job.job !== previous && job.state === "queued");
      },
      { message: "A new Relay request reached the real server" },
    )
    .toBe(true);
  return server.latest(client.key);
}

async function connectClient(first, server, protocol) {
  await first.page.goto(`${webOrigin}/connect`);
  await button(first.page, "bunker URI を作る").click();
  const uri = first.page.getByLabel("bunker URI", { exact: true });
  await expect(uri).toBeVisible();
  const client = await c3Client(await uri.inputValue(), relayUrl);
  try {
    await client.ready;
    const request = await client.connect();
    const job = await jobAfter(server, client);
    await first.deliver(job);
    await expect
      .poll(() => server.latest(client.key).state)
      .toBe(protocol === "shared" ? "awaiting_approval" : "leased");
    const query = new URLSearchParams({
      account: job.account,
      job: job.job,
      deadline: String(job.deadline),
    });
    await first.page.goto(`${webOrigin}/confirm?${query.toString()}`);
    if (protocol === "shared") {
      await first.page.getByRole("radio", { name: /^基本/u }).check();
      await first.page.getByRole("button", { name: /^つなぐ（基本/u }).click();
    } else {
      await first.page.getByRole("switch", { name: "イベントに署名する", exact: true }).check();
      await first.page.getByLabel("署名を許す kind").fill("1");
      await button(first.page, "承認する").click();
    }
    await expect.poll(() => server.latest(client.key).state).toBe("completed");
    await expect.poll(() => client.connected(request)).toBe(true);
    expect(client.count(request)).toBe(1);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function twoDevices(world, afterRegistration) {
  const first = await world.newDevice();
  const second = await world.newDevice();
  await stage("register", () => register(first.page));
  const [owner] = world.server.membership();
  if (afterRegistration) await afterRegistration(first);
  await stage("pair by SAS", () => pair(first.page, second.page));
  const paired = world.server
    .membership()
    .find(({ key, kit }) => key !== owner.key && kit === null);
  expect(Boolean(paired), "A second browser device was enrolled").toBe(true);
  await stage("control and register Push on both browsers", () =>
    Promise.all([first.ready(owner.key), second.ready(paired.key)]),
  );
  const client = await stage("connect and permit kind 1", () => world.connect(first));
  const keys = world.server.keys();
  expect(keys.length).toBe(2);
  expect(client.signer === keys.find(({ purpose }) => purpose === "signer")?.key).toBe(true);
  return { first, second, owner, paired, client, keys };
}

export async function requestSignature(server, client, label) {
  const before = server.latest(client.key).job;
  const request = await client.sign(label);
  return { request, job: await jobAfter(server, client, before) };
}

export async function verifySignature(server, client, request, publicKey, owner) {
  await expect
    .poll(() => client.verified(request.id, request.draft, publicKey), {
      message: "NIP-46 response decrypted and A's signature verified independently",
    })
    .toBe(true);
  await expect.poll(() => server.latest(client.key).state).toBe("completed");
  const finished = server.latest(client.key);
  expect(finished.signed).toBe(1);
  expect(finished.response === client.responseId(request.id)).toBe(true);
  if (owner) expect(finished.owner === owner).toBe(true);
  expect(client.count(request.id)).toBe(1);
  return finished;
}
