import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  acquireRegistration,
  recordNewSasStart,
  recordSasPublishing,
  recordSasStart,
  saveDeviceKey,
} from "./index.ts";
import { blockOwnerRelease, freshFactory, rawGet, tab } from "./test-support.ts";
import { seedCurrentAccount } from "./test-job-support.ts";
import { STORES } from "./schema.ts";

const origin = "https://rime.example";
const key = "ab".repeat(32);
const sid = (n: number) => n.toString(16).padStart(32, "0");
/** Makes the given ids one after another, as D2's code generator would. */
const draws = (...ids: number[]) =>
  vi.fn<() => { sid: string }>(() => {
    const next = ids.shift();
    if (next === undefined) throw new Error("unexpected draw");
    return { sid: sid(next) };
  });

afterEach(() => {
  vi.restoreAllMocks();
});

async function reserve(db: ReturnType<typeof tab>) {
  const lease = await acquireRegistration(db, { kind: "join", origin });
  try {
    await saveDeviceKey(lease.writer, key, new Uint8Array([1]));
  } finally {
    await lease.end();
  }
}

test("SAS slot and sid survive close and reload, clock rollback cannot return a slot", async () => {
  const factory = freshFactory();
  const first = tab(factory);
  const later = tab(factory);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await reserve(first);
  const start = async (...ids: number[]) => {
    const lease = await acquireRegistration(later, { kind: "join", origin, mode: "sas" });
    try {
      const recorded = await recordNewSasStart(lease.writer, draws(...ids));
      await recordSasPublishing(lease.writer, recorded.sid);
      return recorded.sid;
    } finally {
      await lease.end();
    }
  };
  try {
    await start(1);
    first.close();
    // An id used before the reload is replaced, and the replacement spends one slot.
    expect(await start(1, 1, 2)).toBe(sid(2));
    clock.mockReturnValue(now + 719_999);
    await expect(start(3)).rejects.toMatchObject({ reason: "mailboxes", retryAfterMs: 1 });
    clock.mockReturnValue(now + 720_000);
    await start(3);
    await expect(start(4)).rejects.toMatchObject({ reason: "budget" });
    clock.mockReturnValue(now - 1);
    await expect(start(4)).rejects.toMatchObject({ reason: "clock" });
    clock.mockReturnValue(now + 86_400_000);
    expect(await start(1, 4)).toBe(sid(4));
    expect(await rawGet(later, STORES.meta, `sas:${origin}:sid:${sid(4)}`)).toMatchObject({
      role: "d2",
      key,
      sid: sid(4),
    });
  } finally {
    first.close();
    later.close();
  }
});

test("only the matching SAS generation can mark publication", async () => {
  const db = tab(freshFactory());
  const initial = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(initial);
  const rowKey = `sas:${origin}:sid:${sid(1)}`;
  try {
    await reserve(db);
    const first = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    try {
      await recordNewSasStart(first.writer, draws(1));
      expect(await rawGet(db, STORES.meta, rowKey)).not.toHaveProperty("publishingAt");
      await expect(recordSasPublishing(first.writer, sid(2))).rejects.toThrow("storage_failed");
      now.mockReturnValue(initial + 1000);
      await recordSasPublishing(first.writer, sid(1));
      now.mockReturnValue(initial + 2000);
      await recordSasPublishing(first.writer, sid(1));
    } finally {
      await first.end();
    }
    const later = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    try {
      await recordNewSasStart(later.writer, draws(2));
      await expect(recordSasPublishing(later.writer, sid(1))).rejects.toThrow("storage_failed");
      expect(await rawGet(db, STORES.meta, rowKey)).toMatchObject({ publishingAt: initial + 2000 });
      expect(await rawGet(db, STORES.meta, `sas:${origin}:starts`)).toEqual([
        initial,
        initial + 2000,
      ]);
    } finally {
      await later.end();
    }
  } finally {
    db.close();
  }
});

test("a stale SAS Writer cannot commit when the persistent release fails", async () => {
  const factory = freshFactory();
  const first = tab(factory);
  const later = tab(factory);
  try {
    await reserve(first);
    const lease = await acquireRegistration(first, { kind: "join", origin, mode: "sas" });
    const failure = blockOwnerRelease();
    await expect(lease.end()).rejects.toBeInstanceOf(Error);
    expect(await rawGet(later, STORES.meta, "registration-owner")).toMatchObject({ held: true });
    failure.mockRestore();
    await expect(recordNewSasStart(lease.writer, draws(1))).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await rawGet(later, STORES.meta, `sas:${origin}:sid:${sid(1)}`)).toBeUndefined();
    const next = await acquireRegistration(later, { kind: "join", origin, mode: "sas" });
    try {
      await recordNewSasStart(next.writer, draws(1));
    } finally {
      await next.end();
    }
  } finally {
    first.close();
    later.close();
  }
});

test("only the current SAS Writer can spend exactly one slot per generation", async () => {
  const db = tab(freshFactory());
  try {
    await reserve(db);
    // @ts-expect-error A connection cannot obtain a registration Writer's authority.
    await expect(recordNewSasStart(db, draws(1))).rejects.toThrow("invalid_request");
    const qr = await acquireRegistration(db, { kind: "join", origin });
    try {
      await expect(recordNewSasStart(qr.writer, draws(1))).rejects.toThrow("invalid_request");
    } finally {
      await qr.end();
    }
    const sas = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    try {
      const results = await Promise.allSettled([
        recordNewSasStart(sas.writer, draws(1)),
        recordNewSasStart(sas.writer, draws(2)),
      ]);
      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
      const prefix = `sas:${origin}`;
      expect(await rawGet(db, STORES.meta, `${prefix}:starts`)).toEqual([expect.any(Number)]);
      expect(await rawGet(db, STORES.meta, `${prefix}:sid:${sid(1)}`)).toMatchObject({
        mode: "sas",
        role: "d2",
        key,
        generation: 3,
      });
      expect(await rawGet(db, STORES.meta, `${prefix}:sid:${sid(2)}`)).toBeUndefined();
    } finally {
      await sas.end();
    }
  } finally {
    db.close();
  }
});

test("a used code is replaced inside the one transaction that spends the slot", async () => {
  const db = tab(freshFactory());
  try {
    await reserve(db);
    const first = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    await recordNewSasStart(first.writer, draws(1));
    await first.end();
    const before = await rawGet(db, STORES.meta, `sas:${origin}:sid:${sid(1)}`);
    const lease = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    // oxlint-disable-next-line typescript/unbound-method -- only counted, then called with its own receiver
    const begin = vi.spyOn(IDBDatabase.prototype, "transaction");
    try {
      const create = draws(1, 2);
      expect(await recordNewSasStart(lease.writer, create)).toEqual({ sid: sid(2) });
      expect(create).toHaveBeenCalledTimes(2);
      expect(begin.mock.calls.filter(([, mode]) => mode === "readwrite")).toHaveLength(1);
    } finally {
      begin.mockRestore();
      await lease.end();
    }
    expect(await rawGet(db, STORES.meta, `sas:${origin}:starts`)).toHaveLength(2);
    expect(await rawGet(db, STORES.meta, `sas:${origin}:sid:${sid(1)}`)).toEqual(before);
  } finally {
    db.close();
  }
});

test("a code typed again on the first device is refused without spending a slot", async () => {
  const db = tab(freshFactory());
  try {
    await seedCurrentAccount(db, key, "cd".repeat(32));
    const open = () =>
      acquireRegistration(db, { kind: "offer", mode: "sas", origin, expected: key });
    const first = await open();
    await recordSasStart(first.writer, sid(1));
    await first.end();
    const again = await open();
    try {
      await expect(recordSasStart(again.writer, sid(1))).rejects.toMatchObject({ reason: "used" });
    } finally {
      await again.end();
    }
    expect(await rawGet(db, STORES.meta, `sas:${origin}:starts`)).toHaveLength(1);
  } finally {
    db.close();
  }
});
