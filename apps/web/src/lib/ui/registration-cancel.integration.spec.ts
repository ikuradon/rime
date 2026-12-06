// oxlint-disable eslint/max-lines, import/max-dependencies, vitest/no-conditional-in-test -- Real-server fixtures inspect variant setup and persisted state.
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import { STORES, loadRegistrationProgress, readShare } from "../storage/index.ts";
import { snapshotStorage, type tab } from "../storage/test-support.ts";
import { boot } from "./account-flow.ts";
import { addDevice, cancelJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";
import { RegistrationInviteNeeded } from "./registration-invite-needed.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(7);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

type Connection = ReturnType<typeof tab>;
const lifecycle = [STORES.meta, "registration-owner"] as const;
const cancelled = [
  lifecycle,
  [STORES.meta, "account-registration"],
  [STORES.meta, "registration-reservation"],
  [STORES.meta, "current-device-revision"],
  [STORES.meta, "current_device_key"],
] as const;

async function unchangedRows(db: Connection, omitted: readonly (readonly [string, string])[]) {
  return (await snapshotStorage(db)).map(([store, keys, values]) => [
    store,
    keys.flatMap((key, index) =>
      omitted.some(([name, id]) => name === store && id === key) ? [] : [[key, values[index]]],
    ),
  ]);
}

function observe() {
  const calls: string[] = [];
  const transport: typeof fetch = (request, options) => {
    calls.push(`${options?.method ?? "GET"} ${new URL(requestUrl(request)).pathname}`);
    return server.forward(request, options);
  };
  return { calls, transport };
}

test.skipIf(!available)(
  "an expired cancellation cannot clear the reservation after the final server reply",
  async () => {
    const elapsed = vi.spyOn(performance, "now").mockReturnValue(100);
    let lists = 0;
    const rt = await browser(server, (request, options) => {
      if (requestUrl(request).endsWith("/v1/devices/self/enrollments")) {
        lists += 1;
        if (lists === 2) elapsed.mockReturnValue(20_101);
        return Promise.resolve(Response.json({ enrollments: [] }));
      }
      return server.forward(request, options);
    });
    const joining = required(await startJoining(rt), "expiring cancellation");
    try {
      await joining.attempt.releaseLease();
      const before = await unchangedRows(rt.db, [lifecycle]);
      await expect(cancelJoining(rt, joining.attempt.key.publicKey)).resolves.toBe("checking");
      expect(lists).toBe(2);
      expect(await unchangedRows(rt.db, [lifecycle])).toEqual(before);
    } finally {
      joining.attempt.free();
      joining.attempt.key.free();
      elapsed.mockRestore();
      rt.db.close();
    }
  },
);

test.skipIf(!available)(
  "an explicitly rejected invite can be re-entered for the same reservation",
  async () => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const registration = await Registration.start(rt, {
      kind: "dkg",
      name: "Invite",
      invite: "wrong",
    });
    const initial = required(await boot(rt), "starting registration");
    expect(initial.kind).toBe("registering");
    const key = required(initial.kind === "registering" ? initial.key : undefined, "reserved key");
    observed.calls.length = 0;
    const before = await unchangedRows(rt.db, [lifecycle]);
    try {
      await expect(registration.run()).rejects.toBeInstanceOf(RegistrationInviteNeeded);
      expect(await unchangedRows(rt.db, [lifecycle])).toEqual(before);
      expect(observed.calls).toEqual(["GET /v1/server", "POST /v1/accounts"]);
      const { account } = await registration.run(undefined, server.invite(0));
      expect(account.key.publicKey).toBe(key.publicKey);
      expect(observed.calls.filter((call) => call === "POST /v1/accounts")).toHaveLength(2);
      await expect(
        loadRegistrationProgress(rt.db, rt.origin, key.publicKey),
      ).resolves.toBeUndefined();
      account.key.free();
    } finally {
      key.free();
      await registration.free();
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "starting over releases an unsent reservation, then a new account can register",
  async () => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const first = await Registration.start(rt, { kind: "dkg", name: "Abandoned" });
    const state = await boot(rt);
    const key = required(state.kind === "registering" ? state.key : undefined, "abandoned key");
    observed.calls.length = 0;
    const omitted = [...cancelled, [STORES.deviceKeys, key.publicKey] as const];
    const before = await unchangedRows(rt.db, omitted);
    try {
      await expect(first.abandon()).resolves.toBe("cancelled");
      expect(observed.calls).toEqual([]);
      expect(await unchangedRows(rt.db, omitted)).toEqual(before);
      expect(await boot(rt)).toEqual({ kind: "none" });
      const next = await Registration.start(rt, {
        kind: "dkg",
        name: "Fresh",
        invite: server.invite(1),
      });
      try {
        const { account } = await next.run();
        expect(account.key.publicKey).not.toBe(key.publicKey);
        expect(observed.calls.filter((call) => call === "POST /v1/accounts")).toHaveLength(1);
        account.key.free();
      } finally {
        await next.free();
      }
    } finally {
      key.free();
      await first.free();
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available).each([
  [false, 2],
  [true, 5],
] as const)(
  "cancel preserves an unknown create operation even when committed server-side: %s",
  async (committed, index) => {
    stubStorage();
    const observed = observe();
    const rt = await browser(server, async (request, options) => {
      if (options?.method === "POST" && requestUrl(request).endsWith("/v1/accounts")) {
        observed.calls.push("POST /v1/accounts");
        if (committed) {
          const reply = await server.forward(request, options);
          await reply.body?.cancel();
        }
        throw new Error("response was lost");
      }
      return observed.transport(request, options);
    });
    const first = await Registration.start(rt, {
      kind: "dkg",
      name: "Uncertain",
      invite: server.invite(index),
    });
    try {
      await expect(first.run()).rejects.toMatchObject({ code: "network" });
      const before = await unchangedRows(rt.db, [lifecycle]);
      expect(observed.calls).toEqual(["GET /v1/server", "POST /v1/accounts", "POST /v1/accounts"]);
      await expect(first.abandon()).resolves.toBe("checking");
      expect(await unchangedRows(rt.db, [lifecycle])).toEqual(before);
      expect(observed.calls).toEqual(["GET /v1/server", "POST /v1/accounts", "POST /v1/accounts"]);
      const state = await boot(rt);
      expect(state.kind).toBe("registering");
      if (state.kind === "registering") state.key.free();
    } finally {
      await first.free();
      rt.db.close();
    }
  },
);

test.skipIf(!available)("an explicitly stopped QR with no offer permits recovery", async () => {
  stubStorage();
  const observed = observe();
  const rt = await browser(server, observed.transport);
  const joining = required(await startJoining(rt), "QR");
  try {
    await joining.attempt.releaseLease();
    const omitted = [...cancelled, [STORES.deviceKeys, joining.attempt.key.publicKey] as const];
    const before = await unchangedRows(rt.db, omitted);
    observed.calls.length = 0;
    await expect(cancelJoining(rt, joining.attempt.key.publicKey)).resolves.toBe("cancelled");
    expect(await unchangedRows(rt.db, omitted)).toEqual(before);
    expect(await boot(rt)).toEqual({ kind: "none" });
    expect(observed.calls).toContain("GET /v1/devices/self/enrollments");
    expect(observed.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    const recovered = await RecoveryBrowser.open(
      await wasmForSync(),
      rt.db,
      rt.origin,
      true,
      observed.transport,
    );
    try {
      expect(recovered.recipient().deviceKey).not.toBe(joining.attempt.key.publicKey);
    } finally {
      await recovered.release();
      recovered.free();
    }
  } finally {
    joining.attempt.free();
    joining.attempt.key.free();
    rt.db.close();
  }
});

test.skipIf(!available)(
  "stopping a QR closes authenticated server enrollments before permitting registration",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 3);
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const joining = required(await startJoining(rt), "QR with offers");
    const offered = await addDevice(owner, joining.invite, "Cancelled", "browser");
    try {
      await joining.attempt.prepare();
      observed.calls.length = 0;
      await joining.attempt.releaseLease();
      expect(
        observed.calls.filter((call) => call.startsWith("POST /v1/enrollments/")),
      ).toHaveLength(2);
      const omitted = [...cancelled, [STORES.deviceKeys, joining.attempt.key.publicKey] as const];
      const before = await unchangedRows(rt.db, omitted);
      observed.calls.length = 0;
      await expect(cancelJoining(rt, joining.attempt.key.publicKey)).resolves.toBe("cancelled");
      expect(await unchangedRows(rt.db, omitted)).toEqual(before);
      expect(
        observed.calls.filter((call) =>
          /^POST \/v1\/enrollments\/[a-f0-9]{64}\/messages$/u.test(call),
        ),
      ).toHaveLength(0);
      expect(await boot(rt)).toEqual({ kind: "none" });
      const first = await Registration.start(rt, {
        kind: "dkg",
        name: "After QR",
        invite: server.invite(4),
      });
      try {
        const { account } = await first.run();
        expect(account.key.publicKey).not.toBe(joining.attempt.key.publicKey);
        account.key.free();
      } finally {
        await first.free();
      }
    } finally {
      await offered.finish();
      joining.attempt.free();
      joining.attempt.key.free();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "stopping a QR preserves the reservation and the share when A is active",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 6);
    const observed = observe();
    const rt = await browser(server, observed.transport);
    const joining = required(await startJoining(rt), "partially active QR");
    const offered = await addDevice(owner, joining.invite, "Active A", "browser");
    try {
      const active = await joining.attempt.confirmBrowser("user");
      await joining.attempt.releaseLease();
      const before = await unchangedRows(rt.db, [lifecycle]);
      observed.calls.length = 0;
      await expect(cancelJoining(rt, joining.attempt.key.publicKey)).rejects.toMatchObject({
        reason: "saved",
      });
      expect(await unchangedRows(rt.db, [lifecycle])).toEqual(before);
      expect(await readShare(rt.db, active)).not.toBeNull();
      expect(
        observed.calls.filter((call) => call.startsWith("POST /v1/enrollments/")),
      ).toHaveLength(1);
      const restarted = required(await startJoining(rt), "retained A retry");
      expect(restarted.attempt.retainedUserPair() === active).toBe(true);
      await restarted.attempt.releaseLease();
      restarted.attempt.free();
      restarted.attempt.key.free();
      expect(await readShare(rt.db, active)).not.toBeNull();
    } finally {
      await offered.finish();
      joining.attempt.free();
      joining.attempt.key.free();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  30_000,
);
