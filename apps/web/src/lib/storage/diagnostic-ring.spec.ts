// oxlint-disable eslint/max-lines-per-function -- each case follows rows from the writer to the ring
// B1 (t442 options 1 and 3): the diagnostics ring lives in its own database, rows are batched, and the page writes
// nothing while it is being hidden.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { WorkerDiagnostics } from "./diagnostics.ts";
import { DIAGNOSTICS_DB_NAME, diagnosticsDatabase } from "./diagnostic-ring.ts";
import { DB_NAME } from "./schema.ts";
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
