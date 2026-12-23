// oxlint-disable vitest/no-conditional-in-test, eslint/max-lines-per-function, eslint/max-lines -- the stub decides how each write ends
// oxlint-disable import/max-dependencies -- compare the real storage entry points in one fixture
// t544: WebKit ends a write by itself (two storage servers wrote at once). That connection then serves nothing any
// more, and neither does any other connection to the database until it is closed. The stub below does the same.
import { IDBDatabase as FakeDatabase } from "fake-indexeddb";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { checkOwnRevocation } from "../account/revocation.ts";
import type { ApiClient } from "../api/index.ts";
import { PushHandler, type WorkerDeps } from "../worker/handler.ts";
import { startAbortRows } from "./abort-rows.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";
import { connectionState } from "./connection-state.ts";
import type { Connection } from "./connection.ts";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { reserveLocalSignature } from "./auto-sign.ts";
import { observeCurrentDevice, revokedKey, revokedPairKey } from "./current-device.ts";
import { checkRegistration, onSuccess, transact, write } from "./db.ts";
import { fenceJob, withJobWriter } from "./job-writer.ts";
import { LogStore, type LocalLog } from "./permission-store.ts";
import { acquireRegistration, recordNewSasStart, saveDeviceKey } from "./index.ts";
import { CURRENT_REVISION, OWNER } from "./ownership-rows.ts";
import { META_KEYS, STORES } from "./schema.ts";
import { SharedMailbox, type SharedApprovalRow } from "./shared-mailbox.ts";
import { legacyApprovalFixture, seedCurrentAccount } from "./test-job-support.ts";
import {
  bytes,
  freshFactory,
  hex,
  rawDb,
  rawGet,
  rawPut,
  rawCommit,
  seedShare,
  tab,
} from "./test-support.ts";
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

/** `silent`: the browser ended the write, but this realm does not know it yet (or never hears of it). */
type Ending = "commit" | "not stored" | "stored" | "silent";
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
  /** Connections with a write that the browser ended. They count until they are closed with nothing open on them. */
  const broken = new Set<IDBDatabase>();
  const running = new Map<IDBTransaction, IDBDatabase>();
  const seen = { writes: 0, startedOnBroken: 0, stuck: 0 };
  const never = { error: null, addEventListener() {}, abort() {}, objectStore: () => silent };
  const silent: object = new Proxy({}, { get: () => () => silent });
  /** What else is open on the connection goes no further, until it is aborted. */
  const stick = (tx: IDBTransaction): void => {
    seen.stuck += 1;
    const abort = tx.abort.bind(tx);
    Object.defineProperty(tx, "_start", { value: () => {} });
    if (!answers) Object.defineProperty(tx, "dispatchEvent", { value: () => true });
    Object.defineProperty(tx, "abort", {
      value: () => {
        abort();
        running.delete(tx);
      },
    });
  };
  const fall = (db: IDBDatabase, own?: IDBTransaction): void => {
    broken.add(db);
    if (own !== undefined) running.delete(own);
    for (const [tx, on] of running) if (on === db) stick(tx);
  };
  define("close", function patched(this: IDBDatabase) {
    if (![...running.values()].includes(this)) broken.delete(this);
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
      if (end === "silent") {
        fall(this);
        return tx;
      }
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

/** Right after the `count`th write was started: no request has an answer yet. */
async function started(seen: { writes: number }, count: number): Promise<void> {
  // oxlint-disable-next-line eslint/no-await-in-loop -- one microtask at a time
  for (let tick = 0; tick < 50 && seen.writes < count; tick += 1) await Promise.resolve();
  expect(seen.writes).toBe(count);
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

/** Two storage servers on one file. A step waits long enough before its repeat for somebody else to write in between. */
async function twoSides() {
  const factory = freshFactory();
  const [db, other] = [tab(factory), tab(factory)];
  await seedCurrentAccount(db, device, account);
  await rawDb(other);
  vi.spyOn(Math, "random").mockReturnValue(30);
  return { db, other };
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

test("a refusal made between an API 1 ask that was stored after all and its repeat stands", async () => {
  const { db, other } = await twoSides();
  const ids = { accountId: account, jobId: job };
  const ask = {
    type: "approval.pending",
    attempt: "first",
    request: {
      ...ids,
      client,
      request: { metadata: null, requestedPermissions: null },
      deadline: 4_000_000_000,
    },
  } as const;
  const decide = (approval: Parameters<ApprovalMailbox["decide"]>[0]["approval"]) =>
    new ApprovalMailbox(other).decide({
      type: "approval.decide",
      ...ids,
      attempt: "first",
      approval,
    });
  const seen = webkit(first("stored", (stores) => stores.length === 5));
  const worker = legacyApprovalFixture(db, account, job);
  const [published, decision] = [Promise.withResolvers<void>(), Promise.withResolvers<unknown>()];
  const run = worker.run(async (writer) => {
    await new ApprovalMailbox(db).publish(ask, undefined, writer);
    published.resolve();
    await decide({ kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } });
    decision.resolve(await new ApprovalMailbox(db).take(ids, "first", undefined, writer));
  });
  const row = () => rawGet(other, STORES.approvalMailbox, [account, job]);
  await expect.poll(row).toMatchObject({ reply: ask });
  await decide({ kind: "deny" });
  await expect(row()).resolves.toMatchObject({ decision: { approval: { kind: "deny" } } });
  await published.promise;
  expect(seen.writes).toBeGreaterThan(4);
  await expect(decision.promise).resolves.toMatchObject({ approval: { kind: "deny" } });
  await run;
});

const pair = hex(7);
const notice = { account_id: account, device_key: device, revoked_pairs: [pair], revoked_at: 1 };

/** The worker's push for a revoked device, over its own check. Only the first lookup has an answer. */
async function revokedPush(db: Connection) {
  const request = vi
    .fn<() => Promise<unknown>>()
    .mockResolvedValueOnce(notice)
    .mockRejectedValue(new Error("unavailable"));
  const ref = await observeCurrentDevice(db, origin, { account });
  if (ref === undefined) throw new Error("no device");
  const onRevoked = vi.fn<(account: string) => Promise<void>>(() => Promise.resolve());
  const page = vi.fn<(message: unknown) => void>();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the lookup's caller is needed
  const api = { origin, signer: { publicKey: device }, request } as unknown as ApiClient;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no pairing is saved here, so no share is opened
  const wasm = {} as Parameters<typeof checkOwnRevocation>[0];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what a revoked push uses
  const handler = new PushHandler({
    notifier: { show: () => Promise.resolve(), close: () => Promise.resolve() },
    accountChannel: { postMessage: page },
    revokeCurrent: () => checkOwnRevocation(wasm, db, api, ref),
    onRevoked,
  } as unknown as WorkerDeps);
  const push = () => handler.handle({ type: "revoked", account_id: account, device_key: device });
  return { push, request, onRevoked, page };
}

test("a revocation stored by an aborted write is applied: one lookup, and the pages and notices follow", async () => {
  const db = await signedIn();
  await seedShare(db, pair, bytes(1));
  const { push, request, onRevoked, page } = await revokedPush(db);
  const seen = webkit(first("stored"));
  await push();
  expect(seen.writes).toBe(2);
  expect(request).toHaveBeenCalledTimes(1);
  expect(page).toHaveBeenCalledWith({ type: "revoked" });
  expect(onRevoked).toHaveBeenCalledExactlyOnceWith(account);
});

test.each<[string, (db: Connection) => Promise<void>]>([
  ["another device", (db) => rawPut(db, STORES.meta, META_KEYS.currentDeviceKey, hex(8))],
  ["a later revision", (db) => rawPut(db, STORES.meta, CURRENT_REVISION, { v: 5, revision: 9 })],
  [
    "another account",
    (db) => rawPut(db, STORES.meta, revokedKey(origin, device), { account: hex(8), at: 1 }),
  ],
  [
    "a notice without this pair",
    (db) =>
      rawCommit(db, [STORES.meta], (tx) => {
        tx.objectStore(STORES.meta).delete(revokedPairKey(pair));
      }),
  ],
])("a revocation that was stored is not taken for this one after %s", async (_name, change) => {
  const { db, other } = await twoSides();
  const { push, onRevoked, page } = await revokedPush(db);
  webkit(first("stored"));
  const pushed = push();
  await expect.poll(() => rawGet(other, STORES.meta, revokedKey(origin, device))).toBeDefined();
  await change(other);
  await pushed;
  expect(page).not.toHaveBeenCalled();
  expect(onRevoked).not.toHaveBeenCalled();
});

test("a claim of the registration is not repeated, so it cannot take it from a process that claimed later", async () => {
  const { db, other } = await twoSides();
  const seen = webkit(first("stored"));
  const claimed = acquireRegistration(db, { kind: "join", origin });
  await expect(claimed).rejects.toMatchObject({ name: "AbortError" });
  expect(seen.writes).toBe(1);
  const later = await acquireRegistration(other, { kind: "join", origin });
  await expect(checkRegistration(later.writer)).resolves.toBeUndefined();
  expect(await rawGet(other, STORES.meta, OWNER)).toMatchObject({ generation: 2, held: true });
  await later.end();
});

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
  restore();

  // Another step's signal takes the connection away: the start fails, and none is spent.
  const again = webkit(() => "commit");
  const control = new AbortController();
  const beside = look(fresh, control.signal);
  const start2 = recordNewSasStart(sas.writer, () => ({ sid: "2".repeat(32) }));
  const both = Promise.allSettled([beside, start2]);
  await started(again, 1);
  control.abort(new Error("left"));
  expect(await both).toMatchObject([
    { reason: { message: "left" } },
    { reason: { name: "AbortError" } },
  ]);
  expect(again.writes).toBe(1);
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

async function onFactory() {
  const factory = freshFactory();
  const db = tab(factory);
  await seedCurrentAccount(db, device, account);
  return { db, opens: vi.spyOn(factory, "open") };
}

test("a signal ends a write for good: before it starts nothing is written, and later it is not repeated", async () => {
  const { db, opens } = await onFactory();
  await rawPut(db, STORES.approvalMailbox, "x", "kept");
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
  // A write that never started leaves the connection alone.
  expect(opens.mock.calls.length).toBeLessThanOrEqual(seen.writes);
  expect(await rawGet(db, STORES.approvalMailbox, "x")).toBe("kept");
  expect(rows).not.toHaveBeenCalled();
});

const look = (db: Connection, stop?: AbortSignal) =>
  transact<unknown>(
    db,
    [STORES.approvalMailbox],
    "readonly",
    undefined,
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.approvalMailbox).get("x"), done);
    },
    stop,
  );

test.each(["write", "read"])(
  "a %s stopped by a signal before this realm knows of the browser's abort does not leave the connection stuck",
  async (stopped) => {
    const db = await signedIn();
    await rawPut(db, STORES.approvalMailbox, "x", "kept");
    const rows = vi.fn<(event: string, details?: object) => void>();
    startAbortRows({ local: rows }, { holder: "sw" });
    const seen = webkit(first("silent"), { answers: false });
    const control = new AbortController();
    const own = stopped === "write" ? control.signal : signal();
    const reading = look(db, stopped === "read" ? control.signal : signal());
    const writing = write(
      db,
      "approval",
      undefined,
      (tx) => {
        tx.objectStore(STORES.approvalMailbox).put("new", "x");
      },
      own,
    );
    const [ended, other] = stopped === "write" ? [writing, reading] : [reading, writing];
    await started(seen, 1);
    control.abort(new Error("stop"));
    // The caller is told at once. What was open beside it runs again, on a new connection.
    await expect(ended).rejects.toThrow("stop");
    await other;
    expect(await look(db)).toBe(stopped === "write" ? "kept" : "new");
    expect(seen).toMatchObject({ writes: stopped === "write" ? 1 : 2, startedOnBroken: 0 });
    // Nobody said that the browser ended anything, so no row does.
    expect(rows.mock.calls.map(([event]) => event)).toEqual(["storage-resumed"]);
  },
);

test("an ordinary cancel opens no connection by itself, and the next step opens one", async () => {
  const { db, opens } = await onFactory();
  const control = new AbortController();
  const seen = webkit(() => "commit");
  const steps = [1, 2, 3].flatMap(() => [remove(db, control.signal), look(db, control.signal)]);
  await started(seen, 3);
  control.abort(new Error("left"));
  // Each step ends with the reason of its own signal, also those the first one took along.
  expect(await Promise.allSettled(steps)).toEqual(
    steps.map(() => ({ status: "rejected", reason: new Error("left") })),
  );
  expect(opens).not.toHaveBeenCalled();
  await Promise.all([look(db), remove(db), look(db)]);
  expect(opens).toHaveBeenCalledTimes(1);
  // A signal that ends after its step changes nothing.
  const late = new AbortController();
  await remove(db, late.signal);
  late.abort();
  await look(db);
  expect(opens).toHaveBeenCalledTimes(1);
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
  const { db, opens } = await onFactory();
  webkit(first("not stored"), {
    turn: () => {
      db.close();
    },
  });
  await expect(remove(db)).rejects.toMatchObject({ name: "AbortError" });
  expect(opens).not.toHaveBeenCalled();
});

test("a connection closed by its owner stays closed for a step that was just about to use it", async () => {
  const { db, opens } = await onFactory();
  const seen = webkit(() => "commit");
  // Its signal is the connection's own lifetime, so the close stops it.
  const writing = remove(db, connectionState(db).lifetime());
  await started(seen, 1);
  const reading = look(db);
  await Promise.resolve();
  db.close();
  expect((await Promise.allSettled([writing, reading])).map(({ status }) => status)).toEqual([
    "rejected",
    "rejected",
  ]);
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
