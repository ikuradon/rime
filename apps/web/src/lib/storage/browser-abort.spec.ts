// oxlint-disable vitest/no-conditional-in-test, eslint/max-lines-per-function, eslint/max-lines -- the stub decides how each write ends
// oxlint-disable import/max-dependencies -- compare the real storage entry points in one fixture
// t544: WebKit ends a write by itself (two storage servers wrote at once). That connection then serves nothing any
// more, and neither does any other connection to the database until it is closed. The stub below does the same.
import { IDBDatabase as FakeDatabase } from "fake-indexeddb";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { startAbortRows } from "./abort-rows.ts";
import type { Connection } from "./connection.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { reserveLocalSignature } from "./auto-sign.ts";
import { observeCurrentDevice } from "./current-device.ts";
import { write } from "./db.ts";
import { fenceJob, withJobWriter } from "./job-writer.ts";
import { LogStore, type LocalLog } from "./permission-store.ts";
import { acquireRegistration, recordNewSasStart, saveDeviceKey } from "./index.ts";
import { STORES } from "./schema.ts";
import { SharedMailbox, type SharedApprovalRow } from "./shared-mailbox.ts";
import { seedCurrentAccount } from "./test-job-support.ts";
import { bytes, freshFactory, hex, rawDb, rawGet, rawPut, tab } from "./test-support.ts";
import { watchBrowserAborts } from "./transaction.ts";

const origin = "https://rime.example";
const [account, device, job, client] = [hex(1), hex(2), hex(3), hex(4)];
const signal = () => new AbortController().signal;
const held = new Set<string>();
/** Web Locks as the browser keeps them: held until the callback has settled. */
const locks = {
  async request<T>(name: string, _options: unknown, use: (lock: object | null) => Promise<T>) {
    if (held.has(name)) return use(null);
    held.add(name);
    try {
      return await use({});
    } finally {
      held.delete(name);
    }
  },
};

type Ending = "commit" | "not stored" | "stored";
// oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
const { transaction: start, close } = FakeDatabase.prototype;
let restore = (): void => {};
afterEach(() => {
  restore();
  held.clear();
  watchBrowserAborts();
  vi.restoreAllMocks();
});

function define(name: "transaction" | "close", value: unknown): void {
  Object.defineProperty(FakeDatabase.prototype, name, {
    configurable: true,
    writable: true,
    value,
  });
}

interface Stub {
  /** Runs in the abort event, once before and once after the storage layer's own listener. */
  turn?: () => void;
  /** Runs once the browser has ended the write, before its abort event. */
  ended?: () => void;
  /** Whether a transaction that was open beside the ended one still gets an event when it is aborted. */
  answers?: boolean;
}

/** `ending` says how each new write ends. */
function webkit(
  ending: (stores: string[]) => Ending,
  { turn = () => {}, ended = () => {}, answers = true }: Stub = {},
) {
  /** Connections with a write that the browser ended. They count until they are closed and nothing is open on them. */
  const broken = new Set<IDBDatabase>();
  const closed = new Set<IDBDatabase>();
  const running = new Map<IDBTransaction, IDBDatabase>();
  const seen = { writes: 0, startedOnBroken: 0, stuck: 0 };
  const never = { error: null, addEventListener() {}, abort() {}, objectStore: () => silent };
  const silent: object = new Proxy({}, { get: () => () => silent });
  const settle = (db: IDBDatabase): void => {
    if (closed.has(db) && ![...running.values()].includes(db)) broken.delete(db);
  };
  /** What else is open on the connection goes no further, until it is aborted. */
  const stick = (tx: IDBTransaction, db: IDBDatabase): void => {
    seen.stuck += 1;
    const abort = tx.abort.bind(tx);
    Object.defineProperty(tx, "_start", { value: () => {} });
    if (!answers) Object.defineProperty(tx, "dispatchEvent", { value: () => true });
    Object.defineProperty(tx, "abort", {
      value: () => {
        abort();
        running.delete(tx);
        settle(db);
      },
    });
  };
  const fall = (db: IDBDatabase, own: IDBTransaction): void => {
    broken.add(db);
    running.delete(own);
    for (const [tx, on] of running) if (on === db) stick(tx, db);
  };
  define("close", function patched(this: IDBDatabase) {
    closed.add(this);
    settle(this);
    close.call(this);
  });
  define(
    "transaction",
    function patched(this: IDBDatabase, stores: string[], mode?: IDBTransactionMode) {
      const tx: IDBTransaction = start.call(this, stores, mode);
      if (broken.size > 0) {
        seen.startedOnBroken += 1;
        tx.abort();
        return never;
      }
      running.set(tx, this);
      for (const type of ["complete", "abort"])
        tx.addEventListener(type, () => {
          running.delete(tx);
        });
      if (mode !== "readwrite") return tx;
      seen.writes += 1;
      const end = ending(stores);
      if (end === "commit") return tx;
      if (end === "not stored") {
        tx.addEventListener("abort", () => {
          turn();
        });
        queueMicrotask(() => {
          fall(this, tx);
          tx.addEventListener("abort", () => {
            turn();
          });
          tx.abort();
          ended();
        });
        return tx;
      }
      // The commit reached the file, but the browser reports an abort.
      const listen = tx.addEventListener.bind(tx);
      listen("complete", () => {
        fall(this, tx);
      });
      Object.defineProperty(tx, "addEventListener", {
        value: (type: string, listener: (event: Event) => void, options?: boolean) => {
          if (type === "abort") listen("complete", listener);
          else if (type !== "complete") listen(type, listener, options);
        },
      });
      return tx;
    },
  );
  restore = () => {
    define("transaction", start);
    define("close", close);
    restore = () => {};
  };
  return seen;
}

/** The first write on exactly these conditions ends as `end`, every other one commits. */
function first(end: Ending, matches: (stores: string[]) => boolean = () => true) {
  let done = false;
  return (stores: string[]): Ending => {
    if (done || !matches(stores)) return "commit";
    done = true;
    return end;
  };
}

async function signedIn() {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  return db;
}

test.each([
  ["answered", true],
  ["never answered", false],
])(
  "an automatic signature goes on after its fence write was aborted, and its lock is free (what was stopped with it is %s)",
  async (_name, answers) => {
    const db = await signedIn();
    const rows = vi.fn<(event: string, details?: object) => void>();
    startAbortRows({ local: rows }, { holder: "sw" });
    const later: Promise<unknown>[] = [];
    const read = () => observeCurrentDevice(db, origin, { account }, signal());
    // The next caller asks in the very turn of the abort, as on the phone.
    const seen = webkit(first("not stored"), {
      answers,
      turn: () => {
        later.push(read());
      },
    });
    const reserved = await withJobWriter(locks, account, job, async (writer) => {
      const ref = await read();
      if (writer === null || ref === undefined) throw new Error("no job");
      // Another caller is already waiting on the same connection.
      const waiting = fenceJob(db, writer, ref, signal());
      later.push(read());
      expect(await waiting).toBe(true);
      return reserveLocalSignature(
        db,
        [origin, account, device],
        { client, eventKind: 1, job },
        1000,
        writer,
      );
    });
    expect(reserved).toBe(true);
    expect(held.size).toBe(0);
    const ready = { key: device };
    await expect(Promise.all(later)).resolves.toMatchObject([ready, ready, ready]);
    expect(seen).toMatchObject({ startedOnBroken: 0, stuck: 1 });
    // The browser ended one transaction, and two steps had to go on: the fence and the read stopped with it.
    const fence = { holder: "sw", label: "job-fence", mode: "readwrite" };
    const of = (name: string) => rows.mock.calls.filter(([event]) => event === name);
    expect(of("storage-aborted")).toEqual([
      ["storage-aborted", expect.objectContaining({ ...fence, count: 1 })],
    ]);
    expect(of("storage-resumed")).toHaveLength(2);
    expect(of("storage-resumed")).toContainEqual([
      "storage-resumed",
      expect.objectContaining({ ...fence, count: 2, result: "ok" }),
    ]);
  },
);

const form: SharedApprovalRow = {
  account,
  device,
  job,
  client,
  origin,
  fence: 1,
  revision: 0,
  digest: hex(5),
  deadline: 4_000_000_000,
  display: { appName: "x", method: "get_public_key" },
  phase: "ready",
  expiresAt: 4_000_000_000_000,
};

test.each(["not stored", "stored"] as const)(
  "a press whose write was aborted (%s) is saved once and is a success",
  async (end) => {
    const db = await signedIn();
    const mailbox = new SharedMailbox(db);
    await rawPut(db, STORES.approvalMailbox, ["shared", account, device, job], form);
    webkit(first(end));
    expect(await mailbox.submit(form, { action: "once" }, 1, signal())).toBe(true);
    expect(await mailbox.read(form)).toMatchObject({
      phase: "submitted",
      selection: { action: "once" },
    });
    // The user presses again: our own choice is there. Another choice is refused.
    expect(await mailbox.submit(form, { action: "once" }, 1, signal())).toBe(true);
    expect(await mailbox.submit(form, { action: "deny" }, 1, signal())).toBe(false);
    expect(await mailbox.read(form)).toMatchObject({ selection: { action: "once" } });
  },
);

const log = (seq: number): LocalLog => ({
  head: { seq, hash: hex(seq) },
  epoch: 1,
  anchor: bytes(1),
  members: undefined,
  wrap: undefined,
  state: undefined,
  entries: new Map(),
});

test("the log's own new head is recognised after an aborted write, and another head is not", async () => {
  const db = await signedIn();
  const store = new LogStore({ db, origin, accountId: account, deviceKey: device });
  expect(await store.save(undefined, log(1))).toBe(true);
  webkit(first("stored"));
  expect(await store.save(log(1).head, log(2))).toBe(true);
  expect((await store.read())?.head.seq).toBe(2);
  expect(await store.save(log(1).head, log(3))).toBe(false);
});

test("Rime's own refusal and a full disk end the write as before: once, on the same connection", async () => {
  const db = await signedIn();
  const before = await rawDb(db);
  const seen = webkit(() => "commit");
  const refused = new Error("refused");
  await expect(
    write(db, "approval", undefined, (_tx, _done, fail) => {
      fail(refused);
    }),
  ).rejects.toBe(refused);
  await expect(
    write(db, "approval", undefined, (tx) => {
      tx.addEventListener("error", (event) => {
        event.stopPropagation();
      });
      vi.spyOn(tx, "error", "get").mockReturnValue(new DOMException("full", "QuotaExceededError"));
      tx.abort();
    }),
  ).rejects.toMatchObject({ name: "QuotaExceededError" });
  expect(seen.writes).toBe(2);
  expect(await rawDb(db)).toBe(before);
});

test("the repeats end, and a SAS start is never written twice", async () => {
  const db = await signedIn();
  const seen = webkit(() => "not stored");
  await expect(
    write(db, "approval", undefined, (tx) => {
      tx.objectStore(STORES.approvalMailbox).delete(job);
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(seen.writes).toBe(7);
  restore();

  const fresh = tab(freshFactory());
  const reserving = await acquireRegistration(fresh, { kind: "join", origin });
  await saveDeviceKey(reserving.writer, device, bytes(1));
  await reserving.end();
  const sas = await acquireRegistration(fresh, { kind: "join", origin, mode: "sas" });
  webkit(first("stored"));
  const spend = recordNewSasStart(sas.writer, () => ({ sid: "1".repeat(32) }));
  await expect(spend).rejects.toMatchObject({ name: "AbortError" });
  expect(await rawGet(fresh, STORES.meta, `sas:${origin}:starts`)).toHaveLength(1);
  await sas.end();
});

const remove = (db: Connection, stop?: AbortSignal) =>
  write(
    db,
    "approval",
    undefined,
    (tx) => {
      tx.objectStore(STORES.approvalMailbox).delete("x");
    },
    stop,
  );

test("a signal ends a write for good: before it starts nothing is written, and later it is not repeated", async () => {
  const db = await signedIn();
  await rawPut(db, STORES.approvalMailbox, "x", "kept");
  const before = await rawDb(db);
  const rows = vi.fn<(event: string) => void>();
  startAbortRows({ local: rows }, { holder: "sw" });
  const seen = webkit(() => "commit");
  // Wherever the signal falls between the call and the start of the transaction, or right after it.
  for (let ticks = 0; ticks < 12; ticks += 1) {
    const control = new AbortController();
    const writing = remove(db, control.signal);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one microtask at a time
    for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
    control.abort(new Error("stop"));
    // oxlint-disable-next-line eslint/no-await-in-loop -- one write at a time
    await expect(writing).rejects.toThrow("stop");
  }
  expect(seen.writes).toBeGreaterThan(0);
  expect(seen.writes).toBeLessThan(12);
  expect(await rawGet(db, STORES.approvalMailbox, "x")).toBe("kept");
  expect(await rawDb(db)).toBe(before);
  expect(rows).not.toHaveBeenCalled();
});

test("a signal between the browser's abort and its event does not hide it: the connection is replaced", async () => {
  const db = await signedIn();
  const control = new AbortController();
  const rows = vi.fn<(event: string) => void>();
  startAbortRows({ local: rows }, { holder: "sw" });
  const seen = webkit(first("not stored"), {
    ended: () => {
      control.abort(new Error("stop"));
    },
  });
  await expect(remove(db, control.signal)).rejects.toThrow("stop");
  expect(seen.writes).toBe(1);
  expect(rows.mock.calls.map(([event]) => event)).toEqual(["storage-aborted"]);
  await remove(db);
  expect(seen).toMatchObject({ writes: 2, startedOnBroken: 0 });
});

test("a connection closed by its owner is not opened again by a write that was to be repeated", async () => {
  const factory = freshFactory();
  const db = tab(factory);
  await seedCurrentAccount(db, device, account);
  const opens = vi.spyOn(factory, "open");
  webkit(first("not stored"), {
    turn: () => {
      db.close();
    },
  });
  await expect(remove(db)).rejects.toMatchObject({ name: "AbortError" });
  expect(opens).not.toHaveBeenCalled();
});

test("a diagnostics database that cannot be opened makes no rows about itself", async () => {
  const factory = freshFactory();
  const diagnostics = new WorkerDiagnostics(tab(factory));
  const opens = vi.spyOn(factory, "open").mockImplementation(() => {
    const request = Object.assign(new EventTarget(), {
      error: new DOMException("lost", "UnknownError"),
    });
    queueMicrotask(() => {
      request.dispatchEvent(new Event("error"));
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the failure of the request is used
    return request as unknown as IDBOpenDBRequest;
  });
  const rows = vi.spyOn(diagnostics, "local");
  startAbortRows(diagnostics, { holder: "page" });
  diagnostics.local("approval-landed");
  await diagnostics.persist();
  expect(opens).toHaveBeenCalled();
  expect(rows).toHaveBeenCalledTimes(1);
});
