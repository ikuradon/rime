/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
/* oxlint-disable import/max-dependencies -- The scenario composes the product UI, Relay, and Push fixture. */
import { expect, test as playwright } from "@playwright/test";
import { c3Client } from "../../../packages/crypto-interop/tools/c3-client.ts";
import { button, device, pair, register, safariTab } from "./browser.mjs";
import { holdPublication, permissionsArrive } from "./device-list.mjs";
import { startServer, webOrigin } from "./server.mjs";

export const test = playwright.extend({
  protocol: ["default", { option: true }],
  /** "one": the app and the API share an origin. "three": the app, the API and the kit page each have their own. */
  origins: ["one", { option: true }],
  world: async ({ browser, protocol, origins }, use) => {
    const server = await startServer(protocol, origins === "three");
    const contexts = [];
    const clients = [];
    async function newDevice() {
      const result = await device(browser, server);
      contexts.push(result.context);
      return result;
    }
    try {
      await use({
        server,
        newDevice,
        async newTab() {
          const result = await safariTab(browser);
          contexts.push(result.context);
          return result;
        },
        async kitPage() {
          const context = await browser.newContext();
          contexts.push(context);
          return context.newPage();
        },
        async connect(ownerDevice) {
          const client = await connectClient(ownerDevice, server, protocol);
          clients.push(client);
          return client;
        },
      });
    } finally {
      for (const client of clients) client.close();
      try {
        await Promise.all(contexts.map((context) => context.close()));
      } finally {
        await server.close();
      }
    }
  },
});

export function stage(label, action) {
  return test.step(label, action);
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

/** API 2: the scope is chosen before the URI exists, and the app that pastes it needs no approval. */
export async function makeBunkerUri(page, scope) {
  if (scope !== undefined)
    await page.getByRole("radio", { name: new RegExp(`^${scope}`, "u") }).check();
  // With nothing chosen, 「基本」 is preselected.
  await page
    .getByRole("button", { name: new RegExp(`^bunker URI を作る（${scope ?? "基本"}`, "u") })
    .click();
  return page.getByLabel("bunker URI", { exact: true });
}

/** t508: the default scope. Posts and reactions are signed with no tap; profile, follow list and deletion ask. */
export async function signsPostsAndAsksTheRest(server, signer, client, askKind) {
  const expected = [
    [1, "completed", 1],
    [7, "completed", 1],
    [0, "awaiting_approval", 0],
    [3, "awaiting_approval", 0],
    [5, "awaiting_approval", 0],
  ];
  for (const [kind, state, signed] of expected) {
    const before = server.latest(client.key)?.job;
    /* oxlint-disable eslint/no-await-in-loop -- one client, one request at a time */
    await askKind(kind);
    await signer.deliver(await jobAfter(server, client, before));
    await expect
      .poll(() => server.latest(client.key), { message: `kind ${kind}` })
      .toMatchObject({ state, signed });
    /* oxlint-enable eslint/no-await-in-loop */
  }
}

async function connectClient(first, server, protocol) {
  const legacy = protocol === "legacy";
  await first.page.goto(`${webOrigin}/connect`);
  if (legacy) await button(first.page, "bunker URI を作る").click();
  const uri = legacy
    ? first.page.getByLabel("bunker URI", { exact: true })
    : await makeBunkerUri(first.page);
  await expect(uri).toBeVisible();
  const client = await c3Client(await uri.inputValue(), server.relayUrl);
  try {
    await client.ready;
    const request = await client.connect();
    const job = await jobAfter(server, client);
    await first.deliver(job);
    if (legacy) {
      await expect.poll(() => server.latest(client.key).state).toBe("leased");
      const query = new URLSearchParams({
        account: job.account,
        job: job.job,
        deadline: String(job.deadline),
      });
      await first.page.goto(`${webOrigin}/confirm?${query.toString()}`);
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

export async function twoDevices(world, afterRegistration, { slow = false } = {}) {
  const first = await world.newDevice();
  const second = await world.newDevice();
  await stage("register", () => register(first.page));
  const [owner] = world.server.membership();
  if (afterRegistration) await afterRegistration(first);
  const held = slow ? await holdPublication(first.page) : undefined;
  await stage("pair by SAS", () => pair(first.page, second.page, slow));
  if (held)
    await stage("the new device waits for its permissions and gets them by itself", () =>
      permissionsArrive(second.page, held),
    );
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

export async function requestSignature(server, client, label, kind) {
  const before = server.latest(client.key).job;
  const request = await client.sign(label, kind);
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
