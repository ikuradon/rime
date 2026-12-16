// oxlint-disable eslint/max-lines-per-function, eslint/max-lines -- each case follows one hold from its start to its rows
// B1 (t450): the rows the device check reads are on disk while an event is still held, and only a real hold folds rows.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { DB_NAME, STORES, transactionCensus } from "../storage/index.ts";
import { freshFactory, rawDb, stallTransactions, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { EventScopes } from "./event-scope.ts";

const run = crypto.randomUUID();
const job = "cd".repeat(32);
const mainReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name === DB_NAME;
const mainReadonly = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readonly" && name === DB_NAME;
const otherReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name !== DB_NAME;

beforeEach(() => {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
  vi.unstubAllGlobals();
});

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

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve) => {
    transaction.addEventListener("complete", () => {
      resolve();
    });
  });
}

/** A main-database readwrite and a promise of its commit (held by a "late" stall until `release()`). */
function queueMainWrite(raw: IDBDatabase, key: string): Promise<void> {
  const queued = raw.transaction(STORES.workerDiagnostics, "readwrite");
  queued.objectStore(STORES.workerDiagnostics).put(1, key);
  return committed(queued);
}

/** A transaction that stays busy (one request after another) until `release()`. */
function busy(transaction: IDBTransaction): { done: Promise<void>; release: () => void } {
  let held = true;
  const next = (): void => {
    if (held)
      transaction.objectStore(STORES.workerDiagnostics).get("x").addEventListener("success", next);
  };
  next();
  return {
    done: committed(transaction),
    release: () => {
      held = false;
    },
  };
}

function define(value: IDBDatabase["transaction"]): void {
  Object.defineProperty(IDBDatabase.prototype, "transaction", {
    configurable: true,
    writable: true,
    value,
  });
}

/** The databases of the transactions started from now on, until `restore`. */
function recordTransactions() {
  const started: string[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = IDBDatabase.prototype.transaction;
  define(function (this: IDBDatabase, ...args) {
    started.push(this.name);
    return original.apply(this, args);
  });
  return {
    started,
    restore: () => {
      define(original);
    },
  };
}

async function store() {
  const db = tab(freshFactory());
  return { db, raw: await rawDb(db) };
}

/** After any stall is installed: the census wraps it, so it sees what the caller sees. */
function watch(
  { db, raw }: Awaited<ReturnType<typeof store>>,
  options: { holdMs?: number; persistMs?: number } = {},
) {
  // Taken before the census wraps it: a transaction started with it is another client's (not counted).
  // oxlint-disable-next-line typescript/unbound-method -- called with the database below
  const uncounted = IDBDatabase.prototype.transaction;
  const census = transactionCensus();
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({ run, diagnostics, census, database: DB_NAME, ...options });
  const otherClient = () => busy(uncounted.call(raw, STORES.workerDiagnostics, "readwrite"));
  const events = async () =>
    (await diagnostics.read()).map(({ event, swEvent }) => [event, swEvent]);
  return { diagnostics, scopes, otherClient, events };
}

// Item 1 (t448 P3-2): the SW may be ended by iOS while it is still held; what it has seen is on disk by then.
test("while own work waits on a stuck main database, the start row and push-received are on disk, and later rows follow", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadwrite);
  const { diagnostics, scopes } = watch(opened);
  try {
    const fake = extendable();
    const push = scopes.open(fake.event, "push");
    diagnostics.local("push-received", { job });
    push.waitUntil(queueMainWrite(raw, "own"));
    push.close();
    const ending = fake.end();
    // Restored before the stall, which restores what was there before both.
    const names = recordTransactions();
    try {
      await sleep(3_600);
      expect(fake.ended).toBe(false);
      expect(await diagnostics.read()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: "sw-event-start", swEvent: "push" }),
          expect.objectContaining({ event: "push-received" }),
        ]),
      );
      // Later rows are written too, without waiting for the event to end.
      diagnostics.local("job-release-pending", { job });
      await sleep(3_100);
      expect((await diagnostics.read()).map(({ event }) => event)).toContain("job-release-pending");
      // Writing the rows starts no work in the main database.
      expect(new Set(names.started)).toEqual(new Set(["rime-diagnostics"]));
      stall.release();
      await ending;
    } finally {
      names.restore();
    }
  } finally {
    stall.restore();
  }
}, 15_000);

test("a message event that waits on a stuck main database has its start row on disk while it is held", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadwrite);
  const { scopes, events } = watch(opened);
  try {
    const fake = extendable();
    const tick = scopes.open(fake.event, "message");
    tick.waitUntil(queueMainWrite(raw, "own"));
    tick.close();
    const ending = fake.end();
    await sleep(3_600);
    expect(await events()).toContainEqual(["sw-event-start", "message"]);
    stall.release();
    await ending;
  } finally {
    stall.restore();
  }
}, 10_000);

// Item 1: the device check reads "held, then released" or "held until the SW ended" from one row.
test("the held row is on disk while the hold lasts, and shows its release", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadwrite);
  const { diagnostics, scopes } = watch(opened, { holdMs: 100, persistMs: 100 });
  try {
    const fake = extendable();
    const push = scopes.open(fake.event, "push");
    void queueMainWrite(raw, "held");
    push.close();
    const ending = fake.end();
    await sleep(350);
    const during = (await diagnostics.read()).filter(({ event }) => event === "sw-event-held");
    expect(during).toEqual([expect.objectContaining({ swEvent: "push", pending: 1 })]);
    await sleep(300);
    const later = (await diagnostics.read()).find(({ event }) => event === "sw-event-held");
    expect(later?.durationMs).toBeGreaterThan(Number(during[0]?.durationMs));
    stall.release();
    await ending;
    const rows = await diagnostics.read();
    expect(rows.filter(({ event }) => event === "sw-event-held")).toEqual([
      expect.objectContaining({ attempt: later?.attempt, pending: 0 }),
    ]);
    expect(rows.at(-1)).toMatchObject({ event: "sw-event-released", swEvent: "push" });
  } finally {
    stall.restore();
  }
});

// Item 2 (t448 P3-1, X1): a momentary wait is not a hold.
test("a push that opens while another event waits a moment for an ordinary write keeps its own rows", async () => {
  const opened = await store();
  const { raw } = opened;
  const { scopes, otherClient, events } = watch(opened);
  const other = otherClient();
  const b = extendable();
  const write = scopes.open(b.event, "message");
  write.waitUntil(queueMainWrite(raw, "ordinary"));
  const a = extendable();
  scopes.open(a.event, "message").close();
  const endingA = a.end();
  await sleep(100);
  const p = extendable();
  const push = scopes.open(p.event, "push");
  other.release();
  write.close();
  await Promise.all([endingA, b.end()]);
  push.close();
  await p.end();
  expect(await events()).toEqual(
    expect.arrayContaining([
      ["sw-event-start", "push"],
      ["sw-event-end", "push"],
    ]),
  );
  expect((await events()).map(([event]) => event)).not.toContain("sw-event-held");
});

test("a long read-only transaction that progresses is not a hold", async () => {
  const opened = await store();
  const { raw } = opened;
  const { scopes, events } = watch(opened, { holdMs: 200 });
  const reading = busy(raw.transaction(STORES.workerDiagnostics, "readonly"));
  const a = extendable();
  scopes.open(a.event, "message").close();
  const endingA = a.end();
  await sleep(500);
  const p = extendable();
  scopes.open(p.event, "push").close();
  reading.release();
  await Promise.all([endingA, p.end()]);
  expect(await events()).toContainEqual(["sw-event-start", "push"]);
  expect((await events()).map(([event]) => event)).not.toContain("sw-event-held");
});

test("a read-only transaction that stays open without progress is a hold", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadonly);
  const { scopes, events } = watch(opened, { holdMs: 200 });
  try {
    const transaction = raw.transaction(STORES.workerDiagnostics, "readonly");
    transaction.objectStore(STORES.workerDiagnostics).get("x");
    const a = extendable();
    scopes.open(a.event, "message").close();
    const endingA = a.end();
    await sleep(400);
    const p = extendable();
    scopes.open(p.event, "push").close();
    const endingP = p.end();
    await sleep(100);
    expect((await events()).map(([event]) => event)).toContain("sw-event-held");
    stall.release();
    await Promise.all([endingA, endingP]);
  } finally {
    stall.restore();
  }
});

// Item 2 (t449 P3-1): a held SW keeps getting a tick every 5 s; 30 minutes of them must not push the rows of the
// push that started the hold out of the 128-row ring.
test("30 minutes of ticks during a hold leave the rows of the push that started it in the ring", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadwrite);
  const { diagnostics, scopes } = watch(opened, { holdMs: 50 });
  try {
    const first = extendable();
    const push = scopes.open(first.event, "push");
    diagnostics.local("push-received", { job });
    void queueMainWrite(raw, "held");
    push.close();
    const endings = [first.end()];
    await sleep(150);
    for (let tick = 0; tick < 360; tick += 1) {
      const next = extendable();
      const scope = scopes.open(next.event, "message");
      scope.waitUntil(
        (async () => {
          await Promise.resolve();
          diagnostics.local("job-lock-busy", { job, run });
          diagnostics.local("approval-broadcast-ok", { job });
        })(),
      );
      scope.close();
      endings.push(next.end());
    }
    await sleep(200);
    const rows = await diagnostics.read();
    expect(rows.map(({ event }) => event)).toEqual(
      expect.arrayContaining(["sw-event-start", "push-received", "sw-event-end"]),
    );
    expect(rows.filter(({ event }) => event === "job-lock-busy")).toHaveLength(1);
    expect(rows.length).toBeLessThan(10);
    stall.release();
    await Promise.all(endings);
    const released = await diagnostics.read();
    // 359 repeats of each of the two rows.
    expect(released.find(({ event }) => event === "sw-event-held")?.count).toBe(718);
    expect(released.find(({ event }) => event === "sw-event-released")?.count).toBe(360);
  } finally {
    stall.restore();
  }
}, 30_000);

// Item 2 (t449 W7a): a push that arrives during a hold and ends after it has its own start and end rows.
test("a push folded into a hold writes its own start and end rows once it ends", async () => {
  const opened = await store();
  const { raw } = opened;
  const stall = stallTransactions("late", mainReadwrite);
  const { diagnostics, scopes } = watch(opened, { holdMs: 100 });
  try {
    const first = extendable();
    const a = scopes.open(first.event, "push");
    void queueMainWrite(raw, "held");
    a.close();
    const endingA = first.end();
    await sleep(200);
    const second = extendable();
    const b = scopes.open(second.event, "push");
    diagnostics.local("push-received", { job });
    b.waitUntil(sleep(500));
    b.close();
    const endingB = second.end();
    await sleep(100);
    stall.release();
    await Promise.all([endingA, endingB]);
    const rows = (await diagnostics.read()).filter(({ swEvent }) => swEvent === "push");
    const starts = rows.filter(({ event }) => event === "sw-event-start");
    const ends = rows.filter(({ event }) => event === "sw-event-end");
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    const folded = ends.find(({ attempt }) => attempt === starts[1]?.attempt);
    expect(folded).toMatchObject({ pending: 0, result: "ok" });
    expect(folded?.durationMs).toBeGreaterThanOrEqual(500);
  } finally {
    stall.restore();
  }
});

// The device check reads "end row with pending > 0 and no released row" as "the SW stopped while holding".
test("a transaction that settles while the end row is being written still gets its released row", async () => {
  const opened = await store();
  const { raw } = opened;
  const ring = stallTransactions("late", otherReadwrite);
  const main = stallTransactions("late", mainReadwrite);
  const { scopes, events } = watch(opened);
  try {
    const fake = extendable();
    const push = scopes.open(fake.event, "push");
    void queueMainWrite(raw, "brief");
    push.close();
    const ending = fake.end();
    await sleep(100);
    main.release();
    await sleep(50);
    ring.release();
    await ending;
    expect((await events()).map(([event]) => event)).toContain("sw-event-released");
  } finally {
    main.restore();
    ring.restore();
  }
});
