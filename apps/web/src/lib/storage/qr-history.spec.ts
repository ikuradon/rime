import { expect, test } from "vite-plus/test";
import { acquireRegistration } from "./ownership.ts";
import { qrPrefix, type QrRecord } from "./qr-trials.ts";
import { pruneQrHistory } from "./qr-history.ts";
import { STORES } from "./schema.ts";
import { seedCurrentAccount } from "./test-job-support.ts";
import { bytes, freshFactory, hex, rawGet, rawPut, seedDevice, tab } from "./test-support.ts";

test("QR history compares expired settled rows across peers and keeps clocks needed for unresolved starts", async () => {
  const db = tab(freshFactory());
  const origin = "https://rime.example";
  const key = hex(1);
  const scope = { origin, key, account: hex(2), peer: hex(3) };
  await seedCurrentAccount(db, key, scope.account);
  const donor = await acquireRegistration(db, { origin, kind: "offer", expected: key });
  const seed = async (peer: string, id: string, result?: QrRecord["result"], clock = 1100) => {
    const prefix = qrPrefix({ ...scope, peer });
    const slot = prefix + id;
    await rawPut(db, STORES.meta, "time:" + prefix, clock);
    await rawPut(db, STORES.meta, slot, {
      v: 5,
      owner: "old",
      generation: 1,
      purpose: "user",
      id,
      ts: 1,
      // The record parser treats a missing result as unresolved.
      result,
    });
    return { slot, clock: "time:" + prefix };
  };
  try {
    const swept = await seed(hex(4), hex(11), "expired");
    const unresolved = await seed(hex(5), hex(12));
    const protectedA = await seed(hex(6), hex(13), "active");
    const future = await seed(hex(7), hex(14), "expired", 1200);
    await pruneQrHistory(donor.writer, scope, 1101, { peers: [hex(6)] });
    expect(await rawGet(db, STORES.meta, swept.slot)).toBeUndefined();
    expect(await rawGet(db, STORES.meta, swept.clock)).toBeUndefined();
    for (const row of [unresolved, protectedA, future]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Check the record and its own clock together.
      const values = await Promise.all([
        rawGet(db, STORES.meta, row.slot),
        rawGet(db, STORES.meta, row.clock),
      ]);
      expect(values.every((value) => value !== undefined)).toBe(true);
    }
  } finally {
    await donor.end();
    db.close();
  }
});

test("receiver history keeps candidate evidence and settled tickets through their expiry second", async () => {
  const db = tab(freshFactory());
  const scope = { origin: "https://rime.example", key: hex(1) };
  await seedDevice(db, scope.key, bytes(1));
  const lease = await acquireRegistration(db, { ...scope, kind: "join", expected: scope.key });
  const prefix = qrPrefix(scope);
  const protectedId = hex(10);
  const expired = hex(11);
  const atDeadline = hex(12);
  const future = hex(13);
  const seed = (id: string, expiresAt: number) =>
    rawPut(db, STORES.meta, prefix + id, {
      v: 5,
      owner: "old",
      generation: 1,
      purpose: "signer",
      id,
      result: "closed",
      ticket: { id, expiresAt },
    });
  try {
    await Promise.all([
      seed(protectedId, 9),
      seed(expired, 9),
      seed(atDeadline, 10),
      seed(future, 11),
    ]);
    await pruneQrHistory(lease.writer, scope, 10, { enrollments: [protectedId] });
    expect(await rawGet(db, STORES.meta, prefix + expired)).toBeUndefined();
    expect(await rawGet(db, STORES.meta, prefix + protectedId)).toBeDefined();
    expect(await rawGet(db, STORES.meta, prefix + atDeadline)).toBeDefined();
    expect(await rawGet(db, STORES.meta, prefix + future)).toBeDefined();
    await pruneQrHistory(lease.writer, scope, 11);
    expect(await rawGet(db, STORES.meta, prefix + protectedId)).toBeUndefined();
    expect(await rawGet(db, STORES.meta, prefix + atDeadline)).toBeUndefined();
    expect(await rawGet(db, STORES.meta, prefix + future)).toBeDefined();
  } finally {
    await lease.end();
    db.close();
  }
});
