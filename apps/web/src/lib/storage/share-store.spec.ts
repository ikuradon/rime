import {
  acquireRegistration,
  duringRegistration,
  RegistrationBusy,
  type RegistrationLease,
} from "./ownership.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { write } from "./db.ts";
import { STORES } from "./schema.ts";
import {
  createShareStore,
  deleteRemnantIfUnchanged,
  listQuarantine,
  quarantineShare,
  readShare,
  ShareSlotOccupiedError,
  writeShare,
} from "./share-store.ts";
import {
  mockConnection,
  rawDb,
  bytes,
  freshFactory,
  hex,
  rawPut,
  tab,
  withPatchedStore,
} from "./test-support.ts";

const PAIR = hex(0xab);
const OTHER_PAIR = hex(0xcd);

const leases: RegistrationLease[] = [];
async function writerFor(connection: ReturnType<typeof tab>) {
  const lease = await acquireRegistration(connection, {
    kind: "join",
    origin: "https://rime.example",
    expected: null,
  });
  leases.push(lease);
  return lease.writer;
}

afterEach(async () => {
  await Promise.allSettled(leases.splice(0).map((lease) => lease.end()));
});

describe("JsShareStore: write and read", () => {
  it("resolves with undefined only after the commit, and a second connection reads it back", async () => {
    const factory = freshFactory();
    const writer = tab(factory);
    const reader = tab(factory);
    const store = createShareStore(await writerFor(writer));
    expect(await store.read(PAIR)).toBeNull();
    await expect(store.write(PAIR, bytes(1, 2, 3))).resolves.toBeUndefined();
    expect(await readShare(reader, PAIR)).toEqual(bytes(1, 2, 3));
  });

  it("does not cache: a value changed behind the store is what the next read returns", async () => {
    const connection = tab(freshFactory());
    const store = createShareStore(await writerFor(connection));
    await store.write(PAIR, bytes(1));
    expect(await store.read(PAIR)).toEqual(bytes(1));
    await rawPut(connection, STORES.shares, PAIR, { pairId: PAIR, bytes: bytes(9), writtenAt: 0 });
    expect(await store.read(PAIR)).toEqual(bytes(9));
  });

  it("reads in a new transaction and writes in a strict-durability readwrite one", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    const db = await rawDb(connection);
    const spy = vi.spyOn(db, "transaction");
    await writeShare(writer, PAIR, bytes(1));
    await readShare(connection, PAIR);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[1]).toBe("readwrite");
    expect(spy.mock.calls[0]?.[2]).toEqual({ durability: "strict" });
    expect(spy.mock.calls[1]?.[1]).toBe("readonly");
  });

  it("stores its own copy of the bytes", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    const mine = bytes(1, 2, 3);
    await writeShare(writer, PAIR, mine);
    mine[0] = 99;
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2, 3));
  });

  it("rejects bad input instead of throwing synchronously", async () => {
    const store = createShareStore(await writerFor(tab(freshFactory())));
    await expect(store.write("not hex", bytes(1))).rejects.toThrow(/pairId/u);
    await expect(store.write(PAIR, new Uint8Array(0))).rejects.toThrow(/non-empty/u);
    await expect(store.read("AB")).rejects.toThrow(/pairId/u);
  });
});

describe("a slot is written only when empty or for a retry of the same value", () => {
  it("accepts the same bytes again (a retry) and keeps the slot", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(1, 2));
    await writeShare(writer, PAIR, bytes(1, 2));
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2));
  });

  it("refuses a different value and leaves the original untouched", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(1, 2));
    await expect(writeShare(writer, PAIR, bytes(3, 4))).rejects.toBeInstanceOf(
      ShareSlotOccupiedError,
    );
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2));
  });
});

describe("registration ownership of share writes", () => {
  it("lets exactly one of two tabs win a simultaneous write of different values", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    const options = { kind: "join", origin: "https://rime.example", expected: null } as const;
    const [first, second] = await Promise.allSettled([
      duringRegistration(tabA, options, (writer) => writeShare(writer, PAIR, bytes(1))),
      duringRegistration(tabB, options, (writer) => writeShare(writer, PAIR, bytes(2))),
    ]);
    expect(first).toEqual({ status: "fulfilled", value: undefined });
    expect(second?.status).toBe("rejected");
    expect(second).toHaveProperty("reason.name", RegistrationBusy.name);
    expect(await readShare(tabA, PAIR)).toEqual(bytes(1));
    expect(await readShare(tabB, PAIR)).toEqual(bytes(1));
  });

  it("lets a successor retry the same value, and other pairs stay independent", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    const first = await writerFor(tabA);
    await writeShare(first, PAIR, bytes(5));
    await leases.at(-1)?.end();
    const second = await writerFor(tabB);
    await Promise.all([
      writeShare(second, PAIR, bytes(5)),
      writeShare(second, OTHER_PAIR, bytes(6)),
    ]);
    expect(await readShare(tabA, PAIR)).toEqual(bytes(5));
    expect(await readShare(tabA, OTHER_PAIR)).toEqual(bytes(6));
  });
});

describe("compare-and-delete of leftovers", () => {
  it("deletes only when the slot still holds the inspected bytes, in one readwrite transaction", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(7, 7));
    const db = await rawDb(connection);
    const spy = vi.spyOn(db, "transaction");
    expect(await deleteRemnantIfUnchanged(writer, PAIR, bytes(7, 7))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe("readwrite");
    expect(await readShare(connection, PAIR)).toBeNull();
  });

  it("keeps a slot that changed after it was inspected", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(7, 7));
    await rawPut(connection, STORES.shares, PAIR, { pairId: PAIR, bytes: bytes(8), writtenAt: 0 });
    expect(await deleteRemnantIfUnchanged(writer, PAIR, bytes(7, 7))).toBe(false);
    expect(await readShare(connection, PAIR)).toEqual(bytes(8));
  });

  it("does nothing for an empty slot", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    expect(await deleteRemnantIfUnchanged(writer, PAIR, bytes(1))).toBe(false);
  });
});

describe("quarantine of recoverable-looking values", () => {
  it("moves the exact bytes aside instead of deleting them", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(4, 5, 6));
    expect(await quarantineShare(writer, PAIR, bytes(4, 5, 6), "unreadable")).toBe(true);
    expect(await readShare(connection, PAIR)).toBeNull();
    const kept = await listQuarantine(connection);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.pairId).toBe(PAIR);
    expect(kept[0]?.bytes).toEqual(bytes(4, 5, 6));
    expect(kept[0]?.reason).toBe("unreadable");
  });

  it("leaves a changed slot alone", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(4));
    expect(await quarantineShare(writer, PAIR, bytes(9), "mismatch")).toBe(false);
    expect(await readShare(connection, PAIR)).toEqual(bytes(4));
    expect(await listQuarantine(connection)).toHaveLength(0);
  });

  it("is all or nothing: if the backup cannot be written the slot stays", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await writeShare(writer, PAIR, bytes(4));
    await withPatchedStore(
      "add",
      () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      async () => {
        await expect(quarantineShare(writer, PAIR, bytes(4), "other")).rejects.toMatchObject({
          name: "QuotaExceededError",
        });
      },
    );
    expect(await readShare(connection, PAIR)).toEqual(bytes(4));
  });
});

describe("quota errors are rejections (a real full disk is not reproducible here)", () => {
  it("rejects when a put throws QuotaExceededError, and nothing is written", async () => {
    const connection = tab(freshFactory());
    const writer = await writerFor(connection);
    await withPatchedStore(
      "put",
      () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      async () => {
        await expect(writeShare(writer, PAIR, bytes(1))).rejects.toMatchObject({
          name: "QuotaExceededError",
        });
      },
    );
    expect(await readShare(connection, PAIR)).toBeNull();
  });

  it("rejects when the commit itself aborts with QuotaExceededError", async () => {
    const quota = new DOMException("full", "QuotaExceededError");
    const stubTx = Object.assign(new EventTarget(), {
      error: quota,
      abort: () => {
        // nothing to abort in the stub
      },
      objectStore: () => ({}),
    });
    const stubDb = { transaction: () => stubTx };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub transaction
    const source = mockConnection(() => Promise.resolve(stubDb as unknown as IDBDatabase));
    const pending = write(source, "diagnostics", null, () => {
      queueMicrotask(() => {
        stubTx.dispatchEvent(new Event("abort"));
      });
    });
    await expect(pending).rejects.toMatchObject({ name: "QuotaExceededError" });
  });
});
