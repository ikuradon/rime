// The rows are real: what a browser stored while it came in decides which text it gets.
import { cleanup, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  bindDeviceKeyToAccount,
  type Connection,
  loadRecipientReservation,
  saveDeviceKey,
} from "../../storage/index.ts";
import { duringRegistration } from "../../storage/ownership.ts";
import { recoveryBrowserKey } from "../../storage/recipient-reservation.ts";
import { STORES } from "../../storage/schema.ts";
import {
  bytes,
  freshFactory,
  hex,
  mockConnection,
  rawPut,
  seedAccount,
  seedDevice,
  tab,
} from "../../storage/test-support.ts";

const FAILURE = "アプリの許可を確認できなかったため、署名を止めています。";
const origin = "https://rime.example";
const key = hex(0x11);
const accountId = hex(0x22);
const app = $state({
  phase: "ready",
  account: { key: { publicKey: key }, rt: { db: undefined as Connection | undefined, origin } },
  permissionDiagnostic: { origin, accountId, protocol: 2, reason: "no_epoch_keys", at: 0 },
  permissionFailure: FAILURE,
  refreshDevices: () => Promise.resolve(),
});
vi.mock("../app.svelte.ts", () => ({ app }));

const { default: PermissionNotice } = await import("./PermissionNotice.svelte");

/** A browser that is in: `marker` is the device that a recovery in this browser made, if there was one. */
async function enrolled(marker?: string): Promise<Connection> {
  const db = tab(freshFactory());
  await seedDevice(db, key, bytes(1));
  await seedAccount(db, key, accountId);
  if (marker !== undefined)
    await rawPut(db, STORES.meta, recoveryBrowserKey(origin), { deviceKey: marker });
  return db;
}

/** `RecoveryBrowser.complete()` failed to publish: the registration never completed and its reservation stays. */
async function unpublishedRecovery(): Promise<Connection> {
  const db = tab(freshFactory());
  await duringRegistration(db, { kind: "recover", origin, expected: null }, async (writer) => {
    await saveDeviceKey(writer, key, bytes(1));
    await bindDeviceKeyToAccount(writer, key, accountId);
  });
  expect(await loadRecipientReservation(db, origin)).toEqual({ kind: "recover", key });
  return db;
}

const unreadable = (): Promise<Connection> =>
  Promise.resolve(mockConnection(() => Promise.reject(new Error("unreadable"))));

beforeEach(() => {
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { locks }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  app.permissionDiagnostic.reason = "no_epoch_keys";
});

test.each([
  { who: "a browser that another device added", rows: () => enrolled() },
  { who: "one added after an earlier recovery here", rows: () => enrolled(hex(0x33)) },
])("$who waits for its permissions without an alarm", async ({ rows }) => {
  app.account.rt.db = await rows();
  render(PermissionNotice);
  expect((await screen.findByRole("status")).textContent).toContain("届くのを待っています");
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each([
  { who: "a recovered browser", rows: () => enrolled(key), reason: "no_epoch_keys" },
  {
    who: "a recovered browser that could not publish",
    rows: unpublishedRecovery,
    reason: "no_epoch_keys",
  },
  { who: "a browser with unreadable storage", rows: unreadable, reason: "no_epoch_keys" },
  {
    who: "an added browser with another failure",
    rows: () => enrolled(),
    reason: "verification",
  },
])("$who gets the alert", async ({ rows, reason }) => {
  app.account.rt.db = await rows();
  app.permissionDiagnostic.reason = reason;
  render(PermissionNotice);
  // The notice reads the storage after it renders.
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  expect(screen.getByRole("alert").textContent).toBe(FAILURE);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: "もう一度確認する" })).toBeDefined();
});

test.each(["rules_mismatch", "protocol_mismatch"])(
  "a page of another version than the server (%s) offers the reload, not another check",
  async (reason) => {
    app.account.rt.db = await enrolled();
    app.permissionDiagnostic.reason = reason;
    render(PermissionNotice);
    expect(await screen.findByRole("button", { name: "読み込み直す" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "もう一度確認する" })).toBeNull();
  },
);
