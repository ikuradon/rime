// oxlint-disable eslint/max-lines-per-function -- each case follows one diagnostic from the write to the panel
// B1 diagnostics (t420 section 6): failed ring writes keep their first and last time, event and error; the page's
// journal of unsettled transactions lives in localStorage and is copied into the ring once on the next start.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { settleOnStall, STALL_JOURNAL_MS, StorageStalledError } from "./stall.ts";
import { readStallJournal, STALL_JOURNAL_KEY, startStallJournal } from "./stall-journal.ts";
import { STORES } from "./schema.ts";
import { runTransaction } from "./transaction.ts";
import {
  freshFactory,
  rawDb,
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

test("a write failure that cannot be stored either is kept in memory with its details", async () => {
  const db = tab(freshFactory());
  const logger = new WorkerDiagnostics(db);
  const { unpersisted: start } = await logger.readFailureDetails();
  await rawDb(db);
  stall = stallTransactions("never");
  logger.local("approval-found", { fence: 1 });
  // The ring write and the failure write each settle on their 2 s timeout.
  await logger.flush();
  stall.restore();
  stall = undefined;
  const { unpersisted } = await logger.readFailureDetails();
  expect(unpersisted).toMatchObject({
    count: start.count + 1,
    event: "approval-found",
    error: "StorageStalledError",
  });
}, 10_000);

test("an existing bare count reads as a count without times", async () => {
  const db = tab(freshFactory());
  const { rawPut } = await import("./test-support.ts");
  await rawPut(db, STORES.workerDiagnostics, "write-failures", 3);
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
  expect(readStallJournal()).toMatchObject([{ doc: earlier, copied: true }]);
  // A second start (another document) copies nothing again.
  stops.push(startStallJournal(crypto.randomUUID(), diagnostics));
  await diagnostics.flush();
  expect(await diagnostics.read()).toHaveLength(1);
});

function abortRingWrite(tx: IDBTransaction, key?: IDBValidKey): void {
  if (key === "events") tx.abort();
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing value");
  return value;
}
