// oxlint-disable eslint/max-lines-per-function, eslint/max-lines -- each case follows one diagnostic from the write to the panel
// B1 diagnostics (t420 section 6): failed ring writes keep their first and last time, event and error; the page's
// journal of unsettled transactions lives in localStorage and is copied into the ring once on the next start.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { onSuccess, write } from "./db.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { diagnosticsDatabase } from "./diagnostic-ring.ts";
import { settleOnStall, STALL_JOURNAL_MS, StorageStalledError } from "./stall.ts";
import { readStallJournal, STALL_JOURNAL_KEY, startStallJournal } from "./stall-journal.ts";
import { STORES } from "./schema.ts";
import { runTransaction } from "./transaction.ts";
import {
  freshFactory,
  rawDb,
  rawGet,
  stallTransactions,
  tab,
  type TransactionStall,
} from "./test-support.ts";

let stall: TransactionStall | undefined;
const stops: (() => void)[] = [];
beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  });
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a failed ring write keeps its first and last time, the event and the error name", async () => {
  const db = tab(freshFactory());
  // oxlint-disable-next-line typescript/unbound-method -- Rebound to the intercepted object store.
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    const result = put.call(this, value, key);
    abortRingWrite(this.transaction, key);
    return result;
  });
  const before = Date.now();
  const logger = new WorkerDiagnostics(db);
  logger.local("confirmation-stage", { result: "submitted" });
  await logger.flush();
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  const { persisted } = await logger.readFailureDetails();
  expect(persisted).toMatchObject({ count: 2, event: "approval-found", error: "AbortError" });
  const { firstAt = -1, lastAt = -1 } = defined(persisted);
  expect(firstAt).toBeGreaterThanOrEqual(before);
  expect(lastAt).toBeGreaterThanOrEqual(firstAt);
  expect(await logger.readFailures()).toBe(2);
});

test("a ring write that was stopped for sure is one failure", async () => {
  const db = tab(freshFactory());
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  await rawDb(db);
  stall = stallTransactions("never");
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  // The write of the count is stopped after its own 2 s: it is not stored either, and nothing is left open.
  await expect
    .poll(async () => (await logger.readFailureDetails()).unpersisted.count, { timeout: 5000 })
    .toBe(start.unpersisted.count + 1);
  expect((await logger.readFailureDetails()).unconfirmed.count).toBe(start.unconfirmed.count);
}, 10_000);

test("a ring write that never settles is held as unconfirmed, not as a failure", async () => {
  const db = tab(freshFactory());
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  await rawDb(db);
  stall = stallTransactions("committing");
  logger.local("approval-found", { fence: 1 });
  // The ring write settles on its 2 s timeout; nothing is counted as failed.
  await logger.flush();
  stall.restore();
  stall = undefined;
  const { persisted, unpersisted, unconfirmed } = await logger.readFailureDetails();
  expect(unconfirmed).toMatchObject({
    count: start.unconfirmed.count + 1,
    event: "approval-found",
    error: "StorageStalledError",
  });
  expect(unpersisted.count).toBe(start.unpersisted.count);
  expect(persisted?.count).toBe(0);
}, 10_000);

// Rework 1 (t430 P2-2): the reviewer's probe. One event, a held completion: both writes may still commit.
test("a timed-out ring write that commits later is counted nowhere, and once only", async () => {
  const db = tab(freshFactory());
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  await rawDb(db);
  stall = stallTransactions("late");
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  // Past the timeout of the ring write and of any failure write it might have started.
  await new Promise((resolve) => {
    setTimeout(resolve, 4500);
  });
  expect((await logger.readFailureDetails()).unconfirmed.count).toBe(start.unconfirmed.count + 1);
  stall.release();
  stall.restore();
  stall = undefined;
  await expect
    .poll(async () => (await logger.readFailureDetails()).unconfirmed.count)
    .toBe(start.unconfirmed.count);
  const details = await logger.readFailureDetails();
  expect(details.persisted?.count).toBe(0);
  expect(details.unpersisted.count).toBe(start.unpersisted.count);
  expect((await logger.read()).filter((row) => row.event === "approval-found")).toHaveLength(1);
}, 15_000);

test("a timed-out ring write that fails later is counted once as a failure", async () => {
  const db = tab(freshFactory());
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  await rawDb(db);
  // oxlint-disable-next-line typescript/unbound-method -- Rebound to the intercepted object store.
  const put = IDBObjectStore.prototype.put;
  const fail = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    const result = put.call(this, value, key);
    abortRingWrite(this.transaction, key);
    return result;
  });
  stall = stallTransactions("late");
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  expect((await logger.readFailureDetails()).unconfirmed.count).toBe(start.unconfirmed.count + 1);
  fail.mockRestore();
  stall.release();
  stall.restore();
  stall = undefined;
  await expect.poll(async () => (await logger.readFailureDetails()).persisted?.count).toBe(1);
  const details = await logger.readFailureDetails();
  expect(details.unconfirmed.count).toBe(start.unconfirmed.count);
  expect(details.unpersisted.count).toBe(start.unpersisted.count);
  expect(details.persisted).toMatchObject({ count: 1, event: "approval-found" });
}, 10_000);

// Rework 3 (t432 P2): one aborted ring write; the failure count's own write then commits with its completion held.
/** Abort the ring row write; from then on, hold the completion of every readwrite (`late`) or also fail the count. */
function failRingThenHold(failCount: boolean): () => TransactionStall | undefined {
  // Kept in `stall`, so `afterEach` restores it even when a case fails before its own cleanup.
  // oxlint-disable-next-line typescript/unbound-method -- Rebound to the intercepted object store.
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    const result = put.call(this, value, key);
    abortHeldWrite(this.transaction, key, failCount, () => {
      stall ??= stallTransactions("late");
    });
    return result;
  });
  return () => stall;
}

test("a failure whose count write commits with a held completion is counted once (delayed ack)", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  const held = failRingThenHold(false);
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  vi.restoreAllMocks();
  const during = await logger.readFailureDetails();
  // The count is stored; the in-memory side holds it only as unconfirmed, never as unpersisted.
  expect(during.persisted?.count).toBe(1);
  expect(during.unpersisted.count).toBe(start.unpersisted.count);
  expect(during.unconfirmed.count).toBe(start.unconfirmed.count + 1);
  defined(held()).release();
  defined(held()).restore();
  await expect
    .poll(async () => (await logger.readFailureDetails()).unconfirmed.count)
    .toBe(start.unconfirmed.count);
  const after = await logger.readFailureDetails();
  expect(after.persisted?.count).toBe(1);
  expect(after.unpersisted.count).toBe(start.unpersisted.count);
}, 10_000);

test("a failure whose count write commits but never acknowledges stays counted once (lost ack)", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  const held = failRingThenHold(false);
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  vi.restoreAllMocks();
  try {
    const { persisted, unpersisted } = await logger.readFailureDetails();
    // The panel's sum (persisted + unpersisted) is one failure.
    expect(defined(persisted).count + unpersisted.count - start.unpersisted.count).toBe(1);
  } finally {
    defined(held()).restore();
  }
}, 10_000);

test("a failure whose timed-out count write fails later becomes unpersisted once", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const logger = new WorkerDiagnostics(db);
  const start = await logger.readFailureDetails();
  const held = failRingThenHold(true);
  logger.local("approval-found", { fence: 1 });
  await logger.flush();
  vi.restoreAllMocks();
  expect((await logger.readFailureDetails()).unconfirmed.count).toBe(start.unconfirmed.count + 1);
  defined(held()).release();
  defined(held()).restore();
  await expect
    .poll(async () => (await logger.readFailureDetails()).unpersisted.count)
    .toBe(start.unpersisted.count + 1);
  const after = await logger.readFailureDetails();
  expect(after.persisted?.count).toBe(0);
  expect(after.unconfirmed.count).toBe(start.unconfirmed.count);
}, 10_000);

// Rework 1 (t430 P3-1): an older writer of the bare count keeps adding to it (B1: in the diagnostics database, the
// count keeps the format every version reads).
test("the pre-fix failure writer adds to the count and keeps the details", async () => {
  const db = tab(freshFactory());
  // oxlint-disable-next-line typescript/unbound-method -- Rebound to the intercepted object store.
  const put = IDBObjectStore.prototype.put;
  const fail = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key,
  ) {
    const result = put.call(this, value, key);
    abortRingWrite(this.transaction, key);
    return result;
  });
  const logger = new WorkerDiagnostics(db);
  for (const fence of [1, 2, 3]) logger.local("approval-found", { fence });
  await logger.flush();
  fail.mockRestore();
  expect((await logger.readFailureDetails()).persisted?.count).toBe(3);
  await preFixRecordFailure(diagnosticsDatabase(db));
  const { persisted } = await logger.readFailureDetails();
  expect(persisted).toMatchObject({ count: 4, event: "approval-found", error: "AbortError" });
  expect(await rawGet(diagnosticsDatabase(db), STORES.workerDiagnostics, "write-failures")).toBe(4);
});

test("an existing bare count reads as a count without times", async () => {
  const db = tab(freshFactory());
  const { rawPut } = await import("./test-support.ts");
  await rawPut(diagnosticsDatabase(db), STORES.workerDiagnostics, "write-failures", 3);
  expect((await new WorkerDiagnostics(db).readFailureDetails()).persisted).toEqual({ count: 3 });
});

test(
  "the page journal keeps an unsettled transaction in localStorage and its late settling",
  { timeout: 15_000 },
  async () => {
    const db = tab(freshFactory());
    await rawDb(db);
    const doc = crypto.randomUUID();
    stops.push(startStallJournal(doc, new WorkerDiagnostics(db)));
    stall = stallTransactions("late");
    const save = () =>
      settleOnStall(
        "diagnostics-write",
        (signal) =>
          runTransaction(
            db,
            [STORES.workerDiagnostics],
            "readwrite",
            undefined,
            (tx) => {
              tx.objectStore(STORES.workerDiagnostics).put("value", "b1-probe");
            },
            signal,
          ),
        undefined,
        100,
      );
    // Two of the same kind: the journal keeps the first and counts the second.
    await expect(save()).rejects.toBeInstanceOf(StorageStalledError);
    await expect(save()).rejects.toBeInstanceOf(StorageStalledError);
    await new Promise((resolve) => {
      setTimeout(resolve, STALL_JOURNAL_MS + 300);
    });
    const journal = readStallJournal();
    expect(journal).toMatchObject([
      {
        doc,
        op: "diagnostics-write",
        mode: "readwrite",
        stores: ["worker_diagnostics"],
        count: 2,
      },
    ]);
    const entry = defined(journal[0]);
    expect(entry.lastStartedAt).toBeGreaterThanOrEqual(entry.startedAt);
    expect(entry.abortAt).toBeGreaterThanOrEqual(entry.startedAt);
    expect(entry.settledAt).toBeUndefined();
    stall.release();
    await expect.poll(() => readStallJournal()[0]?.result).toBe("ok");
    const settled = defined(readStallJournal()[0]);
    expect(settled).toMatchObject({ ...entry, result: "ok" });
    expect(settled.settledAt).toBeGreaterThanOrEqual(entry.startedAt);
  },
);

test("the next start copies earlier documents' entries into the ring once", async () => {
  const db = tab(freshFactory());
  const earlier = crypto.randomUUID();
  const startedAt = Date.UTC(2026, 11, 6, 1, 21, 30);
  localStorage.setItem(
    STALL_JOURNAL_KEY,
    JSON.stringify([
      {
        id: crypto.randomUUID(),
        doc: earlier,
        op: "mailbox-submit",
        stores: ["meta", "approval_mailbox"],
        mode: "readwrite",
        startedAt,
        abortAt: startedAt + 2000,
      },
      // Not stored by this build: dropped.
      { id: "x", doc: earlier, op: "mailbox-submit", stores: ["secret"], mode: "readwrite" },
    ]),
  );
  const diagnostics = new WorkerDiagnostics(db);
  const doc = crypto.randomUUID();
  stops.push(startStallJournal(doc, diagnostics));
  await diagnostics.flush();
  expect(await diagnostics.read()).toMatchObject([
    {
      event: "storage-stalled",
      at: startedAt,
      doc: earlier,
      op: "mailbox-submit",
      mode: "readwrite",
      stores: "meta+approval_mailbox",
      abortMs: 2000,
      result: "timeout",
    },
  ]);
  await expect.poll(() => readStallJournal()[0]?.copied).toBe(true);
  // A second start (another document) copies nothing again.
  stops.push(startStallJournal(crypto.randomUUID(), diagnostics));
  await diagnostics.flush();
  expect(await diagnostics.read()).toHaveLength(1);
});

// Rework 1 (t430 P3-2): the import is marked only after the ring acknowledged it, and a retry does not duplicate.
test(
  "an import whose ring write is not acknowledged stays uncopied and a later start replaces its row",
  { timeout: 15_000 },
  async () => {
    const db = tab(freshFactory());
    await rawDb(db);
    const id = crypto.randomUUID();
    localStorage.setItem(
      STALL_JOURNAL_KEY,
      JSON.stringify([
        {
          id,
          doc: crypto.randomUUID(),
          op: "mailbox-list",
          stores: ["approval_mailbox"],
          mode: "readonly",
          startedAt: Date.UTC(2026, 11, 6, 1, 21, 30),
        },
      ]),
    );
    const diagnostics = new WorkerDiagnostics(db);
    // The import's ring write times out but commits later (held completion).
    stall = stallTransactions("late");
    stops.push(startStallJournal(crypto.randomUUID(), diagnostics));
    await diagnostics.flush();
    expect(readStallJournal()[0]?.copied).toBeUndefined();
    stall.release();
    stall.restore();
    stall = undefined;
    await expect
      .poll(async () => (await diagnostics.read()).filter((row) => row.attempt === id).length)
      .toBe(1);
    // Still not marked: the write was never acknowledged. The next start imports again, replacing the row.
    expect(readStallJournal()[0]?.copied).toBeUndefined();
    stops.push(startStallJournal(crypto.randomUUID(), diagnostics));
    await diagnostics.flush();
    await expect.poll(() => readStallJournal()[0]?.copied).toBe(true);
    expect((await diagnostics.read()).filter((row) => row.event === "storage-stalled")).toEqual([
      expect.objectContaining({ attempt: id, op: "mailbox-list" }),
    ]);
  },
);

/** `failureCount` of the pre-fix build (b8109e02), unchanged. */
function failureCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** The failure writer of the pre-fix build (b8109e02, `recordDiagnosticFailure`), unchanged. */
async function preFixRecordFailure(db: Parameters<typeof write>[0]): Promise<void> {
  await write(
    db,
    "diagnostics",
    undefined,
    (tx) => {
      const store = tx.objectStore(STORES.workerDiagnostics);
      onSuccess<unknown>(store.get("write-failures"), (value) => {
        store.put(failureCount(value) + 1, "write-failures");
      });
    },
    AbortSignal.timeout(2000),
  );
}

/** The ring row write aborts and starts the hold; with `failCount`, the held count write aborts too. */
function abortHeldWrite(
  tx: IDBTransaction,
  key: IDBValidKey | undefined,
  failCount: boolean,
  hold: () => void,
): void {
  if (key === "events") {
    hold();
    tx.abort();
  } else if (failCount && key === "write-failures") tx.abort();
}

function abortRingWrite(tx: IDBTransaction, key?: IDBValidKey): void {
  if (key === "events") tx.abort();
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing value");
  return value;
}
