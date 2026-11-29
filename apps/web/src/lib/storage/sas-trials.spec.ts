import { afterEach, expect, test, vi } from "vite-plus/test";
import { acquireRegistration, recordSasStart, saveDeviceKey } from "./index.ts";
import { blockOwnerRelease, freshFactory, rawGet, tab } from "./test-support.ts";
import { STORES } from "./schema.ts";

const origin = "https://rime.example";
const key = "ab".repeat(32);
const sid = (n: number) => n.toString(16).padStart(32, "0");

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
  const start = async (n: number) => {
    const lease = await acquireRegistration(later, { kind: "join", origin, mode: "sas" });
    try {
      await recordSasStart(lease.writer, sid(n));
    } finally {
      await lease.end();
    }
  };
  try {
    await start(1);
    first.close();
    await expect(start(1)).rejects.toMatchObject({ reason: "used" });
    await start(2);
    clock.mockReturnValue(now + 719_999);
    await expect(start(3)).rejects.toMatchObject({ reason: "mailboxes", retryAfterMs: 1 });
    clock.mockReturnValue(now + 720_000);
    await start(3);
    await expect(start(4)).rejects.toMatchObject({ reason: "budget" });
    clock.mockReturnValue(now - 1);
    await expect(start(4)).rejects.toMatchObject({ reason: "clock" });
    clock.mockReturnValue(now + 86_400_000);
    await expect(start(1)).rejects.toMatchObject({ reason: "used" });
    await start(4);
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
    await expect(recordSasStart(lease.writer, sid(1))).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await rawGet(later, STORES.meta, `sas:${origin}:sid:${sid(1)}`)).toBeUndefined();
    const next = await acquireRegistration(later, { kind: "join", origin, mode: "sas" });
    try {
      await recordSasStart(next.writer, sid(1));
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
    await expect(recordSasStart(db, sid(1))).rejects.toThrow("invalid_request");
    const qr = await acquireRegistration(db, { kind: "join", origin });
    try {
      await expect(recordSasStart(qr.writer, sid(1))).rejects.toThrow("invalid_request");
    } finally {
      await qr.end();
    }
    const sas = await acquireRegistration(db, { kind: "join", origin, mode: "sas" });
    try {
      const results = await Promise.allSettled([
        recordSasStart(sas.writer, sid(1)),
        recordSasStart(sas.writer, sid(2)),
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
