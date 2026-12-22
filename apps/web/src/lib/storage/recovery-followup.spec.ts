/* oxlint-disable typescript/no-unsafe-type-assertion -- the line above asserts that the question exists */
import { expect, test } from "vite-plus/test";
import { recoveryBrowserKey } from "./recipient-reservation.ts";
import { answerRecovery, recoveryFollowup, type RecoveryFollowup } from "./recovery-followup.ts";
import { STORES } from "./schema.ts";
import { bytes, freshFactory, hex, rawPut, seedAccount, seedDevice, tab } from "./test-support.ts";

const origin = "https://rime.example";
const key = hex(0x11);

async function enrolled(marker?: string) {
  const db = tab(freshFactory());
  await seedDevice(db, key, bytes(1));
  await seedAccount(db, key, hex(0x22));
  if (marker !== undefined)
    await rawPut(db, STORES.meta, recoveryBrowserKey(origin), { deviceKey: marker });
  return db;
}

test("a recovered browser is asked until it answers, and the answer stays", async () => {
  const db = await enrolled(key);
  const open = await recoveryFollowup(db, origin);
  expect(open?.answered).toBe(false);
  expect(await answerRecovery(db, open as RecoveryFollowup)).toBe(true);
  expect((await recoveryFollowup(db, origin))?.answered).toBe(true);
});

test("an answer given for an earlier recovery does not answer this one", async () => {
  const db = await enrolled(key);
  await rawPut(db, STORES.meta, `recovery-answered:${origin}`, { deviceKey: hex(0x33) });
  expect((await recoveryFollowup(db, origin))?.answered).toBe(false);
});

test.each([undefined, hex(0x33)])(
  "a browser whose current device did not come from a recovery is not asked (marker %s)",
  async (marker) => {
    expect(await recoveryFollowup(await enrolled(marker), origin)).toBeUndefined();
  },
);
