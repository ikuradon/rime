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
        instance: url,
        message: url,
        durationMs: -1,
        controlled: "3",
        uncontrolled: Infinity,
      },
    ]);
    await logger.flush();
    const rows = await logger.read();
    expect(rows.map(({ at: _at, ...row }) => row)).toEqual([
      {
        event: "confirmation-outcome",
        attempt,
        job,
        result: "completed",
        http: "2xx",
      },
      { event: "approval-anchor-rejected", attempt },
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
