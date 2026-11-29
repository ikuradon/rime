import { META_KEYS, STORES } from "./schema.ts";
import { duringRegistration } from "./ownership.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountOfDeviceKey,
  bindDeviceKeyToAccount,
  currentDevicePublicKey,
  DeviceKeyConflictError,
  loadCurrentDeviceKey,
  saveDeviceKey,
} from "./device-keys.ts";
import { rawCommit, rawDb, rawGet, bytes, freshFactory, hex, tab } from "./test-support.ts";

const origin = "https://rime.example";
const accountWriter = <T>(
  connection: ReturnType<typeof tab>,
  fn: Parameters<typeof duringRegistration<T>>[2],
) => duringRegistration(connection, { kind: "account", origin }, fn);

describe("device keys", () => {
  const key = hex(0x11);
  const account = hex(0x22);

  it("can be saved before any account exists, and the account is bound later", async () => {
    const connection = tab(freshFactory());
    expect(await currentDevicePublicKey(connection)).toBeNull();
    await accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(1, 2, 3)));
    expect(await loadCurrentDeviceKey(connection)).toEqual({
      publicKey: key,
      bytes: bytes(1, 2, 3),
    });
    expect(await accountOfDeviceKey(connection, key)).toBeNull();
    await accountWriter(connection, (writer) => bindDeviceKeyToAccount(writer, key, account));
    expect(await accountOfDeviceKey(connection, key)).toBe(account);
  });

  it("saving the same key again is fine; another secret under the same public key is refused", async () => {
    const connection = tab(freshFactory());
    await accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(1)));
    await accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(1)));
    await expect(
      accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(2))),
    ).rejects.toBeInstanceOf(DeviceKeyConflictError);
    expect((await loadCurrentDeviceKey(connection))?.bytes).toEqual(bytes(1));
  });

  it("binds an account once, and only to a key that exists", async () => {
    const connection = tab(freshFactory());
    await expect(
      accountWriter(connection, (writer) => bindDeviceKeyToAccount(writer, key, account)),
    ).rejects.toBeInstanceOf(DeviceKeyConflictError);
    await accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(1)));
    await accountWriter(connection, (writer) => bindDeviceKeyToAccount(writer, key, account));
    await accountWriter(connection, (writer) => bindDeviceKeyToAccount(writer, key, account));
    await expect(
      accountWriter(connection, (writer) => bindDeviceKeyToAccount(writer, key, hex(0x33))),
    ).rejects.toThrow(/another account/u);
  });

  it("rejects an attempt to replace the current device key", async () => {
    const connection = tab(freshFactory());
    await accountWriter(connection, (writer) => saveDeviceKey(writer, key, bytes(1)));
    await expect(
      accountWriter(connection, (writer) => saveDeviceKey(writer, hex(0x44), bytes(2))),
    ).rejects.toBeInstanceOf(DeviceKeyConflictError);
    expect(await currentDevicePublicKey(connection)).toBe(key);
  });
});

describe("device key pointer", () => {
  const key = hex(0x11);

  it("refuses to bind even the current key when its key row is missing", async () => {
    const account = hex(0x22);
    const connection = tab(freshFactory());
    await accountWriter(connection, async (writer) => {
      await saveDeviceKey(writer, key, bytes(1));
      await rawCommit(connection, [STORES.deviceKeys], (tx) => {
        tx.objectStore(STORES.deviceKeys).delete(key);
      });
      await expect(bindDeviceKeyToAccount(writer, key, account)).rejects.toThrow(/no such/u);
      expect(await accountOfDeviceKey(connection, key)).toBeNull();
    });
  });

  it("two recovery tabs can reserve just one device and its matching recovery metadata", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    const second = hex(0x44);
    const slot = "recovery-browser:https://rime.example";
    const results = await Promise.allSettled([
      duringRegistration(tabA, { kind: "recover", origin, expected: null }, (writer) =>
        saveDeviceKey(writer, key, bytes(1)),
      ),
      duringRegistration(tabB, { kind: "recover", origin, expected: null }, (writer) =>
        saveDeviceKey(writer, second, bytes(2)),
      ),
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
  await expect(
    accountWriter(connection, (writer) =>
      // @ts-expect-error Registration progress is typed and cannot name a meta key.
      saveDeviceKey(writer, hex(3), bytes(4), "current_device_key"),
    ),
  ).rejects.toThrow(/invalid registration progress/u);
  expect(await currentDevicePublicKey(connection)).toBeNull();
  expect(await rawGet(connection, STORES.deviceKeys, hex(3))).toBeUndefined();
  expect(await rawGet(connection, STORES.meta, META_KEYS.currentDeviceKey)).toBeUndefined();
});
