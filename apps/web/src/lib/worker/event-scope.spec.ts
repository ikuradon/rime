// oxlint-disable eslint/max-lines-per-function, eslint/max-lines -- each case follows one SW event from its start to its rows
// B1 (t442 option 2): no storage work of the SW outlives its event, and rows are written once, at the end.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { DB_NAME, STORES, transactionCensus } from "../storage/index.ts";
import { freshFactory, rawDb, stallTransactions, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { EventScopes } from "./event-scope.ts";

const run = crypto.randomUUID();
const mainReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name === DB_NAME;

beforeEach(() => {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
});
afterEach(() => {
  // A census installed by a test wraps that test's stall; both go with it.
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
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
  // Dropped once its drain expired: later events do not wait for it again.
  expect(scopes.outstanding()).toBe(0);
  expect(await diagnostics.read()).toEqual([
    expect.objectContaining({ event: "sw-event-start", swEvent: "push" }),
    expect.objectContaining({ event: "push-received" }),
    expect.objectContaining({ event: "sw-event-end", swEvent: "push", result: "timeout" }),
  ]);
});

test("adopted work that never settles is waited for by one event only, not by every later one", async () => {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({ run, diagnostics, database: DB_NAME, drainMs: 200 });
  const first = extendable();
  const push = scopes.open(first.event, "push");
  scopes.adopt(Promise.withResolvers<void>().promise);
  push.close();
  await first.end();
  const next = extendable();
  const started = Date.now();
  scopes.open(next.event, "notificationclick").close();
  await next.end();
  expect(Date.now() - started).toBeLessThan(150);
  const ends = (await diagnostics.read()).filter(({ event }) => event === "sw-event-end");
  expect(ends.map(({ swEvent, result }) => [swEvent, result])).toEqual([
    ["push", "timeout"],
    ["notificationclick", "ok"],
  ]);
});

test("a main-database transaction still queued when the bound runs out keeps the event until it settles", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  // Like WebKit behind a frozen holder: the readwrite is queued, and its complete event waits for the holder.
  const stall = stallTransactions("late", mainReadwrite);
  try {
    const census = transactionCensus();
    const diagnostics = new WorkerDiagnostics(db, "worker");
    const scopes = new EventScopes({ run, diagnostics, census, database: DB_NAME, drainMs: 100 });
    const fake = extendable();
    const scope = scopes.open(fake.event, "notificationclick");
    // A fence release the job gave up waiting for: adopted, and its transaction queued on the main database.
    const queued = raw.transaction(STORES.workerDiagnostics, "readwrite");
    queued.objectStore(STORES.workerDiagnostics).put(1, "queued-release");
    scopes.adopt(
      new Promise((resolve) => {
        queued.addEventListener("complete", resolve);
      }),
    );
    scope.close();
    const ending = fake.end();
    await sleep(400);
    expect(fake.ended).toBe(false);
    // The end row is written at the bound, with the main database's open transaction.
    const end = (await diagnostics.read()).find(({ event }) => event === "sw-event-end");
    expect(end).toMatchObject({ swEvent: "notificationclick", result: "timeout", pending: 1 });

    stall.release();
    await ending;
    expect(census?.open(DB_NAME)).toBe(0);
    const rows = await diagnostics.read();
    expect(rows.at(-1)).toMatchObject({
      event: "sw-event-released",
      swEvent: "notificationclick",
      attempt: end?.attempt,
    });
  } finally {
    stall.restore();
  }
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

/** A main-database readwrite and a promise of its commit (held by a "late" stall until `release()`). */
function queueMainWrite(raw: IDBDatabase, key: string): Promise<void> {
  const queued = raw.transaction(STORES.workerDiagnostics, "readwrite");
  queued.objectStore(STORES.workerDiagnostics).put(1, key);
  return new Promise((resolve) => {
    queued.addEventListener("complete", () => {
      resolve();
    });
  });
}

// t443 rework 2 (t446 P2-1, t447 P2-1): the bound covers adopted work only, never the event's own work.
test("own work past the bound that then queues a main-database write keeps the event until it settles, and live() stays true", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const stall = stallTransactions("late", mainReadwrite);
  try {
    const census = transactionCensus();
    const diagnostics = new WorkerDiagnostics(db, "worker");
    const scopes = new EventScopes({ run, diagnostics, census, database: DB_NAME, drainMs: 100 });
    const fake = extendable();
    const scope = scopes.open(fake.event, "push");
    const liveDuringOwnWork: boolean[] = [];
    scope.waitUntil(
      (async () => {
        await sleep(300);
        liveDuringOwnWork.push(scopes.live());
        // Like a fence release the job gave up on after 2.5 s: adopted, its transaction queued behind a holder.
        scopes.adopt(queueMainWrite(raw, "late-release"));
        liveDuringOwnWork.push(scopes.live());
      })(),
    );
    scope.close();
    const ending = fake.end();
    await sleep(600);
    expect(liveDuringOwnWork).toEqual([true, true]);
    expect(fake.ended).toBe(false);
    expect(census?.open(DB_NAME)).toBe(1);
    stall.release();
    await ending;
    expect(census?.open(DB_NAME)).toBe(0);
    const rows = await diagnostics.read();
    expect(rows.find(({ event }) => event === "sw-event-end")).toMatchObject({
      result: "timeout",
      pending: 1,
    });
    expect(rows.at(-1)).toMatchObject({ event: "sw-event-released", swEvent: "push" });
  } finally {
    stall.restore();
  }
});

// t443 rework 2 (t447 device note): a held global keeps getting events (a page's tick every 5 s). Their rows are
// folded into one row, so the rows of the event that started the hold stay in the 128-row ring. t450: held means
// a main-database transaction stuck for `holdMs`, and the row names the oldest event in flight.
test("events that open while an earlier one is held write one held row, and the released row counts them", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const stall = stallTransactions("late", mainReadwrite);
  try {
    const census = transactionCensus();
    const diagnostics = new WorkerDiagnostics(db, "worker");
    const scopes = new EventScopes({
      run,
      diagnostics,
      census,
      database: DB_NAME,
      drainMs: 100,
      holdMs: 100,
    });
    const first = extendable();
    const push = scopes.open(first.event, "push");
    // The push's own work queues a main-database write and ends; the write stays queued behind the holder.
    void queueMainWrite(raw, "held");
    push.waitUntil(Promise.resolve());
    push.close();
    const ending = [first.end()];
    await sleep(200);
    for (const type of ["message", "message", "notificationclick"] as const) {
      const next = extendable();
      const scope = scopes.open(next.event, type);
      scope.waitUntil(sleep(2_100));
      scope.close();
      ending.push(next.end());
    }
    await sleep(2_400);
    stall.release();
    await Promise.all(ending);
    const rows = (await diagnostics.read()).filter(({ event }) => event.startsWith("sw-event"));
    expect(rows.map(({ event, swEvent }) => [event, swEvent])).toEqual([
      ["sw-event-start", "push"],
      ["sw-event-end", "push"],
      ["sw-event-held", "push"],
      ["sw-event-released", "push"],
    ]);
    expect(rows.at(-1)?.count).toBe(3);
  } finally {
    stall.restore();
  }
}, 10_000);

/** A main-database readwrite kept busy (one request after another) until `release()`. */
function busyMainWrite(raw: IDBDatabase): { transaction: IDBTransaction; release: () => void } {
  const transaction = raw.transaction(STORES.workerDiagnostics, "readwrite");
  let held = true;
  const next = (): void => {
    if (held)
      transaction.objectStore(STORES.workerDiagnostics).get("x").addEventListener("success", next);
  };
  next();
  return {
    transaction,
    release: () => {
      held = false;
    },
  };
}

// t450 (t449 M8): the census is read again after every wait, not only once.
test("a main-database transaction started as the first one settles still keeps the event", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const census = transactionCensus();
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({ run, diagnostics, census, database: DB_NAME });
  const first = busyMainWrite(raw);
  const next = Promise.withResolvers<ReturnType<typeof busyMainWrite>>();
  // Like a journal whose second transaction starts from the first one's `complete`.
  first.transaction.addEventListener("complete", () => {
    next.resolve(busyMainWrite(raw));
  });
  const fake = extendable();
  scopes.open(fake.event, "push").close();
  const ending = fake.end();
  await sleep(100);
  first.release();
  const second = await next.promise;
  await sleep(100);
  expect(census?.open(DB_NAME)).toBe(1);
  expect(fake.ended).toBe(false);
  second.release();
  await ending;
  expect(census?.open(DB_NAME)).toBe(0);
});
