// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/no-conditional-expect -- Exercise both clients and the real registration gateway.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { openCurrentDevice, revokeDevice } from "../account/index.ts";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import * as storage from "../storage/index.ts";
import { bytes, hex, rawCommit, rawGet, rawPut } from "../storage/test-support.ts";
import { revokeCurrent } from "../worker/revoked.ts";
import { boot, type Account } from "./account-flow.ts";
import { AppState } from "./app.svelte.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { addSecondBrowser, browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";
import { Registration } from "./registration-flow.ts";
import { SelfRevoked } from "./self-revocation.ts";
import * as pageRuntime from "./runtime.ts";

const { STORES, currentDevicePublicKey } = storage;

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(8);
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
        // The page also asks whether the server is ready, without this device's key.
        const sent = () => requests.filter((request) => request !== "GET /v1/ready");
        const verifiedRequests = [
          ...(entry === "poll" ? ["GET /v1/devices/self/enrollments"] : []),
          "GET /v1/devices/self/revocation",
        ];
        expect(sent()).toEqual(verifiedRequests);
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
        expect(sent()).toEqual(verifiedRequests);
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

async function registerWithResumeRows(rt: pageRuntime.Runtime) {
  const complete = storage.completeRegistration;
  let resumeRows: { reservation: unknown; progress: unknown } | undefined;
  const capture = vi
    .spyOn(storage, "completeRegistration")
    .mockImplementationOnce(async (writer, origin, key) => {
      resumeRows = {
        reservation: await rawGet(rt.db, STORES.meta, "registration-reservation"),
        progress: await rawGet(rt.db, STORES.meta, "account-registration"),
      };
      await complete(writer, origin, key);
    });
  const registration = await Registration.start(rt, {
    kind: "dkg",
    name: "First browser",
    invite: server.invite(7),
  });
  try {
    const { account } = await registration.run();
    return { account, resumeRows: required(resumeRows, "rows before completion") };
  } finally {
    capture.mockRestore();
    await registration.free();
  }
}

test.skipIf(!available)(
  "resuming initial registration checks revocation with the saved key before requesting the registration lock",
  async () => {
    stubStorage();
    const requests: string[] = [];
    const rt = await browser(server, (input, options) => {
      requests.push(`${options?.method ?? "GET"} ${new URL(requestUrl(input)).pathname}`);
      return server.forward(input, options);
    });
    try {
      const { account, resumeRows } = await registerWithResumeRows(rt);
      try {
        await syncMembership(account);
        const second = await addSecondBrowser(server, account);
        try {
          // Recreate the persisted reservation a resumed tab sees if local completion was
          // interrupted, with the second browser already able to revoke the key on the server.
          await rawCommit(rt.db, [STORES.meta], (tx) => {
            const meta = tx.objectStore(STORES.meta);
            meta.put(resumeRows.reservation, "registration-reservation");
            meta.put(resumeRows.progress, "account-registration");
          });
          await verifyRegistrationRevocation(rt, account, second, requests);
          expect(requests).toEqual(["GET /v1/devices/self/revocation"]);
        } finally {
          second.key.free();
          second.runtime.db.close();
        }
      } finally {
        account.key.free();
      }
    } finally {
      rt.db.close();
    }
  },
  30_000,
);

async function verifyRegistrationRevocation(
  rt: pageRuntime.Runtime,
  account: Account,
  second: Account,
  requests: string[],
) {
  const device = account.key.publicKey;
  const { progress } = required(
    await storage.loadRegistrationProgress(rt.db, rt.origin, device),
    "the saved registration",
  );
  const lease = await storage.acquireRegistration(rt.db, {
    kind: "account",
    origin: rt.origin,
    expected: device,
  });
  const key = await openCurrentDevice(rt.wasm, rt.db);
  const resumed = Registration.resume(rt, key, progress);
  const locks = vi.spyOn(navigator.locks, "request");
  try {
    await storage.saveRegistrationProgress(lease.writer, rt.origin, device, progress);
    await revokeDevice(second.api, device);
    requests.length = 0;
    await expect(resumed.run()).rejects.toBeInstanceOf(SelfRevoked);
    expect(locks).not.toHaveBeenCalled();
    expect(await rawGet(rt.db, STORES.meta, `device-revoked:${rt.origin}:${device}`)).toMatchObject(
      { account: account.accountId },
    );
    expect(await rawGet(rt.db, STORES.meta, "registration-reservation")).toBeUndefined();
    expect(await storage.loadRegistrationProgress(rt.db, rt.origin, device)).toBeUndefined();
    expect(await rawGet(rt.db, STORES.meta, "registration-owner")).toMatchObject({
      held: false,
    });
    await expect(
      storage.saveRegistrationProgress(lease.writer, rt.origin, device, progress),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    locks.mockRestore();
    await resumed.free();
    key.free();
    await lease.end();
  }
}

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
