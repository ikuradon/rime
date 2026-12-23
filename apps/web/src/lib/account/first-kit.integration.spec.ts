// oxlint-disable eslint/max-lines -- The real-server kit flows share one server and kit fixture.
import { fixtureRecipient } from "./integration-support.ts";
/* oxlint-disable import/max-dependencies -- exercises the normal UI, account, and recovery flows together */
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { readShare, loadCurrentDeviceKey, loadPairingIdentity } from "../storage/index.ts";
import { must } from "../storage/test-support.ts";
import { sameBytes } from "../storage/bytes.ts";
import { append, current } from "../sync/integration-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { assertCarried, consumeAndAllow } from "../sync/recovery-assertions.ts";
import { device, emptyDb, recover } from "../sync/recovery.integration-support.ts";
import { addDevice } from "../ui/device-flow.ts";
import { registerOwner, stubStorage } from "../ui/flow-support.ts";
import { AppState } from "../ui/app.svelte.ts";
import { boot } from "../ui/account-flow.ts";
import { ignore } from "../ui/time.ts";
import { waitForSavedKit } from "../../../../kit/src/routes/kit-verification.ts";
import { ApiClient, opId } from "../api/index.ts";
import { devices, KitEnrollment } from "./index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "./integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

const kitOrigin = "https://kit.rime.example";
let server: DeviceServer;

beforeAll(async () => {
  if (available) server = await launchDeviceServer(3, kitOrigin);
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

type Owner = Awaited<ReturnType<typeof registerOwner>>;

async function offerKit(owner: Owner, generation: number) {
  const wasm = await wasmForSync();
  const db = emptyDb();
  const requests: string[] = [];
  const fetcher = observeKitRequests(requests);
  const key = wasm.DeviceKey.generate();
  const recipient = await fixtureRecipient(
    wasm,
    db,
    new ApiClient(server.publicOrigin, 1, key, fetcher),
    key,
    "recovery_kit",
  );
  const enrollment = new KitEnrollment(recipient);
  const id = key.publicKey;
  const close = () => {
    enrollment.free();
    recipient.free();
    key.free();
    db.close();
  };
  try {
    const offered = await addDevice(
      owner,
      recipient.invite(),
      `Test kit ${generation}`,
      "recovery_kit",
    );
    const save = (bytes: Uint8Array) => saveKitForTest(owner, id, generation, bytes);
    const verification = { wasm, db, origin: server.publicOrigin, fetcher };
    return {
      id,
      db,
      requests,
      close,
      job: {
        account: owner.accountId,
        key: id,
        pairs: offered.pairs,
        finish: () => offered.finish(),
      },
      activate: () => enrollment.activate(save),
      retry: () =>
        enrollment.activate(() => {
          throw new Error("retry must use the existing file");
        }),
      verify: (file: Uint8Array, timeout?: number) =>
        waitForSavedKit({ ...verification, file }, timeout),
    };
  } catch (cause) {
    close();
    throw cause;
  }
}

async function createFromBrowser(owner: Owner, generation: number) {
  const attempt = await offerKit(owner, generation);
  const app = new AppState();
  app.account = owner;
  const stop = new AbortController();
  const settled = app.settleKit(attempt.job, stop.signal);
  void settled.catch(ignore);
  try {
    await expect
      .poll(() => app.list?.devices.find((entry) => entry.device_key === attempt.id)?.state)
      .toBe("enrolling");
    const file = await attempt.activate();
    try {
      expect(await settled).toBe("published");
      expect(app.publishedMembers?.has(attempt.id)).toBe(true);
      await attempt.verify(file);
      await assertKitIsolation(owner, attempt.id, generation, file, attempt.db, attempt.requests);
      return { file, id: attempt.id };
    } catch (cause) {
      file.fill(0);
      throw cause;
    }
  } finally {
    stop.abort();
    attempt.close();
  }
}

async function reopenDevices(owner: Owner, id: string) {
  owner.rt.db.close();
  const result = await boot(owner.rt);
  if (result.kind !== "ready") throw new Error("expected the registered browser after reopening");
  const reopened = new AppState();
  reopened.account = result.account;
  reopened.list = result.list;
  try {
    await reopened.refreshDevices();
    expect(reopened.publishedMembers?.has(id)).toBe(true);
    const { head } = await current(result.account.log);
    await reopened.refreshDevices();
    expect((await current(result.account.log)).head).toEqual(head);
  } finally {
    result.account.key.free();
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
  "settleKit publishes an activated kit and rotation leaves the old file usable during grace",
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

async function assertOnlyKitRecovery(owner: Owner, file: Uint8Array, kitKey: string) {
  owner.rt.db.close();
  const recovered = await recover(server, file);
  try {
    expect(recovered.completed).toBe(true);
    const identity = must(await loadPairingIdentity(recovered.web, owner.api.origin, recovered.id));
    expect(identity.accountId).toBe(owner.accountId);
    expect(identity.senderKey).toBe(kitKey);
  } finally {
    recovered.browser.free();
    recovered.web.close();
  }
}

test.skipIf(!available)(
  "reopening devices publishes the orphaned first kit, and a timed-out recipient can retry and recover with the only file",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 1);
    const attempt = await offerKit(owner, 1);
    const oldPage = new AppState();
    oldPage.account = owner;
    const page = new AbortController();
    try {
      const settling = oldPage.settleKit(attempt.job, page.signal);
      await expect
        .poll(() => oldPage.list?.devices.find((entry) => entry.device_key === attempt.id)?.state)
        .toBe("enrolling");
      page.abort();
      expect(await settling).toBe("closed");

      const file = await attempt.activate();
      try {
        const roster = await devices(owner.api);
        expect(roster.devices.filter((entry) => entry.kind === "recovery_kit")).toHaveLength(1);
        expect(device(roster, attempt.id)?.state).toBe("active");
        await expect(attempt.verify(file, 500)).rejects.toThrow("kit_log_pending");
        await reopenDevices(owner, attempt.id);
        const retried = await attempt.retry();
        try {
          expect(sameBytes(retried, file)).toBe(true);
          await attempt.verify(retried);
        } finally {
          retried.fill(0);
        }
        await assertOnlyKitRecovery(owner, file, attempt.id);
      } finally {
        file.fill(0);
      }
    } finally {
      page.abort();
      attempt.close();
      owner.key.free();
      owner.rt.db.close();
      vi.unstubAllGlobals();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "a storage failure at the start of the kit wait is retried in place and publishes exactly one checkpoint",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 2);
    const attempt = await offerKit(owner, 1);
    const app = new AppState();
    app.account = owner;
    const stop = new AbortController();
    try {
      const file = await attempt.activate();
      try {
        const before = (await current(owner.log)).head;
        const lost = new DOMException(
          "Connection to Indexed Database server lost.",
          "UnknownError",
        );
        const failing = vi
          .spyOn(IDBDatabase.prototype, "transaction")
          .mockImplementationOnce(() => {
            throw lost;
          });
        try {
          // The first storage call of the wait is lost: the wait ends with that error, publishing nothing.
          await expect(app.settleKit(attempt.job, stop.signal)).rejects.toBe(lost);
        } finally {
          failing.mockRestore();
        }
        expect((await current(owner.log)).head).toEqual(before);
        expect(app.publishedMembers?.has(attempt.id)).not.toBe(true);

        // Retrying in place resumes from the server's state and publishes the kit once.
        expect(await app.settleKit(attempt.job, stop.signal)).toBe("published");
        expect(app.publishedMembers?.has(attempt.id)).toBe(true);
        const after = (await current(owner.log)).head;
        expect(after.seq).toBe(before.seq + 1);
        await app.refreshDevices();
        expect((await current(owner.log)).head).toEqual(after);
        await attempt.verify(file);
      } finally {
        file.fill(0);
      }
    } finally {
      stop.abort();
      attempt.close();
      owner.key.free();
      owner.rt.db.close();
      vi.unstubAllGlobals();
    }
  },
  30_000,
);
