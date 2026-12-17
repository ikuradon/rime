// t480: `sw-event-held` and `sw-event-end` name the main-database transactions that are still open.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { write } from "../storage/db.ts";
import { DB_NAME, STORES, transactionCensus } from "../storage/index.ts";
import { freshFactory, rawDb, stallTransactions, tab } from "../storage/test-support.ts";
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
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
  vi.unstubAllGlobals();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extendable() {
  const waits: Promise<unknown>[] = [];
  return {
    event: {
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise);
      },
    },
    async end(): Promise<void> {
      for (let seen = -1; seen !== waits.length;) {
        seen = waits.length;
        // oxlint-disable-next-line eslint/no-await-in-loop -- wait for what the settled work registered
        await Promise.allSettled(waits);
      }
    },
  };
}

/** A main-database readwrite whose commit the "late" stall holds until `release()`. */
function queue(raw: IDBDatabase, stores: string[]): void {
  const transaction = raw.transaction(stores, "readwrite");
  transaction.objectStore(STORES.workerDiagnostics).put(1, `k${stores.length}`);
}

async function opened() {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const stall = stallTransactions("late", (mode, name) => mode === "readwrite" && name === DB_NAME);
  const diagnostics = new WorkerDiagnostics(db, "worker");
  const scopes = new EventScopes({
    run,
    diagnostics,
    census: transactionCensus(),
    database: DB_NAME,
    holdMs: 100,
    persistMs: 100,
  });
  return { db, raw, stall, diagnostics, scopes };
}

/** The age in ms the one entry of a `txs` value reports. */
const ageOf = (txs: string | undefined): number => Number(String(txs).split(":").at(-1));
const HELD = /^-:rw:meta\+worker_diagnostics:\d+$/u;

test("the held row and the end row name the open transaction by mode, stores and age", async () => {
  const { raw, stall, diagnostics, scopes } = await opened();
  try {
    queue(raw, [STORES.meta, STORES.workerDiagnostics]);
    const fake = extendable();
    const push = scopes.open(fake.event, "push");
    push.close();
    const ending = fake.end();
    await sleep(400);
    const rows = await diagnostics.read();
    const held = rows.find(({ event }) => event === "sw-event-held");
    expect(held?.pending).toBe(1);
    expect(held?.txs).toMatch(HELD);
    const end = rows.find(({ event }) => event === "sw-event-end");
    expect(end?.pending).toBe(1);
    expect(end?.txs).toMatch(HELD);
    // The age is how long it has been open.
    expect(ageOf(held?.txs)).toBeGreaterThanOrEqual(100);
    stall.release();
    await ending;
    // Once it has ended there is nothing to name.
    const later = (await diagnostics.read()).filter(({ event }) => event === "sw-event-held");
    expect(later).toEqual([expect.objectContaining({ pending: 0 })]);
    expect(later[0]).not.toHaveProperty("txs");
  } finally {
    stall.restore();
  }
}, 10_000);

test("the rows list at most five transactions, oldest first, and count the rest", async () => {
  const { raw, stall, diagnostics, scopes } = await opened();
  try {
    queue(raw, [STORES.meta, STORES.workerDiagnostics]);
    await sleep(20);
    for (let index = 0; index < 6; index += 1) queue(raw, [STORES.workerDiagnostics]);
    const fake = extendable();
    scopes.open(fake.event, "push").close();
    const ending = fake.end();
    await sleep(400);
    const rows = await diagnostics.read();
    for (const event of ["sw-event-held", "sw-event-end"] as const) {
      const row = rows.find((candidate) => candidate.event === event);
      expect(row?.pending).toBe(7);
      const entries = String(row?.txs).split(",");
      expect(entries).toHaveLength(6);
      expect(entries[0]).toMatch(/^-:rw:meta\+worker_diagnostics:\d+$/u);
      expect(
        entries.slice(1, 5).every((entry) => /^-:rw:worker_diagnostics:\d+$/u.test(entry)),
      ).toBe(true);
      expect(entries[5]).toBe("rest=2");
      expect(row?.txs?.length).toBeLessThan(1024);
    }
    stall.release();
    await ending;
  } finally {
    stall.restore();
  }
}, 10_000);

test("an event that leaves nothing open writes no txs", async () => {
  const { stall, diagnostics, scopes } = await opened();
  try {
    const fake = extendable();
    // A push always writes an end row.
    scopes.open(fake.event, "push").close();
    await fake.end();
    const rows = await diagnostics.read();
    expect(rows.find(({ event }) => event === "sw-event-end")).toMatchObject({ pending: 0 });
    expect(rows.every((row) => !("txs" in row))).toBe(true);
  } finally {
    stall.restore();
  }
});

test("the rows carry the operation name of a held write first, and `-` for one nobody named", async () => {
  const { db, raw, stall, diagnostics, scopes } = await opened();
  try {
    void write(db, "job-fence", undefined, () => {});
    await sleep(20);
    queue(raw, [STORES.workerDiagnostics]);
    const fake = extendable();
    scopes.open(fake.event, "push").close();
    const ending = fake.end();
    await sleep(400);
    const rows = await diagnostics.read();
    for (const event of ["sw-event-held", "sw-event-end"] as const) {
      const row = rows.find((candidate) => candidate.event === event);
      expect(row?.pending).toBe(2);
      expect(row?.txs).toMatch(
        /^job-fence:rw:meta\+device_accounts\+device_keys\+permission_log:\d+,-:rw:worker_diagnostics:\d+$/u,
      );
    }
    stall.release();
    await ending;
  } finally {
    stall.restore();
  }
}, 10_000);
