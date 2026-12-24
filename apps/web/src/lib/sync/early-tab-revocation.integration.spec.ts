// oxlint-disable import/max-dependencies -- the loss, the recovery and the hand-over run through the real flows
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { devices, openCurrentDevice, revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import type { KitWasm } from "../account/recovery-kit.ts";
import { decide } from "../policy/index.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { type Connection, currentDevicePublicKey, loadPairingIdentity } from "../storage/index.ts";
import { must } from "../storage/test-support.ts";
import { current, dispose, owner, pair, signRequest } from "./integration-support.ts";
import { publishMembership } from "./membership.ts";
import { consumeAndAllow } from "./recovery-assertions.ts";
import {
  beginRecovery,
  createKit,
  device,
  recover,
  replaceKit,
} from "./recovery.integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(1);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

/** The recovery through the kit page, into the browser with this storage. */
async function recoverInto(file: Uint8Array, web: Parameters<typeof beginRecovery>[3]) {
  const attempt = await beginRecovery(server, file, server.forward, web);
  const { browser, kit, kitDb } = attempt;
  try {
    await browser.activate();
    const capsule = await kit.handoff();
    await browser.stage(capsule);
    await kit.retire(capsule.head);
    expect(await browser.complete()).toBe(true);
    return attempt;
  } finally {
    kit.free();
    kitDb.close();
  }
}

const open = (wasm: KitWasm, web: Connection, fetcher: typeof fetch) =>
  RecoveryBrowser.open(wasm, web, server.publicOrigin, true, fetcher);

/** The real server, but for the requests to these paths. */
function answering(paths: RegExp, answer: () => Promise<Response>): typeof fetch {
  return (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    return paths.test(pathname) ? answer() : server.forward(input, init);
  };
}

type Tab = Awaited<ReturnType<typeof recover>>;

/** A refusal alone proves nothing: a device that is still active keeps its key and its recovery. */
async function staysWhenRefused({ wasm, web, id }: Tab): Promise<void> {
  const refused = answering(/^\/v1\/(?!server$|devices\/self\/)/u, () =>
    Promise.resolve(Response.json({ error: { code: "forbidden" } }, { status: 403 })),
  );
  await expect(open(wasm, web, refused)).rejects.toHaveProperty("code", "forbidden");
  expect(await currentDevicePublicKey(web)).toBe(id);
  (await open(wasm, web, server.forward)).free();
}

/** The device is revoked, but the server's proof does not arrive. */
async function staysWithoutAnswer({ wasm, web, id }: Tab): Promise<void> {
  const cut = answering(/\/self\/revocation$/u, () => Promise.reject(new TypeError("offline")));
  await expect(open(wasm, web, cut)).rejects.toHaveProperty("code", "network");
  expect(await currentDevicePublicKey(web)).toBe(id);
}

// t549: until then the steps after a recovery asked to revoke the tab as soon as the home-screen app was a member. If
// that came before the tab had published the app's permissions, no device is left that can hand them over.
test.skipIf(!available)(
  "a tab revoked before it handed over the permissions: the new app cannot go on alone, the new kit still can",
  async () => {
    const lost = await owner(server, 0);
    const client = lost.key.publicKey;
    const old = await createKit(server, lost);
    await consumeAndAllow(lost.log, client);
    const tab = await recover(server, old.file);
    const wasm = tab.wasm;
    const key = await openCurrentDevice(wasm, tab.web);
    const api = server.signed(key);
    const { accountId, anchor } = must(await loadPairingIdentity(tab.web, api.origin, tab.id));
    await revokeDevice(api, lost.key.publicKey);
    const file = await replaceKit(server, tab);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pairing reads the donor's key and storage only
    const donor = { key, db: tab.web } as Parameters<typeof pair>[2];
    const app = await pair(server, accountId, donor, anchor);
    try {
      await staysWhenRefused(tab);
      const appApi = server.signed(app.key);
      await revokeDevice(appApi, tab.id);

      // The app is a full member of the account, but it can neither read the permissions nor publish.
      expect(device(await devices(appApi), app.key.publicKey)?.state).toBe("active");
      expect(await app.log.catchUp()).toEqual({ result: "unavailable", reason: "no_epoch_keys" });
      const { db, anchor: own } = app;
      await expect(
        publishMembership({ wasm, db, api: appApi, accountId, anchor: own, key: app.key }),
      ).rejects.toThrow("invalid permission log");

      await staysWithoutAnswer(tab);
      // With the server's proof, the same recovery goes on in this tab with a new key.
      const again = await recoverInto(file, tab.web);
      try {
        expect(again.id).not.toBe(tab.id);
        // The recovered browser publishes for every member, so the app gets the permissions without being added again.
        const { clients } = await current(app.log);
        expect(decide(clients.get(client), signRequest)).toEqual({ kind: "allow" });
      } finally {
        again.browser.free();
      }
    } finally {
      dispose(app, lost);
      key.free();
      tab.browser.free();
      tab.web.close();
      file.fill(0);
    }
  },
  60_000,
);
