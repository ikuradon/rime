// The rows are real: what a browser stored while it came in decides which text it gets.
import { cleanup, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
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
const adder = hex(0x44);
const browser = (deviceKey: string, state: "active" | "revoked") => ({
  device_key: deviceKey,
  kind: "browser",
  state,
});
const app = $state({
  phase: "ready",
  account: {
    key: { publicKey: key },
    identity: { senderKey: adder },
    rt: { db: undefined as Connection | undefined, origin },
  },
  list: { devices: [browser(key, "active"), browser(adder, "active")] },
  addedHere: undefined as boolean | undefined,
  get awaitingPermissions(): boolean {
    return this.addedHere === true && this.permissionDiagnostic.reason === "no_epoch_keys";
  },
  permissionDiagnostic: { origin, accountId, protocol: 2, reason: "no_epoch_keys", at: 0 },
  permissionFailure: FAILURE,
  refreshDevices: () => Promise.resolve(),
});
vi.mock("../app.svelte.ts", () => ({ app }));
vi.mock("../../account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));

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
  app.list.devices = [browser(key, "active"), browser(adder, "active")];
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

// t549: the wait ends only while a device that can hand the permissions over is in front.
test("the band names a device that can hand the permissions over, or the way back when none is left", async () => {
  app.account.rt.db = await enrolled();
  render(PermissionNotice);
  const band = await screen.findByRole("status");
  expect(band.textContent).toContain("この端末を追加した端末で Rime を開き、届くまで");
  expect(screen.queryByRole("link")).toBeNull();

  app.list.devices = [browser(key, "active"), browser(adder, "revoked"), browser(hex(9), "active")];
  await tick();
  expect(band.textContent).toContain("ほかの有効な端末で Rime");
  expect(screen.queryByRole("link")).toBeNull();

  app.list.devices = [browser(key, "active"), browser(adder, "revoked")];
  await tick();
  expect(band.textContent).not.toContain("Rime を開き");
  expect(band.textContent).toContain(
    "有効な復旧キットのファイルがあれば、別のブラウザか別の端末で",
  );
  expect(band.textContent).toContain("このままにしておいてください");
  // A link opens in this browser, where the recovery is refused because of the saved device.
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText("https://kit.example")).toBeTruthy();
  expect(screen.getByRole("button", { name: "アドレスをコピー" })).toBeTruthy();
});

test("in the iPhone home-screen app the way back is Safari, by address", async () => {
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)",
    standalone: true,
  });
  app.account.rt.db = await enrolled();
  app.list.devices = [browser(key, "active"), browser(adder, "revoked")];
  render(PermissionNotice);
  const band = await screen.findByRole("status");
  expect(band.textContent).toContain("Safari で復旧キットのページを開いて");
  expect(screen.queryByRole("link")).toBeNull();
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
