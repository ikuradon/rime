/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
import { expect } from "@playwright/test";
import { jobAfter, requestSignature, stage, test, twoDevices, verifySignature } from "./flow.mjs";
import { webOrigin } from "./server.mjs";
import { button, createKit, front, link, recover, rejectMissingLog } from "./browser.mjs";

async function protocolRefusal(server, protocol) {
  const before = server.state();
  const response = await fetch(`${webOrigin}/v1/sessions`, {
    headers: { "X-Rime-Protocol": String(protocol) },
  });
  expect(response.status).toBe(503);
  expect((await response.json()).error.code).toBe("unavailable");
  expect(server.state()).toEqual(before);
}

/**
 * t521: wakes the old worker at the moment the new one has installed, as a message or a push of any origin can. In
 * Chromium the swap then stalls (measured: 15 of 16) unless the product finishes it.
 */
function wakeDuringSwap(page) {
  return page.addInitScript(async () => {
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.addEventListener("updatefound", () => {
      const { active, installing } = registration;
      installing.addEventListener("statechange", () => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a service worker
        if (installing.state === "installed") active?.postMessage("rime.cleanup-notifications");
      });
    });
  });
}

/** The instances of the notices with this text that the device shows, without those in `earlier`. */
async function notices(phone, text, earlier = []) {
  const worker = phone.context.serviceWorkers().at(-1);
  const shown = await worker.evaluate(async () =>
    (await globalThis.registration.getNotifications()).map(({ body, data }) => ({
      body,
      instance: data.instance,
    })),
  );
  return shown
    .filter(({ body, instance }) => body === text && !earlier.includes(instance))
    .map(({ instance }) => instance);
}

/**
 * The first API 2 release: the one before the current sync rules (scripts/c3-previous-rules.mjs). Every stage before
 * `newRules` serves it. With two releases a phone could swap its worker twice, and lose the push that meets the swap.
 */
const PREVIOUS_SERVER = process.env["RIME_C3_PREVIOUS_SERVER"];
const PREVIOUS_WEB = process.env["RIME_C3_PREVIOUS_WEB"];
const NEW_VERSION = "Rime が新しくなりました。一度開くと更新が終わり、署名を再開します。";
const NEUTRAL = "要求を受け取りました。開くと状況を確認できます";

/**
 * t533: the server has newer sync rules than both installed apps, as after a deployment. The first phone still holds
 * its page in memory (t548); on the second one Rime is closed.
 */
async function newRules({ server, client, first, second, publicKey }) {
  const { page } = first.phone;
  // Not a load, which would look for a new worker by itself.
  await link(page, "端末").click();
  await button(page, "端末を追加する").click();
  const name = page.getByRole("dialog", { name: "端末を追加" }).getByLabel("名前", { exact: true });
  await name.fill("Unsent name");
  await front(page, false);
  // Not a page of this origin: its navigation would fetch the new worker by itself.
  await second.phone.page.goto("about:blank");
  await server.restart("default");
  await server.serveBuilds("default");
  await client.reconnect();
  // The server refuses the first phone's write. Once opened, that phone writes under the new rules.
  await toldOnce({
    server,
    client,
    ...first,
    label: "C3 new rules",
    publicKey,
    open: (installed) => broughtBack(first.phone, installed),
  });
  await renewedOnce(page, name);
  // So the second one already fails when it reads the log.
  await toldOnce({
    server,
    client,
    ...second,
    label: "C3 newer record",
    publicKey,
    open: (installed) => second.phone.ready(second.owner, installed),
  });
}

/** Marks the document, to see whether a later one took its place. */
const mark = (page) =>
  page.evaluate(() => {
    globalThis.sameDocument = true;
  });
const marked = (page) => page.evaluate(() => globalThis.sameDocument === true);

/** t548: the page comes to the front as it was, with no load. That alone brings the new worker. */
async function broughtBack({ page, version }, installed) {
  await mark(page);
  await front(page, true);
  await expect
    .poll(() => version() !== undefined && version() !== installed, {
      message: "The old page asked for the new worker",
    })
    .toBe(true);
}

/** t548: the old page stays while it has unsent input. With nothing to lose, its next return loads it anew, once. */
async function renewedOnce(page, name) {
  expect(await marked(page)).toBe(true);
  await expect(name).toHaveValue("Unsent name");
  await name.fill("");
  await front(page, false);
  await front(page, true);
  await expect.poll(() => marked(page).catch(() => true)).toBe(false);
  await expect(page.getByRole("heading", { level: 1, name: "端末" })).toBeVisible();
  await mark(page);
  await front(page, false);
  await front(page, true);
  // Longer than the wait after a return.
  await page.waitForTimeout(5000);
  expect(await marked(page)).toBe(true);
}

/** One request to a phone that is not in use: the new version is told once, and opening Rime signs what waits. */
async function toldOnce({ server, client, phone, owner, label, publicKey, open }) {
  const installed = phone.version();
  const { request, job } = await requestSignature(server, client, label);

  // Requests before the deployment can have left the same neutral text.
  const earlier = await notices(phone, NEUTRAL);
  const neutral = () => notices(phone, NEUTRAL, earlier);

  await phone.deliver(job);
  await expect.poll(() => notices(phone, NEW_VERSION), { message: label }).toHaveLength(1);
  const told = await notices(phone, NEW_VERSION);
  // The server asks again every 15 s while the request waits. Each answer has to be there before the next push:
  // two pushes of one request at the same moment are not what a phone gets.
  await phone.deliver(job);
  await expect.poll(neutral).toHaveLength(1);
  const [shown] = await neutral();
  await phone.deliver(job);
  await expect.poll(neutral).toEqual([expect.not.stringContaining(shown)]);
  expect(await notices(phone, NEW_VERSION)).toEqual(told);
  expect(phone.version()).toBe(installed);
  expect(server.latest(client.key).signed).toBe(0);

  await open(installed);
  await phone.deliver(job);
  await verifySignature(server, client, request, publicKey, owner);
}

test.describe("cutover", () => {
  test.use({ protocol: "legacy" });

  test("upgrade the legacy browser profiles and kit through a guarded switch", migration);
});

// oxlint-disable-next-line eslint/max-lines-per-function -- Observe the same store before and after switching.
async function migration({ world }) {
  const { server } = world;
  const oldFile = server.kitPath("legacy.rime");
  const { first, second, owner, paired, client, keys } = await twoDevices(world, (ownerDevice) =>
    stage("save a kit using the API 1 product", async () => {
      await createKit(ownerDevice.page, await world.kitPage(), oldFile);
    }),
  );
  const oldKit = server.membership().find(({ kit }) => kit !== null);
  const publicKey = keys.find(({ purpose }) => purpose === "user").key;
  const versions = [first.version(), second.version()];
  const legacy = await stage(
    "refuse shared startup with a live legacy job and drain it",
    async () => {
      const { request, job } = await requestSignature(server, client, "C3 legacy signature");
      await expect(server.restart("default")).rejects.toThrow("rime-server exited with code 1");
      await server.restart("legacy");
      await client.reconnect();
      await first.deliver(job);
      const finished = await verifySignature(server, client, request, publicKey, owner.key);
      return { request, finished };
    },
  );

  await stage("refuse mismatched products and then roll back an unmarked store", async () => {
    // Leave the browser profiles and their registrations intact during the restart.
    await Promise.all([
      first.page.goto(`${webOrigin}/healthz`),
      second.page.goto(`${webOrigin}/healthz`),
    ]);
    const mismatch = await world.newDevice();
    await server.restart("default");
    await protocolRefusal(server, 1);
    await mismatch.page.goto(webOrigin);
    await expect(mismatch.page.getByRole("alert")).toContainText("アプリとサーバの版が合いません");
    await server.restart("legacy");
    await server.serveBuilds("default", PREVIOUS_WEB);
    await protocolRefusal(server, 2);
    await mismatch.page.reload();
    await expect(mismatch.page.getByRole("alert")).toContainText("アプリとサーバの版が合いません");
  });

  await stage("update both profiles, keep A and B, and verify the existing client", async () => {
    await server.restart("default", PREVIOUS_SERVER);
    await server.serveBuilds("default", PREVIOUS_WEB);
    await Promise.all([wakeDuringSwap(first.page), wakeDuringSwap(second.page)]);
    await Promise.all([first.ready(owner.key, versions[0]), second.ready(paired.key, versions[1])]);
    await client.reconnect();
    const { request, job } = await requestSignature(server, client, "C3 migrated signature");
    await second.deliver(job);
    await expect.poll(() => server.latest(client.key).state).toBe("completed");
    expect(server.latest(client.key).signed).toBe(1);
    await verifySignature(server, client, request, publicKey, paired.key);
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys)).toBe(true);
  });

  await stage("verify the old decision is replayed without another A signature", async () => {
    const previous = server.latest(client.key).job;
    await client.replay(legacy.request);
    await second.deliver(await jobAfter(server, client, previous));
    await expect.poll(() => server.latest(client.key).state).toBe("completed");
    const replayed = server.latest(client.key);
    expect(replayed.response === legacy.finished.response).toBe(true);
    expect(replayed.signed).toBe(0);
    expect(client.count(legacy.request.id)).toBe(1);
  });

  await stage("new sync rules: one notice, and opening Rime signs the waiting request", () =>
    newRules({
      server,
      client,
      first: { phone: first, owner: owner.key },
      second: { phone: second, owner: paired.key },
      publicKey,
    }),
  );

  await stage("open the existing file in the updated kit and confirm self-revocation", async () => {
    const restored = await world.newDevice();
    const before = server.state();
    await rejectMissingLog(restored.page, oldFile);
    expect(server.state()).toEqual(before);
    expect(server.membership().find(({ key }) => key === oldKit.key)?.state).toBe("active");
    await recover(restored, oldFile);
    await expect
      .poll(() => server.membership().find(({ key }) => key === oldKit.key)?.state)
      .toBe("revoked");
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys)).toBe(true);
  });

  await stage("keep the startup gate after a shared write", async () => {
    await expect(server.restart("legacy")).rejects.toThrow("rime-server exited with code 1");
    await server.restart("default");
    expect(JSON.stringify(server.keys()) === JSON.stringify(keys)).toBe(true);
  });
}
