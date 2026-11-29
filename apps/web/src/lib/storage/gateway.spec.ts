// oxlint-disable import/max-dependencies -- The release test exercises the HTTP, share, and QR boundaries.
import { expect, it, vi } from "vite-plus/test";
import { ApiClient } from "../api/client.ts";
import { registrationClient } from "../account/writer-client.ts";
import { createShareStore, readShare, writeShare } from "./share-store.ts";
import { acquireRegistration, RegistrationBusy } from "./ownership.ts";
import { saveDeviceKey } from "./device-keys.ts";
import {
  freshFactory,
  bytes,
  hex,
  must,
  tab,
  rawGet,
  rawPut,
  snapshotStorage,
} from "./test-support.ts";
import { META_KEYS, STORES } from "./schema.ts";
import { CURRENT_REVISION } from "./ownership-rows.ts";
import { limitRegistration, type Writer } from "./writer-source.ts";
import { readQrRecords, recordQr, settleQrRecord } from "./qr-trials.ts";

const origin = "https://rime.example";

it.each([
  ["kit-receive", "kit-offer"],
  ["kit-offer", "kit-receive"],
] as const)("%s excludes %s on the kit origin", async (first, second) => {
  const factory = freshFactory();
  const left = tab(factory, undefined, { name: "rime-kit" });
  const right = tab(factory, undefined, { name: "rime-kit" });
  const lease = await acquireRegistration(left, { kind: first, origin, expected: null });
  try {
    const before = await snapshotStorage(left);
    await expect(
      acquireRegistration(right, { kind: second, origin, expected: null }),
    ).rejects.toBeInstanceOf(RegistrationBusy);
    expect(await snapshotStorage(right)).toEqual(before);
  } finally {
    await lease.end();
    left.close();
    right.close();
  }
});

function blockOwnerRelease() {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted object store
  const put = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    if (
      key === "registration-owner" &&
      typeof value === "object" &&
      value !== null &&
      "held" in value &&
      value.held === false
    )
      throw new Error("persistent release interrupted");
    return put.call(this, value, key);
  });
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Assert all three capabilities before and after acquiring a new owner.
it("invalidates the writer, QR cleanup and WASM store even when release leaves the owner row held", async () => {
  const factory = freshFactory();
  const first = tab(factory);
  const second = tab(factory);
  const pair = hex(1);
  const cleanup = Promise.withResolvers<Writer>();
  const lease = await acquireRegistration(first, {
    kind: "join",
    origin,
    expected: null,
    cleanupQr: async (writer) => {
      cleanup.resolve(writer);
      await expect(writeShare(writer, pair, bytes(8))).rejects.toThrow("cleanup operation");
    },
  });
  await saveDeviceKey(lease.writer, hex(2), bytes(2));
  const scope = { origin, key: hex(2) };
  const evidence = {
    id: hex(9),
    purpose: "user" as const,
    ticket: { id: hex(9), expiresAt: 1 },
    pair,
  };
  await recordQr(lease.writer, scope, evidence);
  const record = must((await readQrRecords(lease.writer, scope))[0]);
  const share = createShareStore(lease.writer);
  const transport = vi.fn<typeof fetch>();
  const api = registrationClient(new ApiClient(origin, undefined, transport), lease.writer);
  const spy = blockOwnerRelease();
  try {
    await expect(lease.end()).rejects.toBeInstanceOf(Error);
  } finally {
    spy.mockRestore();
  }
  expect(await rawGet(first, STORES.meta, "registration-owner")).toMatchObject({
    held: true,
    generation: 1,
    cleanup: true,
  });
  const oldCleanup = await cleanup.promise;
  const tryCleanup = () =>
    Promise.resolve().then(() =>
      settleQrRecord(oldCleanup, scope, record, "closed", {
        enrollment: null,
        operations: [],
        share: null,
      }),
    );
  const before = await snapshotStorage(first);
  await expect(writeShare(lease.writer, pair, bytes(3))).rejects.toMatchObject({
    name: "AbortError",
  });
  await expect(share.write(pair, bytes(4))).rejects.toMatchObject({ name: "AbortError" });
  await expect(api.server()).rejects.toMatchObject({ name: "AbortError" });
  await expect(
    Promise.resolve().then(() => recordQr(lease.writer, scope, evidence)),
  ).rejects.toMatchObject({
    name: "AbortError",
  });
  await expect(tryCleanup()).rejects.toMatchObject({ name: "AbortError" });
  expect(transport).not.toHaveBeenCalled();
  expect(await snapshotStorage(second)).toEqual(before);

  const successor = await acquireRegistration(second, { kind: "join", origin, expected: hex(2) });
  try {
    const claimed = await snapshotStorage(second);
    await expect(share.write(pair, bytes(5))).rejects.toMatchObject({ name: "AbortError" });
    await expect(tryCleanup()).rejects.toMatchObject({ name: "AbortError" });
    expect(await snapshotStorage(first)).toEqual(claimed);
    expect(await readShare(second, pair)).toBeNull();
    await writeShare(successor.writer, pair, bytes(6));
    expect(await readShare(second, pair)).toEqual(bytes(6));
  } finally {
    await successor.end();
  }
});

it("invalidates pending writes when the page lifetime ends", async () => {
  const db = tab(freshFactory());
  const control = new AbortController();
  const lease = await acquireRegistration(db, { kind: "join", origin, signal: control.signal });
  const store = createShareStore(lease.writer);
  const running = store.write(hex(1), bytes(1));
  control.abort();
  expect(lease.signal.aborted).toBe(true);
  await expect(running).rejects.toMatchObject({ name: "AbortError" });
  await expect(store.write(hex(1), bytes(2))).rejects.toMatchObject({ name: "AbortError" });
  expect(await readShare(db, hex(1))).toBeNull();
  await lease.end();
});

it.each([
  [META_KEYS.currentDeviceKey, hex(3)],
  [CURRENT_REVISION, { v: 5, revision: 2 }],
] as const)("refuses the same live owner after its %s snapshot changes", async (field, next) => {
  const db = tab(freshFactory());
  const lease = await acquireRegistration(db, { kind: "join", origin, expected: null });
  const store = createShareStore(lease.writer);
  try {
    await saveDeviceKey(lease.writer, hex(2), bytes(2));
    await rawPut(db, STORES.meta, field, next);
    const before = await snapshotStorage(db);
    await expect(store.write(hex(1), bytes(2))).rejects.toMatchObject({ name: "AbortError" });
    expect(await snapshotStorage(db)).toEqual(before);
  } finally {
    await lease.end();
    db.close();
  }
});

it("does not extend a Writer past its monotonic cutoff when the wall clock rolls back", async () => {
  const db = tab(freshFactory());
  const wall = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
  const lease = await acquireRegistration(db, { kind: "join", origin });
  try {
    limitRegistration(lease.writer, 1000);
    monotonic.mockReturnValue(1099);
    await writeShare(lease.writer, hex(1), bytes(1));
    wall.mockReturnValue(9_000);
    monotonic.mockReturnValue(1100);
    await expect(writeShare(lease.writer, hex(2), bytes(2))).rejects.toMatchObject({
      name: "AbortError",
    });
    await lease.end();
    expect(await readShare(db, hex(1))).toEqual(bytes(1));
    expect(await readShare(db, hex(2))).toBeNull();
  } finally {
    wall.mockRestore();
    monotonic.mockRestore();
    await lease.end();
    db.close();
  }
});

it("rejects plain database connections and forged writers", async () => {
  const db = tab(freshFactory());
  await expect(writeShare(db, hex(1), bytes(1))).rejects.toThrow(/Writer/u);
  // @ts-expect-error A structural imitation does not qualify as a Writer.
  await expect(writeShare({}, hex(1), bytes(2))).rejects.toThrow(/Writer/u);
  expect(await readShare(db, hex(1))).toBeNull();
});
