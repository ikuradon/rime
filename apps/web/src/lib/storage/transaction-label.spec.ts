// t480: the operation name `db.ts` passes through `runTransaction` reaches the census, and changes nothing else.
import { afterEach, expect, test } from "vite-plus/test";
import { diagnosticFields } from "./diagnostic-fields.ts";
import { write } from "./db.ts";
import { DB_NAME, STORES, describePending, transactionCensus } from "./index.ts";
import { freshFactory, holdReadwrites, rawDb, tab } from "./test-support.ts";
import { runTransaction } from "./transaction.ts";

afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("rime.transaction-census"));
});

function installed<T>(census: T | undefined): T {
  if (census === undefined) throw new Error("no census");
  return census;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("a held write is listed with the operation name db.ts gave it; one nobody named is unlabelled", async () => {
  const db = tab(freshFactory());
  const raw = await rawDb(db);
  const stall = holdReadwrites(DB_NAME);
  const census = transactionCensus();
  try {
    void write(db, "approval", undefined, () => {});
    void write(db, "approval-with-revocation-check", undefined, () => {});
    await sleep(40);
    // Started without a name, after the named ones: the label does not leak into it.
    raw.transaction(STORES.meta, "readwrite");
    const { transactions } = installed(census).pending(DB_NAME, 5);
    expect(transactions.map(({ label, mode, stores }) => ({ label, mode, stores }))).toEqual([
      { label: "approval", mode: "readwrite", stores: ["approval_mailbox"] },
      {
        label: "approval-with-revocation-check",
        mode: "readwrite",
        stores: ["meta", "device_accounts", "device_keys", "approval_mailbox", "permission_log"],
      },
      { label: undefined, mode: "readwrite", stores: ["meta"] },
    ]);
    const text = String(describePending(census, DB_NAME));
    expect(text).toMatch(
      /^approval:rw:approval_mailbox:\d+,approval-with-revocation-check:rw:meta\+device_accounts\+device_keys\+approval_mailbox\+permission_log:\d+,-:rw:meta:\d+$/u,
    );
    expect(diagnosticFields({ txs: text })).toEqual({ txs: text });
  } finally {
    stall.restore();
  }
});

interface Outcome {
  result: string;
  /** What `db.transaction` was called with. */
  calls: unknown[][];
}

/** Runs one `runTransaction` and records its result or error and how the database was asked for the transaction. */
async function observed(
  label: string | undefined,
  run: (db: Parameters<typeof runTransaction>[0], label: string | undefined) => Promise<unknown>,
): Promise<Outcome> {
  const db = tab(freshFactory());
  await rawDb(db);
  const calls: unknown[][] = [];
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = IDBDatabase.prototype.transaction;
  Object.defineProperty(IDBDatabase.prototype, "transaction", {
    configurable: true,
    writable: true,
    value(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
      calls.push(args);
      return original.apply(this, args);
    },
  });
  try {
    const result = await run(db, label).then(
      (value) => `ok ${JSON.stringify(value)}`,
      (error: unknown) => `${error instanceof Error ? error.name : "?"}: ${String(error)}`,
    );
    return { result, calls };
  } finally {
    Object.defineProperty(IDBDatabase.prototype, "transaction", {
      configurable: true,
      writable: true,
      value: original,
    });
  }
}

const scopes = {
  commits: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      [STORES.meta],
      "readwrite",
      "initial",
      (tx, done) => {
        tx.objectStore(STORES.meta)
          .put(1, "k")
          .addEventListener("success", () => {
            done("written");
          });
      },
      undefined,
      label,
    ),
  reads: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      [STORES.meta, STORES.ops],
      "readonly",
      0,
      (tx, done) => {
        const request = tx.objectStore(STORES.meta).count();
        request.addEventListener("success", () => {
          done(request.result);
        });
      },
      undefined,
      label,
    ),
  fails: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      [STORES.meta],
      "readwrite",
      0,
      (tx, _done, fail) => {
        tx.objectStore(STORES.meta).put(1, "k");
        fail(new RangeError("the body gave up"));
      },
      undefined,
      label,
    ),
  throws: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      [STORES.meta],
      "readwrite",
      0,
      () => {
        throw new TypeError("the body threw");
      },
      undefined,
      label,
    ),
  aborts: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      [STORES.meta],
      "readwrite",
      0,
      (tx) => {
        tx.objectStore(STORES.meta).put(1, "k");
      },
      AbortSignal.abort(new DOMException("asked to stop", "AbortError")),
      label,
    ),
  unknownStore: (db: Parameters<typeof runTransaction>[0], label: string | undefined) =>
    runTransaction(
      db,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a scope the database does not have
      ["nope" as typeof STORES.meta],
      "readwrite",
      0,
      () => {},
      undefined,
      label,
    ),
};

for (const [name, run] of Object.entries(scopes))
  test(`a transaction that ${name} settles the same way with and without a label`, async () => {
    // The census is installed, as in the SW: the label is read there, and only there.
    transactionCensus();
    const unnamed = await observed(undefined, run);
    const named = await observed("approval", run);
    expect(named.result).toBe(unnamed.result);
    expect(named.calls).toEqual(unnamed.calls);
    // Each branch really ran (so the comparison is not of two empty outcomes).
    expect(named.result).not.toBe("");
  });

test("without a census the label is dropped and the call is the same", async () => {
  const unnamed = await observed(undefined, scopes.commits);
  const named = await observed("approval", scopes.commits);
  expect(named).toEqual(unnamed);
  expect(named.result).toBe('ok "written"');
});
