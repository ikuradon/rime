// oxlint-disable eslint/max-lines-per-function -- each case follows one SW event from its start to its rows
// B1 (t442 option 2): no storage work of the SW outlives its event, and rows are written once, at the end.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { DB_NAME } from "../storage/index.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { EventScopes } from "./event-scope.ts";

const run = crypto.randomUUID();

beforeEach(() => {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A fake extendable event: the promises given to `waitUntil`, and whether they all settled. */
function extendable() {
  const waits: Promise<unknown>[] = [];
  let ended = false;
  return {
    event: {
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      },
    },
    get ended() {
      return ended;
    },
    async end(): Promise<void> {
      // Iterated again: a settled promise may have registered more.
      for (let seen = -1; seen !== waits.length;) {
        seen = waits.length;
        // oxlint-disable-next-line eslint/no-await-in-loop -- wait for what the settled work registered
        await Promise.allSettled(waits);
      }
      ended = true;
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function setup() {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({ run, diagnostics, database: DB_NAME });
  return { db, diagnostics, scopes };
}

test("a row emitted after the event has ended starts no transaction until the next event, which writes it", async () => {
  const { diagnostics, scopes } = setup();
  const first = extendable();
  const scope = scopes.open(first.event, "push");
  diagnostics.local("push-received", {});
  scope.close();
  await first.end();
  expect(scopes.live()).toBe(false);

  const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
  diagnostics.local("notice-display-timeout", {});
  await sleep(300);
  expect(transaction).not.toHaveBeenCalled();

  const next = extendable();
  scopes.open(next.event, "notificationclick").close();
  await next.end();
  // One ring transaction: the late row and the click's own rows.
  expect(transaction).toHaveBeenCalledOnce();
  expect((await diagnostics.read()).map(({ event, swEvent }) => [event, swEvent])).toEqual([
    ["sw-event-start", "push"],
    ["push-received", undefined],
    ["sw-event-end", "push"],
    ["notice-display-timeout", undefined],
    ["sw-event-start", "notificationclick"],
    ["sw-event-end", "notificationclick"],
  ]);
});

test("the event stays open until adopted work settles, also work adopted while it waits", async () => {
  const { diagnostics, scopes } = setup();
  const fake = extendable();
  const scope = scopes.open(fake.event, "push");
  let late = false;
  scope.waitUntil(
    (async () => {
      await sleep(10);
      // A race helper stopped waiting for this one.
      scopes.adopt(
        (async () => {
          await sleep(200);
          scopes.adopt(
            (async () => {
              await sleep(100);
              late = true;
            })(),
          );
        })(),
      );
    })(),
  );
  scope.close();
  const ending = fake.end();
  await sleep(150);
  expect(fake.ended).toBe(false);
  await ending;
  expect(late).toBe(true);
  expect(scopes.outstanding()).toBe(0);
  const end = (await diagnostics.read()).find(({ event }) => event === "sw-event-end");
  expect(end).toMatchObject({ run, swEvent: "push", result: "ok", pending: 0 });
});

test("adopted work that never settles ends the wait at the bound, and the rows are still written", async () => {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({ run, diagnostics, database: DB_NAME, drainMs: 200 });
  const fake = extendable();
  const scope = scopes.open(fake.event, "push");
  scopes.adopt(Promise.withResolvers<void>().promise);
  diagnostics.local("push-received", {});
  scope.close();
  await fake.end();
  expect(scopes.outstanding()).toBe(1);
  expect(await diagnostics.read()).toEqual([
    expect.objectContaining({ event: "sw-event-start", swEvent: "push" }),
    expect.objectContaining({ event: "push-received" }),
    expect.objectContaining({ event: "sw-event-end", swEvent: "push", result: "timeout" }),
  ]);
});

test("a message event writes its rows only when it was slow or left work behind", async () => {
  const { diagnostics, scopes } = setup();
  const quick = extendable();
  const tick = scopes.open(quick.event, "message");
  tick.waitUntil(sleep(10));
  tick.close();
  await quick.end();
  expect(await diagnostics.read()).toEqual([]);

  const slow = new EventScopes({ run, diagnostics, database: DB_NAME, drainMs: 50 });
  const stuck = extendable();
  slow.adopt(Promise.withResolvers<void>().promise);
  slow.open(stuck.event, "message").close();
  await stuck.end();
  expect(
    (await diagnostics.read()).map(({ event, swEvent, result }) => [event, swEvent, result]),
  ).toEqual([
    ["sw-event-start", "message", undefined],
    ["sw-event-end", "message", "timeout"],
  ]);
});
