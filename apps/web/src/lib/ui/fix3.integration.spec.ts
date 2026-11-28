/* oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect, eslint/no-loop-func, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies, eslint/no-promise-executor-return, typescript/strict-void-return, eslint/no-await-in-loop -- 差し戻し 3（t110-3 の F1〜F4）の再現。画面が使う関数を実サーバでつなぎ、書き込みの直前・片付けの途中・離脱・期限の境界で時間を止める */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { Deadline, ENROLLMENT_MS } from "../pairing/deadline.ts";
import { FakeClocks, type FakeLocks } from "../pairing/integration-support.ts";
import { lockName } from "../pairing/lock.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { tap, until } from "../pairing/sas-support.ts";
import {
  accountOfDeviceKey,
  currentDevicePublicKey,
  listKnownShares,
  loadPairingIdentity,
  type Connection,
} from "../storage/index.ts";
import {
  addAfterSas,
  addDevice,
  pollJoining,
  releaseRetained,
  sasRecipient,
  startJoining,
  startSasAdding,
  startSasJoining,
} from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import type { Runtime } from "./runtime.ts";

let server: DeviceServer;
beforeEach(async () => {
  stubStorage();
  if (available) server = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  vi.unstubAllGlobals();
  if (available) await server?.close();
});

function held(rt: Runtime): boolean {
  return (rt.locks as unknown as FakeLocks).isHeld(lockName(rt.origin));
}

/**
 * The same connection, except that every `db()` first lets the test look at who is asking (the
 * call stack names the function that is about to open a transaction) and act before it goes on.
 */
function watched(real: Connection, look: (stack: string) => Promise<void>): Connection {
  return new Proxy(real, {
    get(target, property) {
      if (property === "db") {
        return async () => {
          const stack = new Error("who").stack ?? "";
          await look(stack);
          return target.db();
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}

/** Closes the open D2 generation of this profile in a transaction of its own, and waits for it. */
async function closeGenerationBehindTheBack(real: Connection, origin: string): Promise<void> {
  const raw = await real.db();
  const key = `pairing-trial:${origin}:d2`;
  await new Promise<void>((resolve, reject) => {
    const tx = raw.transaction("meta", "readwrite");
    const store = tx.objectStore("meta");
    const request = store.get(key);
    request.addEventListener("success", () => {
      const row: unknown = request.result;
      if (typeof row === "object" && row !== null) {
        store.put({ ...row, open: false, closedReason: "closed behind the back" }, key);
      }
    });
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.addEventListener("error", () => {
      reject(tx.error ?? new Error("close failed"));
    });
  });
}

// F1: the generation closes between the check and the write; the write must not commit.
const STAGES = [
  { name: "the account binding", stack: /bindDeviceKeyToAccount/u },
  { name: "the pin", stack: /savePairingIdentity/u },
  { name: "the known verifying share", stack: /appendKnownShare/u },
] as const;

for (const stage of STAGES) {
  test.skipIf(!available)(
    `F1: ${stage.name} is not saved when the generation closes right before its transaction opens`,
    async () => {
      const owner = await registerOwner(server, 0);
      const real = await browser(server);
      let armed = false;
      const second: Runtime = {
        ...real,
        db: watched(real.db, async (stack) => {
          if (armed && stage.stack.test(stack)) {
            armed = false;
            await closeGenerationBehindTheBack(real.db, real.origin);
          }
        }),
      };
      const joining = required(await startJoining(second), "a QR attempt");
      const job = await addDevice(owner, joining.invite, "Phone", "browser");
      armed = true;
      const outcome = await joining.attempt.confirmBrowser("user").then(
        () => "confirmed",
        (error: unknown) => error,
      );
      expect(armed).toBe(false);
      expect(outcome).not.toBe("confirmed");
      const key = joining.attempt.key.publicKey;
      if (stage.name === "the account binding") {
        expect(await accountOfDeviceKey(real.db, key)).toBeNull();
      } else if (stage.name === "the pin") {
        expect(await loadPairingIdentity(real.db, real.origin, key)).toBeUndefined();
      } else {
        expect(await listKnownShares(real.db, owner.accountId)).toEqual([]);
      }
      await job.close("x").catch(() => {});
      await joining.trial?.close("x").catch(() => {});
    },
    60_000,
  );
}

// F2: a cleanup that overruns its limit cannot change what the next owner works with.
test.skipIf(!available)(
  "F2: a timed-out cleanup cannot replace the current device key once the next trial owns the lock",
  async () => {
    const owner = await registerOwner(server, 0);
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    let armed = false;
    let lists = 0;
    const base = await browser(server, async (input, init) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(href).pathname;
      if (armed && path === "/v1/devices" && (init?.method ?? "GET") === "GET") {
        lists += 1;
        // the cleanup's last look at the device list: its answer is late
        if (lists === 2) {
          const response = await server.forward(input, init);
          reached.resolve();
          await gate.promise;
          return response;
        }
      }
      return server.forward(input, init);
    });
    const second: Runtime = { ...base, pairingTiming: { cleanupLimitMs: 200 } };
    const first = required(await startJoining(second), "the first attempt");
    const job = await addDevice(owner, first.invite, "Phone", "browser");
    await first.attempt.confirmBrowser("user");
    await first.trial?.close("tab closed");
    await job.close("tab closed");
    const kept = required(await startJoining(second), "a pinned attempt");
    const key = kept.attempt.key.publicKey;
    await revokeDevice(owner.api, key);
    armed = true;
    const releasing = releaseRetained(second, kept.trial, kept.attempt.key).then(
      () => "done",
      (error: unknown) => error,
    );
    await reached.promise;
    // the old cleanup does not finish: the lock is let go after its limit (20 s without the test's
    // shortened limit), and the next trial of the same profile takes it
    await until(() => !held(second), "the lock to be let go", 30_000);
    const next = required(await startJoining(second), "the next attempt");
    expect(await currentDevicePublicKey(second.db)).toBe(key);
    gate.resolve();
    await releasing;
    // the old cleanup went on after the answer came; it changed nothing of the next owner's
    await new Promise((done) => setTimeout(done, 400));
    expect(await currentDevicePublicKey(second.db)).toBe(key);
    expect(held(second)).toBe(true);
    await next.trial?.close("x").catch(() => {});
  },
  90_000,
);

// F3: the page ends while the first start has not been answered: the lock is not kept for it.
test.skipIf(!available)(
  "F3: leaving the page while D1's first QR start is unanswered lets the lock go",
  async () => {
    const owner = await registerOwner(server, 0);
    const second = await browser(server);
    const joining = required(await startJoining(second), "a QR attempt");
    const gate = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const watch = tap(async (request, send) => {
      if (request.method === "POST" && request.path === "/v1/enrollments") {
        const response = await send();
        sent.resolve();
        await gate.promise;
        return response;
      }
      return null;
    });
    const ownerRt: Runtime = { ...owner.rt, pairingTiming: { inflightWaitMs: 200 } };
    const gated = { ...owner, rt: ownerRt, api: server.signed(owner.key, watch.fetcher) };
    const lifetime = new AbortController();
    const adding = addDevice(gated, joining.invite, "Phone", "browser", lifetime.signal).then(
      () => "started",
      () => "refused",
    );
    await sent.promise;
    lifetime.abort();
    // the start was sent and has not been answered: the page is gone, the lock must not stay
    await until(() => !held(ownerRt), "the lock to be let go", 5000);
    gate.resolve();
    await adding;
    // nothing was contributed for it afterwards
    expect(
      watch.seen.filter(
        (request) => request.method === "POST" && request.path.endsWith("/messages"),
      ),
    ).toHaveLength(0);
    expect(held(ownerRt)).toBe(false);
    await joining.trial?.close("x").catch(() => {});
  },
  60_000,
);

// F4: D2's deadline is the last check before a request leaves, after the generation's.
test.skipIf(!available)(
  "F4: D2 sends nothing once its window passes while the generation is being checked",
  async () => {
    const ownerAccount = await registerOwner(server, 0);
    const clocks = new FakeClocks();
    const seenFetch: { seen: { method: string; path: string }[] } = { seen: [] };
    const real = await browser(server, (input, init) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenFetch.seen.push({ method: init?.method ?? "GET", path: new URL(href).pathname });
      return server.forward(input, init);
    });
    let watching = false;
    let sawOp = false;
    let advanced = false;
    let sentBefore = -1;
    const second: Runtime = {
      ...real,
      db: watched(real.db, (stack) => {
        if (advanced) return Promise.resolve();
        if (!watching) return Promise.resolve();
        if (/saveOp/u.test(stack)) sawOp = true;
        else if (sawOp && /Trial\.guard/u.test(stack)) {
          // the durable operation is saved; while the generation is being checked, the window ends
          advanced = true;
          sentBefore = seenFetch.seen.filter(
            (request) => request.method === "POST" && request.path.endsWith("/messages"),
          ).length;
          clocks.advance(ENROLLMENT_MS + 60_000);
        }
        return Promise.resolve();
      }),
    };
    const views: { d1?: SasView; d2?: SasView } = {};
    const joining = required(
      await startSasJoining(second, (view) => {
        views.d2 = view;
      }),
      "a SAS joining",
    );
    await until(() => views.d2?.phase === "waiting", "the sid to be published");
    const adding = await startSasAdding(
      ownerAccount,
      required(views.d2, "D2's view").sid,
      (view) => {
        views.d1 = view;
      },
    );
    await until(
      () => views.d1?.phase === "comparing" && views.d2?.phase === "comparing",
      "both to compare",
      20_000,
    );
    await adding.driver.confirm();
    await joining.driver.confirm();
    const [o1, o2] = await Promise.all([adding.driver.result(), joining.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
    const added = await addAfterSas(ownerAccount, adding, o1, "Phone");
    const attempt = sasRecipient(second, joining, {
      ...o2,
      enrollment: new Deadline(ENROLLMENT_MS, clocks),
    });
    watching = true;
    await pollJoining(second, attempt).catch(() => null);
    expect(advanced).toBe(true);
    const after = seenFetch.seen.filter(
      (request) => request.method === "POST" && request.path.endsWith("/messages"),
    ).length;
    expect(after - sentBefore).toBe(0);
    await added.close("x").catch(() => {});
    await joining.trial.close("x").catch(() => {});
  },
  90_000,
);
