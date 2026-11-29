// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- Observe a real IndexedDB read before mutating the pin through its Writer.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import {
  acquireRegistration,
  clearPairingIdentity,
  fenceJob,
  savePairingIdentity,
  STORES,
  withJobWriter,
} from "../storage/index.ts";
import {
  hex,
  mockConnection,
  rawDb,
  rawGet,
  rawPut,
  seedDevice,
  snapshotStorage,
} from "../storage/test-support.ts";
import { browser, registerOwner, required, stubStorage } from "../ui/flow-support.ts";
import { SharedLocks } from "./handoff-e2e-locks.ts";
import { ready } from "./session-runtime.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

function interruptAfterPin(raw: IDBDatabase, pinKey: string, changePin: () => Promise<void>) {
  // oxlint-disable-next-line typescript/unbound-method -- the spy calls the original with the same store
  const get = IDBObjectStore.prototype.get;
  let changed: Promise<void> | undefined;
  const hook = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
    this: IDBObjectStore,
    id,
  ) {
    const request: IDBRequest<unknown> = get.call(this, id);
    if (id === pinKey && changed === undefined)
      request.addEventListener(
        "success",
        () => {
          changed = changePin();
        },
        { once: true },
      );
    return request;
  });
  return {
    db: mockConnection(async () => {
      await changed;
      return raw;
    }),
    settled: () => changed,
    restore: () => {
      hook.mockRestore();
    },
  };
}

test.skipIf(!available).each([
  { protocol: 1, change: "clear", invite: 0 },
  { protocol: 2, change: "replace", invite: 1 },
] as const)(
  "protocol $protocol cannot fence a pin invalidated by $change",
  async ({ protocol, change, invite }) => {
    stubStorage();
    const account = await registerOwner(server, invite);
    const { rt, key, identity, accountId } = account;
    const publicKey = key.publicKey;
    const lease = await acquireRegistration(rt.db, {
      kind: "account",
      origin: rt.origin,
      expected: publicKey,
    });
    const raw = await rawDb(rt.db);
    const changes = {
      clear: () => clearPairingIdentity(lease.writer, rt.origin, publicKey),
      replace: () =>
        savePairingIdentity(lease.writer, rt.origin, publicKey, {
          ...identity,
          anchor: Uint8Array.of(42),
        }),
    };
    const { db, settled, restore } = interruptAfterPin(
      raw,
      `pairing:${rt.origin}:${publicKey}`,
      changes[change],
    );
    try {
      const found = required(await ready({ ...rt, db, protocol }), "observed pin");
      try {
        await settled();
        expect(found.identity).toEqual(identity);
        const before = await snapshotStorage(rt.db);
        // The old pin must not receive a fence for the revision its Writer advanced.
        await withJobWriter(new SharedLocks(), accountId, hex(7), async (writer) => {
          await expect(
            fenceJob(
              db,
              required(writer, "job writer"),
              found.current,
              new AbortController().signal,
            ),
          ).resolves.toBe(false);
          expect(await snapshotStorage(rt.db)).toEqual(before);
        });
        // The page account opened before the change holds the same kind of reference.
        await expect(account.log.catchUp()).resolves.toMatchObject({
          result: "unavailable",
          reason: "revoked",
        });
      } finally {
        found.key.free();
      }
    } finally {
      restore();
      await lease.end();
      db.close();
      key.free();
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "a tombstone or account mismatch is reported apart from an unregistered key",
  async () => {
    stubStorage();
    const account = await registerOwner(server, 2);
    const { rt, key, identity } = account;
    const pin = `pairing:${rt.origin}:${key.publicKey}`;
    const fresh = await browser(server);
    const unbound = rt.wasm.DeviceKey.generate();
    try {
      const rejected = vi.fn<() => void>();
      const found = required(await ready(rt, rejected), "registered device");
      found.key.free();
      await seedDevice(fresh.db, unbound.publicKey, unbound.export());
      expect(await ready(fresh, rejected)).toBeNull();
      expect(rejected).not.toHaveBeenCalled();

      await rawPut(rt.db, STORES.meta, pin, { ...identity, accountId: hex(9) });
      expect(await ready(rt, rejected)).toBeNull();
      expect(rejected).toHaveBeenCalledTimes(1);
      await rawPut(rt.db, STORES.meta, pin, identity);
      expect(await rawGet(rt.db, STORES.meta, pin)).toEqual(identity);

      await rawPut(rt.db, STORES.meta, `device-revoked:${rt.origin}:${key.publicKey}`, {
        account: account.accountId,
      });
      expect(await ready(rt, rejected)).toBeNull();
      expect(rejected).toHaveBeenCalledTimes(2);
    } finally {
      unbound.free();
      key.free();
      fresh.db.close();
      rt.db.close();
    }
  },
  30_000,
);
