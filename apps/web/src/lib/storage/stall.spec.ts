// oxlint-disable eslint/max-lines-per-function, eslint/max-lines -- each case sets up a stalled database and its observers
/* oxlint-disable import/max-dependencies -- the wrapper, the mailbox and the Writer over one stall */
// B1 (t420 section 5 items 3 and 5): a transaction whose engine never fires complete/error/abort. A call wrapped
// in `settleOnStall` settles on its timeout with `StorageStalledError`. `runTransaction` and every Writer-owned write
// settle on the transaction's own events, or when their signal could still stop the transaction (t544).
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
import { displayHash } from "../sync/shared-wire.ts";
import { write } from "./db.ts";
import { STORES } from "./schema.ts";
import { SharedMailbox } from "./shared-mailbox.ts";
import {
  settleOnStall,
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

function isProduct(file: string): boolean {
  return !file.endsWith(".spec.ts") && file !== "lib/storage/stall.ts";
}

/** Product files (under src/) that call the wrapper, besides its own module. */
function wrapperUsers(): string[] {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  return globSync("**/*.{ts,svelte}", { cwd: root })
    .filter((file) => isProduct(file))
    .filter((file) => readFileSync(`${root}${file}`, "utf8").includes("settleOnStall("))
    .toSorted();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function putMeta(db: Connection | Writer, signal?: AbortSignal): Promise<string> {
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
    "approval",
    true,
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

test("a wrapped call rejects with StorageStalledError on its timeout; the transaction is still asked to abort", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  const started = performance.now();
  const error: unknown = await settleOnStall(
    "mailbox-submit",
    (signal) => putMeta(db, signal),
    undefined,
    100,
  ).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(StorageStalledError);
  expect(error).toMatchObject({ op: "mailbox-submit", mode: "readwrite" });
  expect(performance.now() - started).toBeLessThan(1000);
  expect(stall.aborts).toBe(1);
});

test("an aborted owner settles a wrapped call at once with its own reason", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  const owner = new AbortController();
  const call = settleOnStall("mailbox-read", (signal) => putMeta(db, signal), owner.signal, 60_000);
  // Abort once the transaction exists.
  await expect.poll(() => stall?.stalled).toBe(1);
  owner.abort(new DOMException("left", "AbortError"));
  await expect(call).rejects.toMatchObject({ name: "AbortError" });
  expect(stall.aborts).toBe(1);
});

test("a wrapped call that answers in time settles with its own value or error", async () => {
  const db = tab(freshFactory());
  await expect(settleOnStall("mailbox-submit", (signal) => putMeta(db, signal))).resolves.toBe(
    "written",
  );
  await expect(
    settleOnStall("mailbox-read", () => Promise.reject(new TypeError("bad row"))),
  ).rejects.toThrow("bad row");
});

test("without the wrapper a stopped write settles too, but never while its outcome is unknown", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  await expect(within(putMeta(db, AbortSignal.timeout(100)), 500)).rejects.toMatchObject({
    name: "TimeoutError",
  });
  expect(stall).toMatchObject({ stalled: 1, aborts: 1 });
  stall.restore();
  stall = stallTransactions("committing");
  const call = putMeta(db, AbortSignal.timeout(100));
  call.catch(() => {});
  expect(await within(call, 500)).toBe(PENDING);
  expect(stall.aborts).toBe(1);
});

/** A step starts beside the others on `db`, and gives up once `stalled` of them have waited in all. */
async function giveUpBeside(db: Connection, stalled: number, last = (): void => {}) {
  const control = new AbortController();
  const beside = putMeta(db, control.signal);
  beside.catch(() => {});
  await expect.poll(() => stall?.stalled).toBe(stalled);
  last();
  control.abort(new Error("gave up"));
  await expect(beside).rejects.toThrow("gave up");
}

test("a write without a signal outlasts any number of steps beside it that give up", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("never");
  const patient = putMeta(db);
  patient.catch(() => {});
  // More of them than the tries of one step: each takes the connection away from the write.
  // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other: both wait on the same connection
  for (let round = 1; round < 10; round += 1) await giveUpBeside(db, 2 * round);
  await giveUpBeside(db, 20, () => stall?.restore());
  await expect(patient).resolves.toBe("written");
});

test("a Writer-owned write whose outcome is unknown stays open, and the next one waits for it", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const writer = writerOn(db);
  const own = (signal?: AbortSignal) =>
    write(
      writer,
      "operation",
      undefined,
      (tx) => {
        tx.objectStore(STORES.ops).put({}, "b1-op");
      },
      signal,
    );
  stall = stallTransactions("never");
  await expect(own(AbortSignal.timeout(50))).rejects.toMatchObject({ name: "TimeoutError" });
  stall.restore();
  stall = stallTransactions("committing");
  const owned = own(AbortSignal.timeout(100));
  owned.catch(() => {});
  await expect(
    settleOnStall("mailbox-submit", (signal) => putMeta(db, signal), undefined, 100),
  ).rejects.toBeInstanceOf(StorageStalledError);
  expect(await within(owned, 400)).toBe(PENDING);
  const { stalled } = stall;
  own().catch(() => {});
  await sleep(50);
  expect(stall.stalled).toBe(stalled);
});

test("only the page's interactive call sites use the wrapper, never a Writer-owned path", () => {
  expect(wrapperUsers()).toEqual([
    "lib/storage/diagnostics.ts",
    // The page's decision guard probe (t443): a tiny diagnostics write, no Writer.
    "lib/storage/main-db-probe.ts",
    "lib/ui/components/SharedConfirmation.svelte",
    "lib/ui/shared-choice.ts",
    "lib/ui/shared-navigation.ts",
  ]);
  // The transaction layer and every Writer path stay as they were.
  const root = fileURLToPath(new URL("../../", import.meta.url));
  for (const file of [
    "transaction.ts",
    "db.ts",
    "ownership.ts",
    "writer-source.ts",
    "job-writer.ts",
  ])
    expect(readFileSync(`${root}lib/storage/${file}`, "utf8")).not.toMatch(
      /settleOnStall|stall\.ts/u,
    );
});

test("a late commit after the timeout lands, and the call stays rejected (unknown outcome)", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  stall = stallTransactions("late");
  const running: Promise<string>[] = [];
  const call = settleOnStall(
    "mailbox-submit",
    (signal) => {
      const work = putMeta(db, signal);
      running.push(work);
      return work;
    },
    undefined,
    100,
  );
  await expect(call).rejects.toBeInstanceOf(StorageStalledError);
  // The engine committed what the caller gave up on.
  await expect.poll(() => rawGet(db, STORES.meta, "b1-probe")).toBe("value");
  stall.release();
  await expect(defined(running[0])).resolves.toBe("written");
  await expect(call).rejects.toBeInstanceOf(StorageStalledError);
});

test("the mailbox submit and list settle when every transaction stalls", async () => {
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
  // Every transaction stalls, so the first one (the current-device read) already hangs.
  stall = stallTransactions("never", () => true);
  await expect(
    settleOnStall(
      "mailbox-submit",
      (signal) => mailbox.submit(form, { action: "deny" }, Date.now(), signal),
      undefined,
      100,
    ),
  ).rejects.toBeInstanceOf(StorageStalledError);
  await expect(
    settleOnStall(
      "mailbox-list",
      (signal) => mailbox.list(account, device, signal),
      undefined,
      100,
    ),
  ).rejects.toBeInstanceOf(StorageStalledError);
});

test("the journal also receives a wrapped call that its timeout ended at once, but not one its owner left", async () => {
  const db = tab(freshFactory());
  await rawDb(db);
  const journal: [string, StallRecord][] = [];
  watchStalls({
    unsettled: (record) => {
      journal.push(["unsettled", record]);
    },
    settled: (record) => {
      journal.push(["settled", record]);
    },
  });
  stall = stallTransactions("never");
  const owner = new AbortController();
  const left = settleOnStall("mailbox-list", (signal) => putMeta(db, signal), owner.signal);
  await expect.poll(() => stall?.stalled).toBe(1);
  owner.abort(new DOMException("left", "AbortError"));
  await expect(left).rejects.toMatchObject({ name: "AbortError" });
  const call = settleOnStall("mailbox-read", (signal) => putMeta(db, signal), undefined, 100);
  await expect(call).rejects.toBeInstanceOf(StorageStalledError);
  await expect.poll(() => journal.length).toBe(2);
  const { id } = defined(journal[0])[1];
  expect(journal).toEqual([
    ["unsettled", expect.objectContaining({ id, op: "mailbox-read" })],
    ["settled", expect.objectContaining({ id, op: "mailbox-read", result: "failed" })],
  ]);
});

test(
  "the journal receives a wrapped call unsettled after 3 s, and its late settling",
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
    const call = settleOnStall("mailbox-submit", (signal) => putMeta(db, signal), undefined, 100);
    await expect(call).rejects.toBeInstanceOf(StorageStalledError);
    expect(unsettled).toEqual([]);
    await sleep(STALL_JOURNAL_MS + 300);
    expect(unsettled).toEqual([
      expect.objectContaining({
        op: "mailbox-submit",
        mode: "readwrite",
        stores: ["meta", "device_accounts", "device_keys", "approval_mailbox", "permission_log"],
      }),
    ]);
    const record = defined(unsettled[0]);
    expect(record.abortAt).toBeGreaterThanOrEqual(record.startedAt);
    expect(settled).toEqual([]);
    stall.release();
    await expect.poll(() => settled.length).toBe(1);
    expect(settled).toEqual([expect.objectContaining({ id: record.id, result: "ok" })]);
    expect(settled[0]?.settledAt).toBeGreaterThanOrEqual(record.startedAt);
  },
);
