import { expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "./test-support.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";

test("confirmation diagnostics retain only allowlisted values and typed fields", async () => {
  const db = tab(freshFactory());
  try {
    const logger = new WorkerDiagnostics(db);
    const attempt = crypto.randomUUID();
    const job = "c".repeat(64);
    const url = "https://private.example/connect?token=hidden#approve&secret";
    const local = logger.local.bind(logger);
    logger.local("confirmation-outcome", { attempt, job, result: "completed", http: "2xx" });
    Reflect.apply(local, logger, [
      "approval-anchor-rejected",
      {
        attempt,
        job: { toString: () => job, url },
        route: url,
        source: url,
        result: url,
        http: url,
        notice: url,
        lastAt: url,
        instance: url,
        message: url,
        durationMs: -1,
        controlled: "3",
        uncontrolled: Infinity,
      },
    ]);
    await logger.flush();
    const rows = await logger.read();
    expect(rows.map(({ at, lastAt, ...row }) => ({ ...row, current: lastAt === at }))).toEqual([
      {
        event: "confirmation-outcome",
        attempt,
        job,
        result: "completed",
        http: "2xx",
        count: 1,
        current: true,
      },
      { event: "approval-anchor-rejected", attempt, current: false },
    ]);
    expect(JSON.stringify(rows)).not.toContain(url);
  } finally {
    db.close();
  }
});

test("failed ring transactions are counted across diagnostic connections", async () => {
  const factory = freshFactory();
  const db = tab(factory);
  const other = tab(factory);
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
  try {
    const logger = new WorkerDiagnostics(db);
    const viewer = new WorkerDiagnostics(other);
    logger.local("confirmation-stage", { result: "submitted" });
    logger.local("confirmation-stage", { result: "accepted" });
    await logger.flush();
    expect(await viewer.readFailures()).toBe(2);
    expect(await viewer.read()).toEqual([]);
    fail.mockRestore();
    logger.local("confirmation-stage", { result: "completed" });
    await logger.flush();
    expect(await viewer.readFailures()).toBe(2);
    expect(await viewer.read()).toMatchObject([
      { event: "confirmation-stage", result: "completed" },
    ]);
  } finally {
    fail.mockRestore();
    db.close();
    other.close();
  }
});

function abortRingWrite(tx: IDBTransaction, key?: IDBValidKey): void {
  if (key === "events") tx.abort();
}

test("outcome summaries retain each failure and start a new row when the state changes", async () => {
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db);
  const job = "c".repeat(64);
  const samples = [
    { at: 1, result: "open" },
    { at: 2, result: "open" },
    { at: 3, result: "failed" },
    { at: 4, result: "failed" },
    { at: 5, result: "open" },
    { at: 6, result: "awaiting_approval" },
    { at: 7, result: "awaiting_approval" },
  ] as const;
  try {
    for (const sample of samples) {
      const attempt = crypto.randomUUID();
      diagnostics.local("confirmation-outcome-started", { job, attempt, at: sample.at });
      diagnostics.local("confirmation-outcome", { ...sample, job, attempt, http: "2xx" });
    }
    await diagnostics.flush();
    const rows = await diagnostics.read();
    expect(rows.filter(({ result }) => result !== undefined)).toMatchObject([
      { at: 1, lastAt: 2, count: 2, result: "open" },
      { at: 3, result: "failed" },
      { at: 4, result: "failed" },
      { at: 5, lastAt: 5, count: 1, result: "open" },
      { at: 6, lastAt: 7, count: 2, result: "awaiting_approval" },
    ]);
    expect(
      rows.filter(({ event }) => event === "confirmation-outcome-started").map(({ at }) => at),
    ).toEqual([3, 4]);
  } finally {
    db.close();
  }
});
