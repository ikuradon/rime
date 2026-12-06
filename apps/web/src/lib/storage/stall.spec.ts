// oxlint-disable eslint/max-lines-per-function -- each case sets up a stalled database and its observers
/* oxlint-disable import/max-dependencies -- the transaction layer, the mailbox and the Writer over one stall */
// B1 (t420 section 5 items 3 and 5): a transaction whose engine never fires complete/error/abort. A call marked
// by `interactiveSignal` settles on its timeout with `StorageStalledError`; every other call, and every Writer
// call whatever its signal, keeps settling only on the transaction's own events.
import { afterEach, expect, test } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
import { displayHash } from "../sync/shared-wire.ts";
import { write } from "./db.ts";
import { STORES } from "./schema.ts";
import { SharedMailbox } from "./shared-mailbox.ts";
import {
  interactiveSignal,
  openTransactions,
  STALL_JOURNAL_MS,
  StorageStalledError,
  watchStalls,
  type StallRecord,
} from "./stall.ts";
import { approvalFixture, seedCurrentAccount } from "./test-job-support.ts";
import {
  freshFactory,
  hex,
  rawDb,
  rawGet,
  stallTransactions,
  tab,
  type TransactionStall,
} from "./test-support.ts";
import { runTransaction } from "./transaction.ts";
import type { Connection } from "./connection.ts";
import { issueWriter, type Writer } from "./writer-source.ts";

let stall: TransactionStall | undefined;
afterEach(() => {
  stall?.restore();
  stall = undefined;
  watchStalls();
});

const PENDING = Symbol("pending");
function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  return Promise.race([
    promise,
    new Promise<typeof PENDING>((resolve) => {
      setTimeout(() => {
        resolve(PENDING);
      }, ms);
    }),
  ]);
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing value");
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function putMeta(db: Connection | Writer, signal: AbortSignal): Promise<string> {
  return runTransaction(
    db,
    [STORES.meta],
    "readwrite",
    "none",
    (tx, done) => {
      tx.objectStore(STORES.meta).put("value", "b1-probe");
      done("written");
    },
    signal,
  );
}

function writerOn(connection: Connection): Writer {
  const expire = new AbortController();
  return issueWriter({
    connection,
    owner: crypto.randomUUID(),
    generation: 1,
    kind: "account",
    origin: "https://rime.example",
    signal: expire.signal,
    expire,
    current: { key: null, revision: 0 },
    wallDeadline: Date.now() + 60_000,
    monotonicDeadline: performance.now() + 60_000,
    pending: new Set(),
  });
}

test("a marked call rejects with StorageStalledError on its timeout and drops the cached connection", async () => {
  const db = tab(freshFactory());
  const before = await rawDb(db);
  stall = stallTransactions("never");
  const started = performance.now();
  const error: unknown = await putMeta(
    db,
    interactiveSignal("mailbox-submit", undefined, 100),
  ).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(StorageStalledError);
  expect(error).toMatchObject({ op: "mailbox-submit", mode: "readwrite" });
  expect(performance.now() - started).toBeLessThan(1000);
  // The transaction was still asked to abort.
  expect(stall.aborts).toBe(1);
  // The next call opens a new native connection.
  expect(await rawDb(db)).not.toBe(before);
});

test("an aborted owner settles a marked call at once with its own reason", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  const owner = new AbortController();
  const call = putMeta(db, interactiveSignal("mailbox-read", owner.signal, 60_000));
  // Abort once the transaction exists (before, the open itself would reject).
  await expect.poll(() => stall?.stalled).toBe(1);
  owner.abort(new DOMException("left", "AbortError"));
  await expect(call).rejects.toMatchObject({ name: "AbortError" });
  expect(stall.aborts).toBe(1);
});

test("without the mark the same stall still never settles (the default is unchanged)", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  const call = putMeta(db, AbortSignal.timeout(100));
  call.catch(() => {});
  expect(await within(call, 500)).toBe(PENDING);
  expect(stall.aborts).toBe(1);
});

test("a Writer-owned write never settles early, even with a marked signal", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const writer = writerOn(db);
  stall = stallTransactions("never");
  const direct = putMeta(writer, interactiveSignal("mailbox-submit", undefined, 100));
  const owned = write(
    writer,
    "operation",
    undefined,
    (tx) => {
      tx.objectStore(STORES.ops).put({}, "b1-op");
    },
    interactiveSignal("mailbox-submit", undefined, 100),
  );
  direct.catch(() => {});
  owned.catch(() => {});
  expect(await within(direct, 500)).toBe(PENDING);
  expect(await within(owned, 100)).toBe(PENDING);
  expect(stall.aborts).toBeGreaterThanOrEqual(2);
});

test("a late commit after the timeout lands, and the call stays rejected (unknown outcome)", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const open = openTransactions();
  stall = stallTransactions("late");
  const call = putMeta(db, interactiveSignal("mailbox-submit", undefined, 100));
  await expect(call).rejects.toBeInstanceOf(StorageStalledError);
  // The engine committed what the caller gave up on.
  await expect.poll(() => rawGet(db, STORES.meta, "b1-probe")).toBe("value");
  expect(openTransactions()).toBe(open + 1);
  stall.release();
  expect(openTransactions()).toBe(open);
  await expect(call).rejects.toBeInstanceOf(StorageStalledError);
});

test("a marked current-device read keeps settling inside the mailbox submit", async () => {
  const db = tab(freshFactory());
  const account = hex(1);
  const device = hex(2);
  const job = hex(3);
  const display = { appName: "app", method: "connect" };
  const outcome: JobOutcome = {
    job_id: job,
    state: "awaiting_approval",
    approval: { fence: 1, deadline: Date.now() + 60_000 },
    session_applied: false,
  };
  await seedCurrentAccount(db, device, account);
  await approvalFixture(db).project(
    account,
    device,
    outcome,
    {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 1,
      display,
      displayHash: displayHash(display),
      client: hex(4),
      requestId: "request",
      requestHash: hex(5),
      expiryResponseEventId: hex(6),
      validUntilMax: Date.now() + 120_000,
    },
    undefined,
    new AbortController().signal,
  );
  const mailbox = new SharedMailbox(db);
  const form = defined(await mailbox.read({ account, device, job }));
  // Every transaction stalls, so the first one (the current-device read) is the one that must settle.
  stall = stallTransactions("never", () => true);
  await expect(
    mailbox.submit(
      form,
      { action: "deny" },
      Date.now(),
      interactiveSignal("mailbox-submit", undefined, 100),
    ),
  ).rejects.toBeInstanceOf(StorageStalledError);
  await expect(
    mailbox.list(account, device, interactiveSignal("mailbox-list", undefined, 100)),
  ).rejects.toBeInstanceOf(StorageStalledError);
});

test(
  "the journal receives a transaction unsettled after 3 s, and its late settling",
  { timeout: 15_000 },
  async () => {
    const db = tab(freshFactory());
    await rawDb(db);
    const unsettled: StallRecord[] = [];
    const settled: StallRecord[] = [];
    watchStalls({
      unsettled: (record) => {
        unsettled.push(record);
      },
      settled: (record) => {
        settled.push(record);
      },
    });
    stall = stallTransactions("late");
    const call = putMeta(db, interactiveSignal("mailbox-submit", undefined, 100));
    await expect(call).rejects.toBeInstanceOf(StorageStalledError);
    expect(unsettled).toEqual([]);
    await sleep(STALL_JOURNAL_MS + 300);
    expect(unsettled).toEqual([
      expect.objectContaining({ op: "mailbox-submit", mode: "readwrite", stores: ["meta"] }),
    ]);
    const record = defined(unsettled[0]);
    expect(record.abortAt).toBeGreaterThanOrEqual(record.startedAt);
    expect(settled).toEqual([]);
    stall.release();
    expect(settled).toEqual([expect.objectContaining({ id: record.id, result: "complete" })]);
    expect(settled[0]?.settledAt).toBeGreaterThanOrEqual(record.startedAt);
  },
);
