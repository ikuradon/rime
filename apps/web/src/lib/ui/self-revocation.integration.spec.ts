// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/no-conditional-expect -- Exercise both clients and the real registration gateway.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { revokeDevice } from "../account/index.ts";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { STORES, currentDevicePublicKey } from "../storage/index.ts";
import { bytes, hex, rawGet, rawPut } from "../storage/test-support.ts";
import { revokeCurrent } from "../worker/revoked.ts";
import { boot } from "./account-flow.ts";
import { AppState } from "./app.svelte.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import { SelfRevoked } from "./self-revocation.ts";
import * as pageRuntime from "./runtime.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(7);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

test.skipIf(!available).each([
  { entry: "page", invite: 0 },
  { entry: "push", invite: 1 },
  { entry: "poll", invite: 2 },
  { entry: "visibilitychange", invite: 3 },
  { entry: "pageshow", invite: 4 },
  { entry: "resume", invite: 5 },
  { entry: "resume-reserved", invite: 6 },
] as const)(
  "$entry closes the still-held reservation of an unbound revoked device and permits a new key",
  async ({ entry, invite }) => {
    stubStorage();
    const host = await registerOwner(server, invite);
    const requests: string[] = [];
    const rt = await browser(server, (input, options) => {
      requests.push(`${options?.method ?? "GET"} ${new URL(requestUrl(input)).pathname}`);
      return server.forward(input, options);
    });
    const joining = required(await startJoining(rt), "new recipient");
    const key = joining.attempt.key.publicKey;
    const foreground =
      entry === "visibilitychange" || entry === "pageshow"
        ? await startForegroundPage(rt)
        : undefined;
    try {
      const offers = await addDevice(host, joining.invite, "Pending", "browser");
      try {
        const old = hex(21);
        const operation = {
          kind: `${rt.origin} ${key} POST /v1/enrollments`,
          opId: old,
          detail: bytes(8),
          createdAt: 0,
        };
        await rawPut(rt.db, STORES.ops, old, operation);
        await revokeDevice(host.api, key);
        requests.length = 0;
        const push = { type: "revoked", account_id: host.accountId, device_key: key } as const;
        // oxlint-disable-next-line vitest/no-conditional-in-test -- Run the same storage assertions for the two real entry points.
        if (entry === "push") expect(await revokeCurrent(rt, push)).toBe(true);
        if (foreground !== undefined) {
          foreground.wake(entry);
          await expect.poll(() => foreground.app.phase).toBe("revoked");
        } else if (entry === "poll")
          await expect(pollJoining(rt, joining.attempt)).rejects.toBeInstanceOf(SelfRevoked);
        else if (entry === "resume" || entry === "resume-reserved") {
          // Another join page resumes while the first attempt still holds the registration lock:
          // with the saved key, or with only the reservation in the database.
          const resumed =
            entry === "resume" ? startJoining(rt, joining.attempt.key) : startJoining(rt);
          await expect(resumed).rejects.toBeInstanceOf(SelfRevoked);
        } else expect(await boot(rt)).toEqual({ kind: "revoked" });
        const verifiedRequests = [
          ...(entry === "poll" ? ["GET /v1/devices/self/enrollments"] : []),
          "GET /v1/devices/self/revocation",
        ];
        expect(requests).toEqual(verifiedRequests);
        expect(
          await rawGet(rt.db, STORES.meta, `device-revoked:${rt.origin}:${key}`),
        ).toMatchObject({
          account: host.accountId,
        });
        expect(await currentDevicePublicKey(rt.db)).toBe(key);
        expect(await rawGet(rt.db, STORES.meta, "registration-reservation")).toBeUndefined();
        expect(await rawGet(rt.db, STORES.meta, "registration-owner")).toMatchObject({
          held: false,
        });
        expect(await rawGet(rt.db, STORES.deviceAccounts, key)).toBeUndefined();
        expect(await rawGet(rt.db, STORES.ops, old)).toEqual(operation);
        await expect(joining.attempt.finishBrowser(navigator.storage, true)).rejects.toBeDefined();
        expect(requests).toEqual(verifiedRequests);
      } finally {
        await offers.finish();
      }
      await joining.attempt.releaseLease();
      const fresh = await Registration.start(rt, { kind: "dkg", name: "Fresh after revocation" });
      try {
        expect(await currentDevicePublicKey(rt.db)).not.toBe(key);
        expect(await rawGet(rt.db, STORES.deviceKeys, key)).toBeDefined();
      } finally {
        await fresh.free();
      }
    } finally {
      foreground?.close();
      await joining.attempt.releaseLease();
      joining.attempt.free();
      joining.attempt.key.free();
      host.key.free();
      host.rt.db.close();
      rt.db.close();
    }
  },
  30_000,
);

async function startForegroundPage(rt: pageRuntime.Runtime) {
  const page = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", document);
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  const load = vi.spyOn(pageRuntime, "runtime").mockResolvedValue(rt);
  const app = new AppState();
  await app.init();
  return {
    app,
    wake(type: string) {
      (type === "pageshow" ? page : document).dispatchEvent(new Event(type));
    },
    close() {
      app.close();
      load.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}
