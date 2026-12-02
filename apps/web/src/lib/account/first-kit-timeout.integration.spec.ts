import { fixtureRecipient } from "./integration-support.ts";
/* oxlint-disable import/max-dependencies -- exercises real HTTP, Wasm, storage, and UI sync together */
import { createServer, request, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { seedDevice, seedAccount } from "../storage/test-support.ts";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { append } from "../sync/integration-support.ts";
import { openPermissionLog } from "../sync/index.ts";
import { emptyDb, wasmOf } from "../sync/recovery.integration-support.ts";
import { openAccount, type Account } from "../ui/account-flow.ts";
import { AppState } from "../ui/app.svelte.ts";
import { addDevice } from "../ui/device-flow.ts";
import { registerOwner, stubStorage } from "../ui/flow-support.ts";
import { KitEnrollment } from "./index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "./integration-support.ts";
import { verifySavedKit } from "./recovery-kit.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

interface Scenario {
  name: string;
  phase: "headers" | "body";
  method: "GET" | "POST";
  target: RegExp;
  commitsBeforeRetry: number;
}

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Forward to the actual server, withholding exactly one reply from the device. */
async function pauseResponse({ phase, method, target }: Scenario) {
  const paused = Promise.withResolvers<number>();
  const disconnected = Promise.withResolvers<void>();
  let withheld = false;
  let publishRequests = 0;
  const proxy = createServer((incoming, outgoing) => {
    const path = incoming.url ?? "/";
    if (incoming.method === "POST" && path === "/v1/sync/epochs") publishRequests += 1;
    const pause = !withheld && incoming.method === method && target.test(path);
    if (pause) withheld = true;
    const upstream = request(
      new URL(path, server.address),
      { method: incoming.method, headers: incoming.headers },
      (reply) => {
        const status = reply.statusCode ?? 502;
        if (pause) {
          if (phase === "body") {
            outgoing.writeHead(status, reply.headers);
            outgoing.flushHeaders();
          }
          reply.resume();
          paused.resolve(status);
        } else {
          outgoing.writeHead(status, reply.headers);
          reply.pipe(outgoing);
        }
      },
    );
    upstream.once("error", () => {
      outgoing.destroy();
    });
    outgoing.once("close", () => {
      upstream.destroy();
      if (pause && !outgoing.writableFinished) disconnected.resolve();
    });
    incoming.pipe(upstream);
  });
  const transport = await proxyTransport(proxy);
  return {
    transport,
    paused: paused.promise,
    disconnected: disconnected.promise,
    publishRequests: () => publishRequests,
    close: () => {
      proxy.close();
      proxy.closeAllConnections();
    },
  };
}

async function proxyTransport(proxy: Server): Promise<typeof fetch> {
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("expected a proxy port");
  return (input, init) =>
    fetch(`http://127.0.0.1:${address.port}${new URL(requestUrl(input)).pathname}`, init);
}

async function activateKit(owner: Account) {
  const wasm = await wasmOf();
  const db = emptyDb();
  const key = wasm.DeviceKey.generate();
  const recipient = await fixtureRecipient(wasm, db, server.signed(key), key, "recovery_kit");
  const enrollment = new KitEnrollment(recipient);
  try {
    await addDevice(owner, recipient.invite(), "Timeout test kit", "recovery_kit");
    const file = await enrollment.activate(async (bytes) => {
      try {
        return await server.saveKit(key.publicKey, bytes);
      } finally {
        bytes.fill(0);
      }
    });
    return { file, key: key.publicKey };
  } finally {
    enrollment.free();
    recipient.free();
    key.free();
    db.close();
  }
}

function shortenMembershipRequestTimeouts() {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 20_000 ? 1500 : ms));
}

const cases = [
  {
    name: "a log fetch stalls before response headers",
    phase: "headers",
    method: "GET",
    target: /^\/v1\/sync\/records\/after\/\d+$/u,
    commitsBeforeRetry: 0,
  },
  {
    name: "the committed publication stalls after response headers",
    phase: "body",
    method: "POST",
    target: /^\/v1\/sync\/epochs$/u,
    commitsBeforeRetry: 1,
  },
] as const satisfies readonly Scenario[];

test.skipIf(!available).each(cases.map((scenario, invite) => ({ scenario, invite })))(
  "a later visibility update completes publication in the same tab when $scenario.name",
  async ({ scenario, invite }) => {
    stubStorage();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", document);
    const owner = await registerOwner(server, invite);
    const kit = await activateKit(owner);
    const proxy = await pauseResponse(scenario);
    const app = new AppState();
    const rt = { ...owner.rt, transport: proxy.transport };
    const storage = emptyDb();
    try {
      await app.adopt(await openAccount(rt, owner.key, owner.accountId), true);
      shortenMembershipRequestTimeouts();
      await Promise.all([
        expect(app.refreshDevices()).rejects.toMatchObject({ code: "network" }),
        (async () => {
          expect(await proxy.paused).toBe(200);
          await expect(app.refreshMembership()).rejects.toMatchObject({ code: "network" });
        })(),
        proxy.disconnected,
      ]);
      expect(app.publishedMembers).toBeUndefined();
      expect(proxy.publishRequests()).toBe(scenario.commitsBeforeRetry);

      document.dispatchEvent(new Event("visibilitychange"));
      await expect.poll(() => app.publishedMembers?.has(kit.key), { timeout: 5000 }).toBe(true);
      expect(proxy.publishRequests()).toBe(1);
      await verifySavedKit(await wasmOf(), storage, server.publicOrigin, kit.file, server.forward);
    } finally {
      app.close();
      proxy.close();
      kit.file.fill(0);
      storage.close();
      owner.key.free();
      owner.rt.db.close();
    }
  },
  20_000,
);

async function activateKitAfterHistory(owner: Account) {
  // Use an independent cache for the writes and the offer preflight. The
  // publishing tab must still read the history when its membership changes.
  const db = emptyDb();
  await seedDevice(db, owner.key.publicKey, owner.key.export());
  await seedAccount(db, owner.key.publicKey, owner.accountId);
  const log = openPermissionLog({
    db,
    api: owner.api,
    key: owner.key,
    wasm: owner.rt.wasm,
    accountId: owner.accountId,
    anchor: owner.identity.anchor,
    signerKey: owner.identity.signer.groupKey,
  });
  try {
    for (let i = 1; i <= 257; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each signed entry extends the previous head
      await append(log, {
        kind: "restrict",
        client: owner.key.publicKey,
        operationId: i.toString(16).padStart(64, "0"),
        effect: { kind: "block" },
      });
    }
    return await activateKit({ ...owner, log });
  } finally {
    db.close();
  }
}

function slowHistory() {
  const pages: number[] = [];
  let started = 0;
  let elapsed = 0;
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    const offset = /^\/v1\/sync\/records\/after\/(\d+)$/u.exec(path)?.[1];
    if (offset === undefined || pages.length >= 2) return server.forward(input, init);
    if (pages.length === 0) started = performance.now();
    await delay(10_250, undefined, { signal: init?.signal ?? undefined });
    const reply = await server.forward(input, init);
    pages.push(Number(offset));
    elapsed = performance.now() - started;
    return reply;
  };
  return { transport, pages, elapsed: () => elapsed };
}

test.skipIf(!available)(
  "publishes and verifies the kit after two responsive log pages take over 20 seconds to read",
  async () => {
    stubStorage();
    const owner = await registerOwner(server, 2);
    const storage = emptyDb();
    try {
      const kit = await activateKitAfterHistory(owner);
      try {
        const { transport, elapsed, pages } = slowHistory();
        const app = new AppState();
        app.account = await openAccount({ ...owner.rt, transport }, owner.key, owner.accountId);
        await app.refreshDevices();
        expect(pages).toEqual([1, 257]);
        expect(elapsed()).toBeGreaterThan(20_000);
        expect(app.publishedMembers?.has(kit.key)).toBe(true);
        await verifySavedKit(
          await wasmOf(),
          storage,
          server.publicOrigin,
          kit.file,
          server.forward,
        );
      } finally {
        kit.file.fill(0);
      }
    } finally {
      storage.close();
      owner.key.free();
      owner.rt.db.close();
    }
  },
  85_000,
);
