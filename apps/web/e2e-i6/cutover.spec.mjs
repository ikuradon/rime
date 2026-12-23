/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
import { expect } from "@playwright/test";
import { jobAfter, requestSignature, stage, test, twoDevices, verifySignature } from "./flow.mjs";
import { webOrigin } from "./server.mjs";
import { createKit, recover, rejectMissingLog } from "./browser.mjs";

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
    await server.serveBuilds("default");
    await protocolRefusal(server, 2);
    await mismatch.page.reload();
    await expect(mismatch.page.getByRole("alert")).toContainText("アプリとサーバの版が合いません");
  });

  await stage("update both profiles, keep A and B, and verify the existing client", async () => {
    await server.restart("default");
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
