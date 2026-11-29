import { expect, test } from "vite-plus/test";
import {
  notificationSettings,
  observeCurrentDevice,
  saveNotificationSetting,
  STORES,
} from "./index.ts";
import { revokedKey } from "./current-device.ts";
import { CURRENT_REVISION } from "./ownership-rows.ts";
import { approvalFixtureOrigin as origin, seedCurrentAccount } from "./test-job-support.ts";
import { freshFactory, hex, must, rawPut, tab } from "./test-support.ts";

const device = hex(1);
const account = hex(2);
const signal = new AbortController().signal;

async function fixture() {
  const factory = freshFactory();
  const first = tab(factory);
  const second = tab(factory);
  await seedCurrentAccount(first, device, account);
  const observe = async (db: typeof first) =>
    must(await observeCurrentDevice(db, origin, { key: device, account }));
  const [a, b] = await Promise.all([observe(first), observe(second)]);
  return { first, second, a, b };
}

test("concurrent edits to different switches merge over a legacy partial row", async () => {
  const { first, second, a, b } = await fixture();
  await rawPut(first, STORES.meta, "notification_settings", { automatic: true });
  expect(await notificationSettings(second, signal)).toEqual({ details: true, automatic: true });
  await Promise.all([
    saveNotificationSetting(first, a, "details", false),
    saveNotificationSetting(second, b, "automatic", false),
  ]);
  expect(await notificationSettings(second, signal)).toEqual({ details: false, automatic: false });
  await saveNotificationSetting(second, b, "details", true);
  expect(await notificationSettings(first, signal)).toEqual({ details: true, automatic: false });
});

const staleRows: [string, string, IDBValidKey, unknown][] = [
  ["a later current revision", STORES.meta, CURRENT_REVISION, { v: 5, revision: 1 }],
  ["a device tombstone", STORES.meta, revokedKey(origin, device), { account }],
  ["a log tombstone", STORES.permissionLog, [origin, account, device, "revoked"], true],
];

test.each(staleRows)("rejects a save after %s", async (_change, store, key, value) => {
  const { first, second, a } = await fixture();
  await saveNotificationSetting(first, a, "details", false);
  await rawPut(second, store, key, value);
  expect(await saveNotificationSetting(first, a, "automatic", true)).toBeUndefined();
  expect(await notificationSettings(second, signal)).toEqual({ details: false, automatic: false });
});
