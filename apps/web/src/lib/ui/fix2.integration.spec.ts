/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies, eslint/no-promise-executor-return, typescript/strict-void-return -- 差し戻し 2（t110-2 の R1・R4・R5・R6）の回帰試験。画面が使う関数を実サーバでつなぎ、開始の途中の離脱・再読込・完了・保持 A の失効を再現する */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { RetainedLost } from "../account/recipient.ts";
import { revokeDevice } from "../account/index.ts";
import { PairingLockError } from "../pairing/lock.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import type { FakeLocks } from "../pairing/integration-support.ts";
import { lockName } from "../pairing/lock.ts";
import { enrollmentStarts, tap } from "../pairing/sas-support.ts";
import { loadPairingIdentity } from "../storage/index.ts";
import {
  abandonJoining,
  addDevice,
  pollJoining,
  releaseRetained,
  startJoining,
  startSasJoining,
} from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: DeviceServer;
beforeEach(async () => {
  stubStorage();
  if (available) server = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  vi.unstubAllGlobals();
  if (available) await server?.close();
});

function held(rt: Awaited<ReturnType<typeof browser>>): boolean {
  return (rt.locks as unknown as FakeLocks).isHeld(lockName(rt.origin));
}

function urlOf(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

// R1: leaving the page while a start has not sent anything yet ends it with nothing sent.
test.skipIf(!available)(
  "R1: leaving while D1's QR start is waiting for the device list sends no start or contribution",
  async () => {
    const owner = await registerOwner(server, 0);
    const second = await browser(server);
    const joining = required(await startJoining(second), "a QR attempt");
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const watch = tap(async (request) => {
      if (request.method === "GET" && request.path === "/v1/devices") {
        reached.resolve();
        await gate.promise;
      }
      return null;
    });
    const gated = { ...owner, api: server.signed(owner.key, watch.fetcher) };
    const lifetime = new AbortController();
    const adding = addDevice(gated, joining.invite, "Phone", "browser", lifetime.signal).then(
      () => "started",
      () => "refused",
    );
    await reached.promise;
    lifetime.abort();
    gate.resolve();
    await adding;
    expect(enrollmentStarts(watch.seen)).toHaveLength(0);
    expect(
      watch.seen.filter(
        (request) => request.method === "POST" && request.path.endsWith("/messages"),
      ),
    ).toHaveLength(0);
    expect(held(owner.rt)).toBe(false);
    await joining.trial?.close("x");
  },
  40_000,
);

test.skipIf(!available)(
  "R1: leaving while D2's SAS start is waiting for its first request sends nothing to the relay",
  async () => {
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const sent: string[] = [];
    let first = true;
    const second = await browser(server, async (input, init) => {
      const path = new URL(urlOf(input)).pathname;
      sent.push(`${init?.method ?? "GET"} ${path}`);
      if (first && path === "/v1/server") {
        first = false;
        reached.resolve();
        await gate.promise;
      }
      return server.forward(input, init);
    });
    const lifetime = new AbortController();
    const starting = startSasJoining(second, () => {}, lifetime.signal).then(
      () => "started",
      () => "refused",
    );
    await reached.promise;
    lifetime.abort();
    gate.resolve();
    await starting;
    expect(sent.filter((line) => line.startsWith("PUT /v1/pairings"))).toHaveLength(0);
    expect(held(second)).toBe(false);
  },
  30_000,
);

// R4: a registration that appears right after the first look is found by the second look.
test.skipIf(!available)(
  "R4: a start that lands right after D2's first look keeps D2 from starting a new attempt",
  async () => {
    const owner = await registerOwner(server, 0);
    const first = await browser(server);
    const joining = required(await startJoining(first), "the first attempt");
    await joining.trial?.close("tab closed");
    let stray: Awaited<ReturnType<typeof addDevice>> | undefined;
    let looked = 0;
    const reloaded = {
      ...first,
      transport: async (input: string | URL | Request, init?: RequestInit) => {
        const response = await server.forward(input, init);
        const path = new URL(urlOf(input)).pathname;
        if (path === "/v1/devices/self/enrollments") {
          looked += 1;
          // D2's first look is the request and its one automatic retry after "unauthorized"
          // (the server does not know its key yet). D1's old start lands right after them.
          if (looked === 2) stray = await addDevice(owner, joining.invite, "Phone", "browser");
        }
        return response;
      },
    };
    await expect(startJoining(reloaded)).rejects.toMatchObject({ code: "conflict" });
    expect(held(first)).toBe(false);
    await stray?.close("x");
  },
  40_000,
);

// R5: "complete" is judged again when the page asks, not only when the plan was made.
test.skipIf(!available)(
  "R5: an already complete device is no longer reported complete once it is revoked",
  async () => {
    const owner = await registerOwner(server, 0);
    const second = await browser(server);
    const joining = required(await startJoining(second), "an attempt");
    const job = await addDevice(owner, joining.invite, "Phone", "browser");
    const joined = required(await pollJoining(second, joining.attempt), "an active second browser");
    await job.finish();
    const again = await addDevice(owner, joining.invite, "Phone", "browser");
    expect(await again.confirmed()).toBe(true);
    await revokeDevice(owner.api, joined.account.key.publicKey);
    expect(await again.confirmed()).toBe(false);
    await again.close("x");
  },
  60_000,
);

// R6: with A kept, a B that never comes still ends the attempt when A is gone; an unreachable
// server does not.
async function keptAttempt() {
  const owner = await registerOwner(server, 0);
  let closedProbe = false;
  let offline = false;
  const second = await browser(server, (input, init) => {
    const path = new URL(urlOf(input)).pathname;
    if (offline && init?.method === "POST") return Promise.reject(new TypeError("offline"));
    if (
      closedProbe &&
      init?.method === "POST" &&
      /^\/v1\/enrollments\/[0-9a-f]{64}\/messages$/u.test(path)
    ) {
      return Promise.resolve(
        Response.json({ error: { code: "enrollment_closed" } }, { status: 409 }),
      );
    }
    return server.forward(input, init);
  });
  const first = required(await startJoining(second), "the first attempt");
  const job = await addDevice(owner, first.invite, "Phone", "browser");
  await first.attempt.confirmBrowser("user");
  await first.trial?.close("tab closed");
  await job.close("tab closed");
  const kept = required(await startJoining(second), "a pinned attempt");
  expect(kept.attempt.retainedUserPair()).toBeDefined();
  return {
    owner,
    second,
    kept,
    lose: () => {
      closedProbe = true;
    },
    cut: () => {
      offline = true;
    },
  };
}

test.skipIf(!available)(
  "R6: a lost A ends the attempt while B has not come, and the next attempt starts from A and B",
  async () => {
    const { second, kept, lose } = await keptAttempt();
    lose();
    await expect(pollJoining(second, kept.attempt)).rejects.toBeInstanceOf(RetainedLost);
    await releaseRetained(second, kept.trial, kept.attempt.key);
    expect(
      await loadPairingIdentity(second.db, second.origin, kept.attempt.key.publicKey),
    ).toBeUndefined();
    expect(held(second)).toBe(false);
  },
  60_000,
);

test.skipIf(!available)(
  "R6: an unreachable server is not a lost A: the pin stays",
  async () => {
    const { second, kept, cut } = await keptAttempt();
    cut();
    await expect(pollJoining(second, kept.attempt)).rejects.not.toBeInstanceOf(RetainedLost);
    expect(
      await loadPairingIdentity(second.db, second.origin, kept.attempt.key.publicKey),
    ).toBeDefined();
    await kept.trial?.close("x");
  },
  60_000,
);

// M2 (behaviour): while an abandoned attempt is being settled, another tab is still refused.
test.skipIf(!available)(
  "M2: another tab cannot start while the abandoned attempt's registrations are still being settled",
  async () => {
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let settling = false;
    let gated = false;
    const second = await browser(server, async (input, init) => {
      const path = new URL(urlOf(input)).pathname;
      if (settling && !gated && path === "/v1/devices") {
        gated = true;
        reached.resolve();
        await gate.promise;
      }
      return server.forward(input, init);
    });
    const first = required(await startJoining(second), "the first attempt");
    // a second start in the same profile, for the key that the first one chose
    settling = true;
    const abandoning = abandonJoining(second, first.trial, first.attempt.key, "switch");
    await reached.promise;
    await expect(startJoining(second)).rejects.toBeInstanceOf(PairingLockError);
    gate.resolve();
    await abandoning;
    expect(held(second)).toBe(false);
  },
  40_000,
);
