// oxlint-disable import/max-dependencies, eslint/max-lines -- The real-server scenarios share the registration, recovery and join fixtures.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { loadRecipientReservation, STORES } from "../storage/index.ts";
import {
  bytes,
  freshFactory,
  hex,
  rawGet,
  rawPut,
  seedAccount,
  seedDevice,
  snapshotStorage,
  tab,
} from "../storage/test-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { boot } from "./account-flow.ts";
import { addDevice, cancelJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import type { Runtime } from "./runtime.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

const owner = "registration-owner";
const marker = (origin: string) => `recovery-browser:${origin}`;
const endpoints = ["GET /v1/server", "GET /v1/devices/self/enrollments"];

function observe() {
  const calls: string[] = [];
  const transport: typeof fetch = (request, options) => {
    calls.push(`${options?.method ?? "GET"} ${new URL(requestUrl(request)).pathname}`);
    return server.forward(request, options);
  };
  return { calls, transport };
}

async function unchangedRows(db: ReturnType<typeof tab>, meta: string[], device?: string) {
  return (await snapshotStorage(db)).map(([store, keys, values]) => [
    store,
    keys.flatMap((key, index) =>
      (store === STORES.meta && typeof key === "string" && meta.includes(key)) ||
      (store === STORES.deviceKeys && key === device)
        ? []
        : [[key, values[index]]],
    ),
  ]);
}

async function openRecovery(rt: Runtime) {
  const wasm = await wasmForSync();
  return RecoveryBrowser.open(wasm, rt.db, rt.origin, true, rt.transport);
}

async function startThenLeave(rt: Runtime): Promise<string> {
  const attempt = await openRecovery(rt);
  try {
    return attempt.recipient().deviceKey;
  } finally {
    await attempt.release();
    attempt.free();
  }
}

async function startNext(
  kind: "account" | "join" | "recover",
  rt: Runtime,
  invite = 0,
): Promise<string> {
  if (kind === "recover") return startThenLeave(rt);
  if (kind === "account") {
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "After recovery",
      invite: server.invite(invite),
    });
    try {
      const { account } = await registration.run();
      const key = account.key.publicKey;
      account.key.free();
      return key;
    } finally {
      await registration.free();
    }
  }
  const joining = required(await startJoining(rt), "new invitation");
  const key = joining.attempt.key.publicKey;
  expect(await loadRecipientReservation(rt.db, rt.origin)).toEqual({ kind: "join", key });
  await joining.attempt.releaseLease();
  joining.attempt.free();
  joining.attempt.key.free();
  return key;
}

async function legacyRecovery() {
  stubStorage();
  const observed = observe();
  const fixture = await browser(server, observed.transport);
  const factory = freshFactory();
  const old = tab(factory, 4);
  const rt = { ...fixture, db: tab(factory) };
  const device = rt.wasm.DeviceKey.generate();
  try {
    await seedDevice(old, device.publicKey, device.export());
    return { old, rt, key: device.publicKey, calls: observed.calls };
  } finally {
    device.free();
  }
}

test.skipIf(!available)(
  "cancelling a v4 recovery after migration allows fresh registration",
  async () => {
    const { old, rt, key, calls } = await legacyRecovery();
    await rawPut(old, STORES.meta, marker(rt.origin), { deviceKey: key });
    await rawPut(old, STORES.meta, marker("https://other.example"), { deviceKey: hex(7) });
    old.close();
    // The first v5 boot sees the v4 key before any supply has been sent.
    const state = await boot(rt);
    try {
      expect(state.kind).toBe("joining");
      expect(calls).toEqual([
        "GET /v1/devices/self/revocation",
        "GET /v1/server",
        "GET /v1/devices/self/revocation",
      ]);
      calls.length = 0;
      expect(await loadRecipientReservation(rt.db, rt.origin)).toEqual({ kind: "recover", key });
      const omitted = [owner, marker(rt.origin), "current-device-revision", "current_device_key"];
      const before = await unchangedRows(rt.db, omitted, key);
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("cancelled");
      expect(await unchangedRows(rt.db, omitted, key)).toEqual(before);
      expect(await rawGet(rt.db, STORES.meta, marker(rt.origin))).toBeUndefined();
      expect(await rawGet(rt.db, STORES.deviceKeys, key)).toBeUndefined();
      expect(await rawGet(rt.db, STORES.meta, "current-device-revision")).toEqual({
        v: 5,
        revision: 1,
      });
      expect(await boot(rt)).toEqual({ kind: "none" });
      expect(calls).toEqual([...endpoints, ...endpoints, endpoints[1], ...endpoints]);
      calls.length = 0;
      expect(await startNext("account", rt, 2)).not.toBe(key);
      expect(calls.filter((call) => call === "POST /v1/accounts")).toHaveLength(1);
    } finally {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- Free the key even when a later assertion fails.
      if (state.kind === "joining") state.key.free();
      rt.db.close();
    }
  },
  30_000,
);

// oxlint-disable vitest/no-conditional-in-test -- The inputs and outcomes are fixed by the parameter for each case.
test
  .skipIf(!available)
  .each(["mismatch", "unknown", "other origin", "uncertain op", "bound"] as const)(
  "migrated recovery preserves all data with %s",
  async (mode) => {
    const { old, rt, key, calls } = await legacyRecovery();
    const origin = mode === "other origin" ? "https://other.example" : rt.origin;
    await rawPut(old, STORES.meta, marker(origin), {
      deviceKey: mode === "mismatch" ? hex(9) : key,
      ...(mode === "unknown" && { v: 99 }),
    });
    const id = hex(3);
    const uncertain = mode === "uncertain op";
    if (mode === "bound") await seedAccount(old, key, hex(8));
    if (uncertain)
      await rawPut(old, STORES.ops, id, {
        opId: id,
        kind: `${rt.origin} ${key} POST /v1/enrollments`,
        detail: bytes(1),
        createdAt: 0,
      });
    old.close();
    const before = await unchangedRows(rt.db, [owner]);
    try {
      expect(await loadRecipientReservation(rt.db, rt.origin)).toEqual(
        uncertain ? { kind: "recover", key } : null,
      );
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("checking");
      expect(await unchangedRows(rt.db, [owner])).toEqual(before);
      expect(calls).toEqual(uncertain ? [...endpoints, ...endpoints] : []);
    } finally {
      rt.db.close();
    }
  },
);
// oxlint-enable vitest/no-conditional-in-test

test.skipIf(!available).each(["account", "join", "recover"] as const)(
  "cancelling an interrupted recovery allows a fresh %s",
  async (next) => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const key = await startThenLeave(rt);
    const reservation = required(
      await loadRecipientReservation(rt.db, rt.origin),
      "recovery reservation",
    );
    expect(reservation).toEqual({ kind: "recover", key });
    const unrelated = marker("https://other.example");
    await rawPut(rt.db, STORES.meta, unrelated, { deviceKey: hex(7) });
    const omitted = [
      owner,
      marker(rt.origin),
      "registration-reservation",
      "current-device-revision",
      "current_device_key",
    ];
    const before = await unchangedRows(rt.db, omitted, key);
    observed.calls.length = 0;
    try {
      await expect(cancelJoining(rt, reservation.key, undefined, reservation.kind)).resolves.toBe(
        "cancelled",
      );
      expect(await unchangedRows(rt.db, omitted, key)).toEqual(before);
      expect(await rawGet(rt.db, STORES.meta, marker(rt.origin))).toBeUndefined();
      expect(await rawGet(rt.db, STORES.meta, "registration-reservation")).toBeUndefined();
      expect(await rawGet(rt.db, STORES.deviceKeys, key)).toBeUndefined();
      expect(await rawGet(rt.db, STORES.meta, "current-device-revision")).toEqual({
        v: 5,
        revision: 2,
      });
      expect(await boot(rt)).toEqual({ kind: "none" });
      expect(observed.calls).toEqual([...endpoints, ...endpoints, endpoints[1], ...endpoints]);
      observed.calls.length = 0;
      expect(await startNext(next, rt)).not.toBe(key);
      expect(observed.calls).toContain(endpoints[0]);
      expect(observed.calls.includes("POST /v1/accounts")).toBe(next === "account");
    } finally {
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "cancelling recovery closes both confirmed recipient enrollments",
  async () => {
    stubStorage();
    const source = await registerOwner(server, 1);
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const attempt = await openRecovery(rt);
    const { deviceKey: key, invite } = attempt.recipient();
    const offers = await addDevice(
      source,
      required(invite, "recovery invite"),
      "Cancelled",
      "browser",
    );
    try {
      await attempt.release();
      const omitted = [
        owner,
        marker(rt.origin),
        "registration-reservation",
        "current-device-revision",
        "current_device_key",
      ];
      const before = await unchangedRows(rt.db, omitted, key);
      observed.calls.length = 0;
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("cancelled");
      expect(await unchangedRows(rt.db, omitted, key)).toEqual(before);
      expect(
        observed.calls.filter((call) => call.startsWith("POST /v1/enrollments/")),
      ).toHaveLength(2);
      expect(await loadRecipientReservation(rt.db, rt.origin)).toBeNull();
    } finally {
      await offers.finish();
      attempt.free();
      source.key.free();
      source.rt.db.close();
      rt.db.close();
    }
  },
);

test.skipIf(!available)(
  "an uncertain recovery operation keeps the reservation and every other row",
  async () => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const key = await startThenLeave(rt);
    const id = hex(3);
    await rawPut(rt.db, STORES.ops, id, {
      opId: id,
      kind: `${rt.origin} ${key} POST /v1/enrollments`,
      detail: bytes(1),
      createdAt: 0,
    });
    const before = await unchangedRows(rt.db, [owner]);
    observed.calls.length = 0;
    try {
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("checking");
      expect(await unchangedRows(rt.db, [owner])).toEqual(before);
      expect(observed.calls).toEqual([...endpoints, ...endpoints]);
    } finally {
      rt.db.close();
    }
  },
);

test.skipIf(!available)(
  "a mismatched recovery marker prevents cancellation and is preserved",
  async () => {
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const key = await startThenLeave(rt);
    await rawPut(rt.db, STORES.meta, marker(rt.origin), { deviceKey: hex(9) });
    const before = await unchangedRows(rt.db, [owner]);
    observed.calls.length = 0;
    try {
      expect(await loadRecipientReservation(rt.db, rt.origin)).toBeNull();
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("checking");
      expect(await unchangedRows(rt.db, [owner])).toEqual(before);
      expect(observed.calls).toEqual([]);
    } finally {
      rt.db.close();
    }
  },
);

// oxlint-disable vitest/no-conditional-in-test -- Run the same race against the v4 and v5 fixtures and inject the edit at a fixed request.
test.skipIf(!available).each([false, true])(
  "a recovery marker changed during cancellation survives the final transaction (migrated: %s)",
  async (migrated) => {
    const observed = observe();
    const legacy = migrated ? await legacyRecovery() : undefined;
    const rt = legacy?.rt ?? (await browser(server));
    rt.transport = async (request, options) => {
      const response = await observed.transport(request, options);
      if (observed.calls.length === 5)
        await rawPut(rt.db, STORES.meta, marker(rt.origin), { deviceKey: hex(9) });
      return response;
    };
    const key = legacy?.key ?? (await startThenLeave(rt));
    if (legacy !== undefined) {
      await rawPut(legacy.old, STORES.meta, marker(rt.origin), { deviceKey: key });
      legacy.old.close();
    }
    const before = await unchangedRows(rt.db, [owner, marker(rt.origin)]);
    observed.calls.length = 0;
    try {
      await expect(cancelJoining(rt, key, undefined, "recover")).resolves.toBe("checking");
      expect(await unchangedRows(rt.db, [owner, marker(rt.origin)])).toEqual(before);
      expect(await rawGet(rt.db, STORES.meta, marker(rt.origin))).toEqual({ deviceKey: hex(9) });
      expect(observed.calls).toEqual([...endpoints, ...endpoints, endpoints[1], ...endpoints]);
    } finally {
      rt.db.close();
    }
  },
);
// oxlint-enable vitest/no-conditional-in-test

test.skipIf(!available)(
  "a bound incomplete device has no recipient reservation to cancel",
  async () => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const key = rt.wasm.DeviceKey.generate();
    try {
      await seedDevice(rt.db, key.publicKey, key.export());
      await seedAccount(rt.db, key.publicKey, hex(8));
      expect(await boot(rt)).toMatchObject({ kind: "joining" });
      expect(await loadRecipientReservation(rt.db, rt.origin)).toBeNull();
      expect(observed.calls).toEqual([
        "GET /v1/devices/self/revocation",
        "GET /v1/server",
        "GET /v1/devices/self/revocation",
      ]);
    } finally {
      key.free();
      rt.db.close();
    }
  },
);
