/* oxlint-disable import/max-dependencies -- exercises the normal UI, account, and recovery flows together */
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { readShare, loadCurrentDeviceKey } from "../storage/index.ts";
import { must } from "../storage/test-support.ts";
import { append } from "../sync/integration-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { assertCarried, consumeAndAllow } from "../sync/recovery-assertions.ts";
import { device, emptyDb, recover } from "../sync/recovery.integration-support.ts";
import { addDevice } from "../ui/device-flow.ts";
import { registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { ApiClient, opId } from "../api/index.ts";
import { devices, KitEnrollment, RecipientEnrollment } from "./index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "./integration-support.ts";
import { verifySavedKit } from "./recovery-kit.ts";

const kitOrigin = "https://kit.rime.example";
let server: DeviceServer;

beforeAll(async () => {
  if (available) server = await launchDeviceServer(1, kitOrigin);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

function observeKitRequests(requests: string[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(requestUrl(input));
    expect(url.origin).toBe(server.publicOrigin);
    const headers = new Headers(init?.headers);
    headers.set("origin", kitOrigin);
    if (init?.body instanceof Uint8Array) requests.push(new TextDecoder().decode(init.body));
    const response = await fetch(server.address + url.pathname, { ...init, headers });
    expect(response.headers.get("access-control-allow-origin")).toBe(kitOrigin);
    return response;
  };
}

async function createFromBrowser(
  owner: Awaited<ReturnType<typeof registerOwner>>,
  generation: number,
) {
  const wasm = await wasmForSync();
  const storage = emptyDb();
  const requests: string[] = [];
  const kitFetch = observeKitRequests(requests);
  const key = wasm.DeviceKey.generate();
  const recipient = new RecipientEnrollment(
    wasm,
    storage,
    new ApiClient(server.publicOrigin, key, kitFetch),
    key,
    "recovery_kit",
  );
  const enrollment = new KitEnrollment(recipient);
  const id = key.publicKey;
  try {
    const offered = await addDevice(
      owner,
      recipient.invite(),
      `Test kit ${generation}`,
      "recovery_kit",
    );
    const file = await enrollment.activate((bytes) => saveKitForTest(owner, id, generation, bytes));
    try {
      const verify = () => verifySavedKit(wasm, storage, server.publicOrigin, file, kitFetch);
      await expect(verify()).rejects.toThrow(/invalid permission log|not_found|forbidden/u);
      await syncMembership(owner);
      await offered.finish();
      await verify();

      await assertKitIsolation(owner, id, generation, file, storage, requests);
      return { file, id };
    } catch (cause) {
      file.fill(0);
      throw cause;
    }
  } finally {
    enrollment.free();
    recipient.free();
    key.free();
    storage.close();
  }
}

async function saveKitForTest(
  owner: Awaited<ReturnType<typeof registerOwner>>,
  id: string,
  generation: number,
  bytes: Uint8Array,
) {
  try {
    const pending = device(await devices(owner.api), id);
    expect(pending?.state).toBe("enrolling");
    return await server.saveKit(`test-kit-${generation}`, bytes);
  } finally {
    bytes.fill(0);
  }
}

async function assertKitIsolation(
  owner: Awaited<ReturnType<typeof registerOwner>>,
  id: string,
  generation: number,
  file: Uint8Array,
  storage: ReturnType<typeof emptyDb>,
  requests: string[],
) {
  const { db } = owner.rt;
  const roster = await devices(owner.api);
  const kit = must(device(roster, id));
  expect(roster.current_kit_generation).toBe(generation);
  expect(kit).toMatchObject({
    kit_generation: generation,
    kind: "recovery_kit",
    state: "active",
  });
  const rawSecrets = Array.from(
    new TextDecoder().decode(file).matchAll(/"(?:device_secret|share)":"([^"]+)"/gu),
    (match) => must(match[1]),
  );
  expect(rawSecrets).toHaveLength(3);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.some((body) => rawSecrets.some((secret) => body.includes(secret)))).toBe(false);
  expect(await loadCurrentDeviceKey(storage)).toBeNull();
  const browserKey = must(await loadCurrentDeviceKey(db));
  browserKey.bytes.fill(0);
  expect(browserKey.publicKey).toBe(owner.key.publicKey);
  await Promise.all(
    kit.pairs.map(async (pair) => {
      expect(await readShare(db, pair.pair_id)).toBeNull();
    }),
  );
}

test.skipIf(!available)(
  "a registered browser creates and rotates a recovery kit with verified log access and recovers from the first saved file alone",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 0);
    try {
      const first = await createFromBrowser(owner, 1);
      try {
        const second = await createFromBrowser(owner, 2);
        second.file.fill(0);
        const old = device(await devices(owner.api), first.id);
        expect(old?.state).toBe("revocation_pending");
        expect(must(old?.revocation_at) - owner.api.now()).toBeGreaterThan(71 * 3600);

        const client = owner.key.publicKey;
        const secret = await consumeAndAllow(owner.log, client);
        await append(owner.log, {
          kind: "restrict",
          client,
          operationId: opId(),
          effect: { kind: "revoke" },
        });
        owner.rt.db.close();
        const recovered = await recover(server, first.file);
        try {
          expect(recovered.completed).toBe(true);
          const identity = await assertCarried(server, recovered, client, secret);
          expect(identity.accountId).toBe(owner.accountId);
          expect(identity.senderKey).toBe(first.id);
        } finally {
          recovered.browser.free();
          recovered.web.close();
        }
      } finally {
        first.file.fill(0);
      }
    } finally {
      owner.key.free();
      owner.rt.db.close();
      vi.unstubAllGlobals();
    }
  },
  30_000,
);
