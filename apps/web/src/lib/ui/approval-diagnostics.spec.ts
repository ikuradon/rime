/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- each case stubs one document and reads its diagnostic ring with asymmetric matchers */
import { afterEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics } from "../worker/diagnostics.ts";
import {
  approvalPageDiagnostics,
  pageDocument,
  workerRunQuestion,
  type WorkerRunQuestion,
  reportApprovalSurface,
  startApprovalPageDiagnostics,
} from "./approval-diagnostics.ts";

const origin = "https://rime.example";
const job = "c".repeat(64);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function browser() {
  // Only the frame timers: the IndexedDB fake needs its own scheduling.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const page = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", { origin, pathname: "/" });
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => {
    clearTimeout(id);
  });
  const db = tab(freshFactory());
  const diagnostics = new WorkerDiagnostics(db);
  const rows = async () => {
    await diagnostics.flush();
    return (await diagnostics.read()).map(({ at: _at, attempt: _attempt, ...row }) => row);
  };
  const show = (state: "visible" | "hidden") => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { doc, page, db, diagnostics, rows, show };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("visibility rows: the first state, each change and a BFCache restore, under one document ID", async () => {
  const b = browser();
  const stop = startApprovalPageDiagnostics(b.diagnostics);
  try {
    expect(approvalPageDiagnostics()).toBe(b.diagnostics);
    // A second start in the same document does not add listeners or rows.
    startApprovalPageDiagnostics(new WorkerDiagnostics(b.db))();
    b.show("hidden");
    b.show("visible");
    b.page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    b.page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    const rows = await b.rows();
    expect(rows).toEqual([
      {
        event: "approval-page-visibility",
        doc: pageDocument,
        trigger: "load",
        state: "visible",
        durationMs: expect.any(Number),
      },
      {
        event: "approval-page-visibility",
        doc: pageDocument,
        trigger: "visibilitychange",
        state: "hidden",
      },
      {
        event: "approval-page-visibility",
        doc: pageDocument,
        trigger: "visibilitychange",
        state: "visible",
      },
      {
        event: "approval-page-visibility",
        doc: pageDocument,
        trigger: "pageshow",
        state: "visible",
      },
    ]);
    expect(pageDocument).toMatch(uuid);
  } finally {
    stop();
    b.db.close();
  }
  expect(approvalPageDiagnostics()).toBeUndefined();
});

test("surface rows: painted changes only, not covered or repeated renders, and again after a return", async () => {
  const b = browser();
  const stop = startApprovalPageDiagnostics(b.diagnostics);
  try {
    const head = { count: 1, job, fence: 2 };
    reportApprovalSurface("banner", head);
    // Not before the next frame.
    expect((await b.rows()).filter(({ event }) => event.startsWith("approval-surface"))).toEqual(
      [],
    );
    await vi.advanceTimersByTimeAsync(16);
    reportApprovalSurface("banner", { ...head });
    await vi.advanceTimersByTimeAsync(16);
    reportApprovalSurface("banner", { ...head, count: 2 });
    await vi.advanceTimersByTimeAsync(16);
    // Covered (a sheet opened over the banner): the banner ends, the band starts.
    reportApprovalSurface("banner");
    reportApprovalSurface("sheet", { count: 2, job, fence: 2 });
    await vi.advanceTimersByTimeAsync(16);
    // A hidden page records no surface; the return shows the current one again.
    b.show("hidden");
    reportApprovalSurface("sheet", { count: 3, job, fence: 2 });
    await vi.advanceTimersByTimeAsync(100);
    b.show("visible");
    await vi.advanceTimersByTimeAsync(16);
    reportApprovalSurface("sheet", { count: 0 });
    const surface = (await b.rows()).filter(({ event }) => event !== "approval-page-visibility");
    expect(surface).toEqual([
      {
        event: "approval-surface-shown",
        doc: pageDocument,
        surface: "banner",
        count: 1,
        job,
        fence: 2,
      },
      {
        event: "approval-surface-shown",
        doc: pageDocument,
        surface: "banner",
        count: 2,
        job,
        fence: 2,
      },
      { event: "approval-surface-hidden", doc: pageDocument, surface: "banner" },
      {
        event: "approval-surface-shown",
        doc: pageDocument,
        surface: "sheet",
        count: 2,
        job,
        fence: 2,
      },
      {
        event: "approval-surface-shown",
        doc: pageDocument,
        surface: "sheet",
        count: 3,
        job,
        fence: 2,
      },
      { event: "approval-surface-hidden", doc: pageDocument, surface: "sheet" },
    ]);
  } finally {
    stop();
    b.db.close();
  }
});

test("a surface that goes away before it is painted records nothing", async () => {
  const b = browser();
  const stop = startApprovalPageDiagnostics(b.diagnostics);
  try {
    reportApprovalSurface("sheet", { count: 1, job, fence: 1 });
    reportApprovalSurface("sheet");
    await vi.advanceTimersByTimeAsync(50);
    expect((await b.rows()).filter(({ event }) => event.startsWith("approval-surface"))).toEqual(
      [],
    );
  } finally {
    stop();
    b.db.close();
  }
});

function keepController(): void {}

function noChannel(): never {
  throw new Error("no channel");
}

function controllerFixture(answer?: (nonce: string, port: MessagePort) => void) {
  const posted: unknown[] = [];
  const controller = {
    scriptURL: `${origin}/service-worker.js`,
    postMessage: vi.fn<(message: { run_query: string }, transfer: MessagePort[]) => void>(
      (message, [port]) => {
        posted.push(message);
        if (port !== undefined) answer?.(message.run_query, port);
      },
    ),
  };
  const serviceWorker = { controller: controller as object | null };
  vi.stubGlobal("navigator", { serviceWorker });
  return { controller, serviceWorker, posted };
}

/** What `wakeApproval` does with a question: attach it to the tick it sends. */
function tick(question: WorkerRunQuestion, worker: { postMessage: (...args: never[]) => void }) {
  const attached = question.attach(worker as unknown as ServiceWorker);
  if (attached === undefined) return;
  (worker.postMessage as (message: unknown, transfer: MessagePort[]) => void)(
    { type: "approval.tick", account: "a".repeat(64), run_query: attached.nonce },
    [attached.port],
  );
}

test("the run ID question records the answer, a replaced controller, a timeout, no worker and a failed channel", async () => {
  const b = browser();
  const run = crypto.randomUUID();
  try {
    let beforeReply = keepController;
    const sw = controllerFixture((nonce, port) => {
      // A reply to another nonce is ignored.
      port.postMessage({ type: "rime.worker-run", nonce: crypto.randomUUID(), run });
      beforeReply();
      port.postMessage({ type: "rime.worker-run", nonce, run });
    });
    vi.useRealTimers();
    tick(workerRunQuestion(b.diagnostics, { trigger: "start" }), sw.controller);
    await vi.waitFor(async () => {
      expect(await b.rows()).toHaveLength(1);
    });
    beforeReply = () => {
      sw.serviceWorker.controller = {};
    };
    tick(workerRunQuestion(b.diagnostics, { trigger: "timer", job, fence: 3 }), sw.controller);
    await vi.waitFor(async () => {
      expect(await b.rows()).toHaveLength(2);
    });
    // The question is only ever a field of a tick.
    expect(sw.posted).toEqual([
      { type: "approval.tick", account: "a".repeat(64), run_query: expect.stringMatching(uuid) },
      { type: "approval.tick", account: "a".repeat(64), run_query: expect.stringMatching(uuid) },
    ]);
    const silent = controllerFixture();
    tick(workerRunQuestion(b.diagnostics, { trigger: "visible" }, 20), silent.controller);
    await vi.waitFor(async () => {
      expect(await b.rows()).toHaveLength(3);
    });
    workerRunQuestion(b.diagnostics, { trigger: "controllerchange" }).unsent();
    const failing = workerRunQuestion(b.diagnostics, { trigger: "pageshow" });
    vi.stubGlobal("MessageChannel", noChannel);
    expect(failing.attach(silent.controller as unknown as ServiceWorker)).toBeUndefined();
    // A question settles once.
    failing.failed();
    expect(await b.rows()).toEqual([
      {
        event: "approval-worker-run",
        doc: pageDocument,
        trigger: "start",
        result: "ok",
        run,
        durationMs: expect.any(Number),
      },
      {
        event: "approval-worker-run",
        doc: pageDocument,
        trigger: "timer",
        job,
        fence: 3,
        result: "replaced",
        run,
        durationMs: expect.any(Number),
      },
      {
        event: "approval-worker-run",
        doc: pageDocument,
        trigger: "visible",
        result: "timeout",
        durationMs: expect.any(Number),
      },
      {
        event: "approval-worker-run",
        doc: pageDocument,
        trigger: "controllerchange",
        result: "uncontrolled",
        durationMs: expect.any(Number),
      },
      {
        event: "approval-worker-run",
        doc: pageDocument,
        trigger: "pageshow",
        result: "failed",
        durationMs: expect.any(Number),
      },
    ]);
  } finally {
    b.db.close();
  }
});
