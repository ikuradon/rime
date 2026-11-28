import { describe, expect, it, vi } from "vite-plus/test";

import { transact, type DbSource } from "./db.ts";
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
  bytes,
  freshFactory,
  hex,
  rawPut,
  tab,
  withPatchedStore,
  testWriter,
} from "./test-support.ts";

const PAIR = hex(0xab);
const OTHER_PAIR = hex(0xcd);

describe("JsShareStore: write and read", () => {
  it("resolves with undefined only after the commit, and a second connection reads it back", async () => {
    const factory = freshFactory();
    const writer = tab(factory);
    const reader = tab(factory);
    const store = createShareStore(testWriter(writer));
    expect(await store.read(PAIR)).toBeNull();
    await expect(store.write(PAIR, bytes(1, 2, 3))).resolves.toBeUndefined();
    expect(await readShare(reader, PAIR)).toEqual(bytes(1, 2, 3));
  });

  it("does not cache: a value changed behind the store is what the next read returns", async () => {
    const connection = tab(freshFactory());
    const store = createShareStore(testWriter(connection));
    await store.write(PAIR, bytes(1));
    expect(await store.read(PAIR)).toEqual(bytes(1));
    await rawPut(connection, STORES.shares, PAIR, { pairId: PAIR, bytes: bytes(9), writtenAt: 0 });
    expect(await store.read(PAIR)).toEqual(bytes(9));
  });

  it("reads in a new transaction and writes in a strict-durability readwrite one", async () => {
    const connection = tab(freshFactory());
    const db = await connection.db();
    const spy = vi.spyOn(db, "transaction");
    await writeShare(testWriter(connection), PAIR, bytes(1));
    await readShare(connection, PAIR);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[1]).toBe("readwrite");
    expect(spy.mock.calls[0]?.[2]).toEqual({ durability: "strict" });
    expect(spy.mock.calls[1]?.[1]).toBe("readonly");
  });

  it("stores its own copy of the bytes", async () => {
    const connection = tab(freshFactory());
    const mine = bytes(1, 2, 3);
    await writeShare(testWriter(connection), PAIR, mine);
    mine[0] = 99;
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2, 3));
  });

  it("rejects bad input instead of throwing synchronously", async () => {
    const store = createShareStore(testWriter(tab(freshFactory())));
    await expect(store.write("not hex", bytes(1))).rejects.toThrow(/pairId/u);
    await expect(store.write(PAIR, new Uint8Array(0))).rejects.toThrow(/non-empty/u);
    await expect(store.read("AB")).rejects.toThrow(/pairId/u);
  });
});

describe("a slot is written only when empty or for a retry of the same value", () => {
  it("accepts the same bytes again (a retry) and keeps the slot", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(1, 2));
    await writeShare(testWriter(connection), PAIR, bytes(1, 2));
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2));
  });

  it("refuses a different value and leaves the original untouched", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(1, 2));
    await expect(writeShare(testWriter(connection), PAIR, bytes(3, 4))).rejects.toBeInstanceOf(
      ShareSlotOccupiedError,
    );
    expect(await readShare(connection, PAIR)).toEqual(bytes(1, 2));
  });

  it("lets exactly one of two tabs win a simultaneous write of different values", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const serviceWorker = tab(factory);
    const outcomes = await Promise.allSettled([
      writeShare(testWriter(tabA), PAIR, bytes(1, 1, 1)),
      writeShare(testWriter(serviceWorker), PAIR, bytes(2, 2, 2)),
    ]);
    const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const lost = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBeInstanceOf(ShareSlotOccupiedError);
    const stored = await readShare(tabA, PAIR);
    expect([bytes(1, 1, 1), bytes(2, 2, 2)]).toContainEqual(stored);
    // Whoever won is what both contexts now read.
    expect(await readShare(serviceWorker, PAIR)).toEqual(stored);
  });

  it("lets two tabs retry the same value at once, and other pairs stay independent", async () => {
    const factory = freshFactory();
    const tabA = tab(factory);
    const tabB = tab(factory);
    await Promise.all([
      writeShare(testWriter(tabA), PAIR, bytes(5)),
      writeShare(testWriter(tabB), PAIR, bytes(5)),
      writeShare(testWriter(tabB), OTHER_PAIR, bytes(6)),
    ]);
    expect(await readShare(tabA, PAIR)).toEqual(bytes(5));
    expect(await readShare(tabA, OTHER_PAIR)).toEqual(bytes(6));
  });
});

describe("compare-and-delete of leftovers", () => {
  it("deletes only when the slot still holds the inspected bytes, in one readwrite transaction", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(7, 7));
    const db = await connection.db();
    const spy = vi.spyOn(db, "transaction");
    expect(await deleteRemnantIfUnchanged(testWriter(connection), PAIR, bytes(7, 7))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe("readwrite");
    expect(await readShare(connection, PAIR)).toBeNull();
  });

  it("keeps a slot that changed after it was inspected", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(7, 7));
    await rawPut(connection, STORES.shares, PAIR, { pairId: PAIR, bytes: bytes(8), writtenAt: 0 });
    expect(await deleteRemnantIfUnchanged(testWriter(connection), PAIR, bytes(7, 7))).toBe(false);
    expect(await readShare(connection, PAIR)).toEqual(bytes(8));
  });

  it("does nothing for an empty slot", async () => {
    const connection = tab(freshFactory());
    expect(await deleteRemnantIfUnchanged(testWriter(connection), PAIR, bytes(1))).toBe(false);
  });
});

describe("quarantine of recoverable-looking values", () => {
  it("moves the exact bytes aside instead of deleting them", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(4, 5, 6));
    expect(await quarantineShare(testWriter(connection), PAIR, bytes(4, 5, 6), "unreadable")).toBe(
      true,
    );
    expect(await readShare(connection, PAIR)).toBeNull();
    const kept = await listQuarantine(connection);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.pairId).toBe(PAIR);
    expect(kept[0]?.bytes).toEqual(bytes(4, 5, 6));
    expect(kept[0]?.reason).toBe("unreadable");
  });

  it("leaves a changed slot alone", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(4));
    expect(await quarantineShare(testWriter(connection), PAIR, bytes(9), "mismatch")).toBe(false);
    expect(await readShare(connection, PAIR)).toEqual(bytes(4));
    expect(await listQuarantine(connection)).toHaveLength(0);
  });

  it("is all or nothing: if the backup cannot be written the slot stays", async () => {
    const connection = tab(freshFactory());
    await writeShare(testWriter(connection), PAIR, bytes(4));
    await withPatchedStore(
      "add",
      () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      async () => {
        await expect(
          quarantineShare(testWriter(connection), PAIR, bytes(4), "other"),
        ).rejects.toMatchObject({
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
    await withPatchedStore(
      "put",
      () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      async () => {
        await expect(writeShare(testWriter(connection), PAIR, bytes(1))).rejects.toMatchObject({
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
    const source: DbSource = {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stub transaction
      db: () => Promise.resolve(stubDb as unknown as IDBDatabase),
    };
    const pending = transact(source, [STORES.permissionLog], "readwrite", null, () => {
      queueMicrotask(() => {
        stubTx.dispatchEvent(new Event("abort"));
      });
    });
    await expect(pending).rejects.toMatchObject({ name: "QuotaExceededError" });
  });
});
