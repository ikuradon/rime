// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/no-conditional-expect -- Exercise both clients and the real registration gateway.
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { revokeDevice } from "../account/index.ts";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { STORES, currentDevicePublicKey } from "../storage/index.ts";
import { bytes, hex, rawGet, rawPut } from "../storage/test-support.ts";
import { revokeCurrent } from "../worker/revoked.ts";
import { boot } from "./account-flow.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(2);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

test.skipIf(!available).each([
  { entry: "page", invite: 0 },
  { entry: "push", invite: 1 },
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
        expect(await boot(rt)).toEqual({ kind: "revoked" });
        expect(requests).toEqual(["GET /v1/devices/self/revocation"]);
        expect(await currentDevicePublicKey(rt.db)).toBe(key);
        expect(await rawGet(rt.db, STORES.meta, "registration-reservation")).toBeUndefined();
        expect(await rawGet(rt.db, STORES.meta, "registration-owner")).toMatchObject({
          held: false,
        });
        expect(await rawGet(rt.db, STORES.deviceAccounts, key)).toBeUndefined();
        expect(await rawGet(rt.db, STORES.ops, old)).toEqual(operation);
        await expect(pollJoining(rt, joining.attempt)).rejects.toBeDefined();
        expect(requests).toEqual(["GET /v1/devices/self/revocation"]);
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
