// oxlint-disable eslint/max-lines-per-function, eslint/max-lines -- each case follows rows from the writer to the ring
// B1 (t442 options 1 and 3): the diagnostics ring lives in its own database, rows are batched, and the page writes
// nothing while it is being hidden.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { DIAGNOSTICS_DB_NAME, diagnosticsDatabase } from "./diagnostic-ring.ts";
import {
  DIAGNOSTIC_BYTES,
  DIAGNOSTIC_LIMIT,
  isKept,
  KEPT_BYTES,
  KEPT_LIMIT,
} from "./diagnostic-rows.ts";
import { DB_NAME, STORES } from "./schema.ts";
import {
  freshFactory,
  holdReadwrites,
  stallTransactions,
  tab,
  type TransactionStall,
} from "./test-support.ts";
import { pageDocument, startApprovalPageDiagnostics } from "../ui/approval-diagnostics.ts";

const job = "a".repeat(64);
let stall: TransactionStall | undefined;
const stops: (() => void)[] = [];

beforeEach(() => {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("page and SW rows reach the ring within 1 s while every main-database transaction stalls", async () => {
  const db = tab(freshFactory());
  stall = stallTransactions("never", (_mode, name) => name === DB_NAME);
  const page = new WorkerDiagnostics(db);
  const sw = new WorkerDiagnostics(db, "worker");
  const started = Date.now();
  page.local("approval-landed", { job });
  sw.local("push-received", { job });
  await sw.persist();
  const rows = await page.read();
  expect(Date.now() - started).toBeLessThan(1000);
  expect(rows.map(({ event }) => event).toSorted()).toEqual(["approval-landed", "push-received"]);
  // Nothing of it touched the main database.
  expect(stall.stalled).toBe(0);
});

test("with the main database held by a frozen readwrite (WebKit's rule), SW push rows and page landing rows persist", async () => {
  const db = tab(freshFactory());
  stall = holdReadwrites(DB_NAME);
  const sw = new WorkerDiagnostics(db, "worker");
  const page = new WorkerDiagnostics(db);
  const attempt = crypto.randomUUID();
  for (const event of [
    "push-received",
    "notice-general",
    "notification-issued",
    "push-done",
  ] as const)
    sw.local(event, { attempt, job });
  page.local("confirmation-route-committed", { job, source: "native" });
  page.local("approval-landed", { job });
  const settled = await Promise.race([
    Promise.all([sw.persist(), page.flush()]).then(() => true),
    new Promise<false>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, 1500);
    }),
  ]);
  expect(settled).toBe(true);
  expect((await page.read()).map(({ event }) => event)).toEqual([
    "push-received",
    "notice-general",
    "notification-issued",
    "push-done",
    "confirmation-route-committed",
    "approval-landed",
  ]);
  expect(stall.stalled).toBe(0);
});

test("a SW writes all rows of a batch in one transaction of the diagnostics database", async () => {
  const db = tab(freshFactory());
  const { writes, transaction } = spyReadwrites();
  const sw = new WorkerDiagnostics(db, "worker");
  for (let i = 0; i < 10; i += 1) sw.local("notice-general", { job });
  // Rows wait in memory: nothing is written before the end of the event.
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  expect(transaction).not.toHaveBeenCalled();
  await sw.persist();
  expect(writes).toEqual([DIAGNOSTICS_DB_NAME]);
  expect(await sw.read()).toHaveLength(10);
});

test("the rows of a failure survive far more ordinary activity than an approval writes, within the bounds", async () => {
  const db = tab(freshFactory());
  const sw = new WorkerDiagnostics(db, "worker");
  sw.local("job-failed", { job });
  sw.local("storage-stalled", { result: "timeout" });
  await sw.persist();
  // About 60 rows per approval: this is some thirty approvals after the failure.
  for (let batch = 0; batch < 20; batch += 1) {
    for (let i = 0; i < 100; i += 1) sw.local("notice-general", { job });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one ring write per event, as the SW does
    await sw.persist();
  }
  const rows = await sw.read();
  expect(rows.map(({ event }) => event).slice(0, 2)).toEqual(["job-failed", "storage-stalled"]);
  const ordinary = rows.filter((row) => !isKept(row));
  expect(ordinary).toHaveLength(DIAGNOSTIC_LIMIT);

  // Failures have their own bound, and do not push out the ordinary rows either.
  for (let i = 0; i < KEPT_LIMIT + 50; i += 1) sw.local("notice-storage-failed", { job });
  await sw.persist();
  const after = await sw.read();
  expect(after.filter((row) => isKept(row))).toHaveLength(KEPT_LIMIT);
  expect(after.filter((row) => !isKept(row))).toHaveLength(DIAGNOSTIC_LIMIT);
  expect(JSON.stringify(after).length).toBeLessThanOrEqual(DIAGNOSTIC_BYTES + KEPT_BYTES);
});

test("the page writes nothing while it is hidden, being hidden or frozen, and writes the rows once visible", async () => {
  let visibility: DocumentVisibilityState = "visible";
  const doc = Object.defineProperty(new EventTarget(), "visibilityState", {
    get: () => visibility,
  });
  const window = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("removeEventListener", window.removeEventListener.bind(window));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db);
  stops.push(startApprovalPageDiagnostics(diagnostics));
  // The document's first row is written on an idle tick while visible.
  await vi.waitFor(async () => {
    expect((await diagnostics.read()).map(({ trigger }) => trigger)).toEqual(["load"]);
  });
  const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
  visibility = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  doc.dispatchEvent(new Event("freeze"));
  await diagnostics.flush();
  await new Promise((resolve) => {
    setTimeout(resolve, 500);
  });
  expect(transaction).not.toHaveBeenCalled();

  // Back: `resume` alone is not enough while the document is still hidden.
  doc.dispatchEvent(new Event("resume"));
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
  expect(transaction).not.toHaveBeenCalled();
  visibility = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => {
    expect(transaction).toHaveBeenCalled();
  });
  const rows = await diagnostics.read();
  expect(
    rows
      .filter(({ doc: id }) => id === pageDocument)
      .map(({ trigger, state }) => `${trigger}:${state}`),
  ).toEqual(["load:visible", "visibilitychange:hidden", "visibilitychange:visible"]);
});

test("each main connection gets its diagnostics database, and the ring is not in the main database", async () => {
  const factory = freshFactory();
  const db = tab(factory);
  const diagnostics = new WorkerDiagnostics(db);
  diagnostics.local("approval-landed", { job });
  await diagnostics.flush();
  expect(diagnosticsDatabase(db)).toBe(diagnosticsDatabase(db));
  expect((await factory.databases()).map(({ name }) => name)).toEqual([DIAGNOSTICS_DB_NAME]);
});

/** The databases of the readwrite transactions started from now on, and the spy. */
function spyReadwrites() {
  const writes: string[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = IDBDatabase.prototype.transaction;
  const transaction = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    stores,
    mode,
    options,
  ) {
    if (mode === "readwrite") writes.push(this.name);
    return original.call(this, stores, mode, options);
  });
  return { writes, transaction };
}

/** A stubbed page document whose visibility the test sets. */
function pageStub() {
  let visibility: DocumentVisibilityState = "visible";
  const doc = Object.defineProperty(new EventTarget(), "visibilityState", {
    get: () => visibility,
  });
  const window = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("removeEventListener", window.removeEventListener.bind(window));
  const set = (next: DocumentVisibilityState): void => {
    visibility = next;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return {
    hide: () => {
      set("hidden");
    },
    show: () => {
      set("visible");
    },
  };
}

/**
 * The first ring write (a readwrite of the diagnostics database's ring store) gets a stub transaction the test ends
 * (`commit` or `fail`); every other transaction is real. `after` counts the transactions started since `mark()`.
 */
function gateFirstRingWrite() {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = IDBDatabase.prototype.transaction;
  const listeners = new Map<string, ((event: Event) => void)[]>();
  const started = Promise.withResolvers<void>();
  let gated = false;
  let since = 0;
  let marked = false;
  const request: object = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then") return null;
        if (property === "addEventListener") return () => {};
        return () => request;
      },
    },
  );
  const stub = {
    mode: "readwrite",
    error: new DOMException("held", "UnknownError"),
    objectStore: () => request,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    abort: () => {},
  };
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    stores,
    mode,
    options,
  ) {
    if (marked) since += 1;
    const names = typeof stores === "string" ? [stores] : [...stores];
    if (
      !gated &&
      mode === "readwrite" &&
      this.name === DIAGNOSTICS_DB_NAME &&
      names.includes(STORES.workerDiagnostics)
    ) {
      gated = true;
      started.resolve();
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test's stand-in transaction
      return stub as unknown as IDBTransaction;
    }
    return original.call(this, stores, mode, options);
  });
  const end = (type: string): void => {
    for (const listener of listeners.get(type) ?? []) listener(new Event(type));
  };
  return {
    started: started.promise,
    mark: () => {
      marked = true;
    },
    get after() {
      return since;
    },
    commit: () => {
      end("complete");
    },
    fail: () => {
      end("abort");
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("a batch queued while visible does not start once the page has hidden behind a slow batch", async () => {
  const page = pageStub();
  const diagnostics = new WorkerDiagnostics(tab(freshFactory()));
  const gate = gateFirstRingWrite();
  diagnostics.local("approval-landed", { job });
  const first = diagnostics.persist();
  await gate.started;
  diagnostics.local("approval-landed", { job, attempt: crypto.randomUUID() });
  const second = diagnostics.persist();
  page.hide();
  gate.mark();
  gate.commit();
  await first;
  await second;
  await sleep(300);
  expect(gate.after).toBe(0);
  page.show();
  await vi.waitFor(async () => {
    expect(await diagnostics.read()).toHaveLength(1);
  });
});

test("the failure count of a ring write that failed after the page hid is written only once it is visible", async () => {
  const page = pageStub();
  const diagnostics = new WorkerDiagnostics(tab(freshFactory()));
  const gate = gateFirstRingWrite();
  diagnostics.local("approval-landed", { job });
  const written = diagnostics.persist();
  await gate.started;
  page.hide();
  gate.mark();
  gate.fail();
  await sleep(300);
  expect(gate.after).toBe(0);
  page.show();
  await written;
  await vi.waitFor(async () => {
    expect(await diagnostics.readFailures()).toBe(1);
  });
});
