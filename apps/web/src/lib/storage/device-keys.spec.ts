import { META_KEYS, STORES } from "./schema.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountOfDeviceKey,
  bindDeviceKeyToAccount,
  currentDevicePublicKey,
  DeviceKeyConflictError,
  loadCurrentDeviceKey,
  saveDeviceKey,
} from "./device-keys.ts";
import { rawDb, rawGet, bytes, freshFactory, hex, tab } from "./test-support.ts";

describe("device keys", () => {
  const key = hex(0x11);
  const account = hex(0x22);

  it("can be saved before any account exists, and the account is bound later", async () => {
    const connection = tab(freshFactory());
    expect(await currentDevicePublicKey(connection)).toBeNull();
    await saveDeviceKey(connection, key, bytes(1, 2, 3));
    expect(await loadCurrentDeviceKey(connection)).toEqual({
      publicKey: key,
      bytes: bytes(1, 2, 3),
    });
    expect(await accountOfDeviceKey(connection, key)).toBeNull();
    await bindDeviceKeyToAccount(connection, key, account);
    expect(await accountOfDeviceKey(connection, key)).toBe(account);
  });

  it("saving the same key again is fine; another secret under the same public key is refused", async () => {
    const connection = tab(freshFactory());
    await saveDeviceKey(connection, key, bytes(1));
    await saveDeviceKey(connection, key, bytes(1));
    await expect(saveDeviceKey(connection, key, bytes(2))).rejects.toBeInstanceOf(
      DeviceKeyConflictError,
    );
    expect((await loadCurrentDeviceKey(connection))?.bytes).toEqual(bytes(1));
  });

  it("binds an account once, and only to a key that exists", async () => {
    const connection = tab(freshFactory());
    await expect(bindDeviceKeyToAccount(connection, key, account)).rejects.toThrow(/no such/u);
    await saveDeviceKey(connection, key, bytes(1));
    await bindDeviceKeyToAccount(connection, key, account);
    await bindDeviceKeyToAccount(connection, key, account);
    await expect(bindDeviceKeyToAccount(connection, key, hex(0x33))).rejects.toThrow(
      /another account/u,
    );
  });

  it("keeps the old key's row when a new key becomes current", async () => {
    const connection = tab(freshFactory());
    await saveDeviceKey(connection, key, bytes(1));
    await saveDeviceKey(connection, hex(0x44), bytes(2));
    expect(await currentDevicePublicKey(connection)).toBe(hex(0x44));
  });
});

describe("device key pointer", () => {
  const key = hex(0x11);

  it("a stale retry of an old key does not move the current key back (A → B → A from two tabs)", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    await saveDeviceKey(tabA, key, bytes(1));
    await saveDeviceKey(tabB, hex(0x44), bytes(2));
    await saveDeviceKey(tabA, key, bytes(1));
    expect(await currentDevicePublicKey(tabA)).toBe(hex(0x44));
    expect(await currentDevicePublicKey(tabB)).toBe(hex(0x44));
  });

  it("two recovery tabs can reserve just one device and its matching recovery metadata", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    const second = hex(0x44);
    const slot = "recovery-browser:https://rime.example";
    const results = await Promise.allSettled([
      saveDeviceKey(tabA, key, bytes(1), {
        kind: "recovery-browser",
        origin: "https://rime.example",
      }),
      saveDeviceKey(tabB, second, bytes(2), {
        kind: "recovery-browser",
        origin: "https://rime.example",
      }),
    ]);
    expect(results.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const current = await currentDevicePublicKey(tabA);
    const db = await rawDb(tabA);
    const get = db.transaction("meta").objectStore("meta").get(slot);
    const metadata = await new Promise<unknown>((resolve, reject) => {
      get.addEventListener("success", () => {
        resolve(get.result);
      });
      get.addEventListener("error", () => {
        reject(new Error("recovery metadata read failed", { cause: get.error }));
      });
    });
    expect([key, second]).toContain(current);
    expect(metadata).toEqual({ deviceKey: current });
  });
});

it("rejects a raw meta key before writing the device key or pointer", async () => {
  const connection = tab(freshFactory());
  // @ts-expect-error Registration callers must provide a typed recovery slot, not a meta key.
  await expect(saveDeviceKey(connection, hex(3), bytes(4), "current_device_key")).rejects.toThrow(
    /invalid recovery browser slot/u,
  );
  expect(await currentDevicePublicKey(connection)).toBeNull();
  expect(await rawGet(connection, STORES.deviceKeys, hex(3))).toBeUndefined();
  expect(await rawGet(connection, STORES.meta, META_KEYS.currentDeviceKey)).toBeUndefined();
});
