import { expect, test } from "vite-plus/test";
import { acquireRegistration } from "./ownership.ts";
import { qrPrefix, type QrRecord } from "./qr-trials.ts";
import { pruneQrHistory } from "./qr-history.ts";
import { STORES } from "./schema.ts";
import { seedCurrentAccount } from "./test-job-support.ts";
import { freshFactory, hex, rawGet, rawPut, tab } from "./test-support.ts";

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
