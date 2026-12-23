// B1 (t443 rework 2): the decision guard never stops probing for good while the page is open, backs off between
// probes, and leaves diagnostics rows only when its state changes.
import { IDBDatabase as FakeDatabase } from "fake-indexeddb";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { probeMainDatabase } from "../storage/main-db-probe.ts";
import { DB_NAME } from "../storage/schema.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { DecisionGuard } from "./decision-guard.svelte.ts";

interface Holder {
  /** Readwrites of the main database that the holder made wait. */
  readonly probes: number;
  /** Those that still wait: not ended by an `abort()`. */
  readonly waiting: number;
  release(): void;
  restore(): void;
}

/**
 * Chromium's behaviour behind a frozen holder: a readwrite of the main database waits for the holder, but `abort()`
 * ends it at once (WebKit defers the abort until the holder releases). After `release()` a readwrite commits. Those that
 * waited commit too with `runsWaiting`; without it they are lost, as on a connection that serves nothing any more.
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- one stub of the database for the whole holder
function chromiumHolder(runsWaiting: boolean): Holder {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = FakeDatabase.prototype.transaction;
  let held = true;
  let probes = 0;
  const waiting = new Set<() => void>();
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
  // A readwrite whose `complete` (once released) or `abort` (on `abort()`) fires on a microtask: the fake timers
  // never wait for the fake database's own scheduling.
  function stub(mode: IDBTransactionMode): object {
    const listeners = new Map<string, ((event: Event) => void)[]>();
    const fire = (type: string): void => {
      queueMicrotask(() => {
        for (const listener of listeners.get(type) ?? []) listener(new Event(type));
      });
    };
    const commit = (): void => {
      fire("complete");
    };
    if (held) waiting.add(commit);
    else commit();
    return {
      mode,
      error: null,
      objectStore: () => request,
      addEventListener: (type: string, listener: (event: Event) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      abort: () => {
        waiting.delete(commit);
        fire("abort");
      },
    };
  }
  Object.defineProperty(FakeDatabase.prototype, "transaction", {
    configurable: true,
    writable: true,
    value(
      this: IDBDatabase,
      stores: string | string[],
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      if (mode !== "readwrite" || this.name !== DB_NAME)
        return original.call(this, stores, mode, options);
      if (held) probes += 1;
      return stub(mode);
    },
  });
  return {
    get probes() {
      return probes;
    },
    get waiting() {
      return waiting.size;
    },
    release() {
      held = false;
      if (runsWaiting) for (const commit of waiting) commit();
      waiting.clear();
    },
    restore() {
      Object.defineProperty(FakeDatabase.prototype, "transaction", {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

function page() {
  const listeners = new Set<() => void>();
  return {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener(_type: "visibilitychange", listener: () => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: "visibilitychange", listener: () => void) {
      listeners.delete(listener);
    },
    set(next: DocumentVisibilityState) {
      this.visibilityState = next;
      for (const listener of listeners) listener();
    },
  };
}

async function setup(runsWaiting = false) {
  // Open the database first (with the real timers): only the guard's probes meet the holder.
  const db = tab(freshFactory());
  await probeMainDatabase(db);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const holder = chromiumHolder(runsWaiting);
  const diagnostics = { local: vi.fn<(event: string, details: object) => void>() };
  const reread = vi.fn<() => void>();
  const guard = new DecisionGuard(db, diagnostics, reread);
  const doc = page();
  const stop = guard.start(doc);
  cleanups.push(stop, () => {
    holder.restore();
  });
  return { holder, diagnostics, reread, guard, doc, stop };
}

/**
 * `ms` go by. A stalled probe closes its connection (t544), and the next one opens another: the fake database does that
 * in turns of the real event loop, which the fake timers alone never give it.
 */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 100) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- time and turns alternate
    await vi.advanceTimersByTimeAsync(Math.min(left, 100));
    for (let turn = 0; turn < 5; turn += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
  vi.useRealTimers();
});

test("B1 (t443 rework 2): a holder that outlasts 30 s and then releases still enables the decisions after a fresh read (Chromium abort)", async () => {
  const { holder, diagnostics, reread, guard } = await setup();

  await pass(2500);
  expect(guard.state).toBe("stalled");
  await pass(45_000);
  expect(guard.state).toBe("stalled");
  // The backoff: about 2, 4, 8, 16, 30 s between the starts, not one probe every 2 s.
  expect(holder.probes).toBeGreaterThanOrEqual(4);
  expect(holder.probes).toBeLessThanOrEqual(6);

  holder.release();
  await pass(31_000);
  expect(guard.state).toBe("rechecking");
  expect(guard.blocked).toBe(true);
  expect(reread).toHaveBeenCalledOnce();
  guard.confirmed(guard.read());
  expect(guard.state).toBe("ok");
  expect(guard.blocked).toBe(false);

  // Rows only on the changes of state: the first probe's timeout and its late outcome, then the recovery.
  expect(diagnostics.local.mock.calls.map(([, details]) => details)).toEqual([
    expect.objectContaining({ result: "timeout" }),
    expect.objectContaining({ result: "failed" }),
    expect.objectContaining({ result: "ok", count: holder.probes + 1 }),
  ]);
});

// t544: the probe that waits when the holder releases ends the stall. The next one of the schedule may be 30 s away.
test.each([
  [1, 0],
  [9, 1],
  [17, 1],
  [33, 1],
  [65, 1],
])(
  "a holder that releases after %i s gives the decisions back at once",
  async (seconds, rereads) => {
    const { holder, reread, guard } = await setup(true);
    await pass(seconds * 1000);
    expect(holder.waiting).toBe(1);
    expect(guard.blocked).toBe(true);
    const { probes } = holder;
    holder.release();
    await pass(500);
    guard.confirmed(guard.read());
    expect(guard.state).toBe("ok");
    expect(reread).toHaveBeenCalledTimes(rereads);
    expect(holder.probes).toBe(probes);
  },
);

test("a hidden page and a stopped guard leave no probe waiting", async () => {
  const { holder, guard, doc, stop } = await setup(true);
  await pass(9000);
  expect(holder.waiting).toBe(1);
  doc.set("hidden");
  expect(holder.waiting).toBe(0);
  await pass(60_000);
  expect(holder.waiting).toBe(0);
  doc.set("visible");
  await pass(100);
  expect(holder.waiting).toBe(1);
  stop();
  expect(holder.waiting).toBe(0);
  await pass(60_000);
  expect(holder.waiting).toBe(0);
  expect(guard.blocked).toBe(true);
});

test("B1 (t443 rework 2): a read already in flight when the recovery probe commits does not enable the decisions", async () => {
  const { holder, guard } = await setup();
  await pass(2500);
  expect(guard.state).toBe("stalled");

  const before = guard.read();
  holder.release();
  await pass(5000);
  expect(guard.state).toBe("rechecking");
  guard.confirmed(before);
  expect(guard.blocked).toBe(true);
  guard.confirmed(guard.read());
  expect(guard.blocked).toBe(false);
});

test("B1 (t443 rework 2): the backoff starts again from 2 s when the page becomes visible again", async () => {
  const { holder, guard, doc } = await setup();
  // Probes start at 0, 2, 6, 14, 30 and 60 s: the pause after that one is 30 s.
  await pass(63_000);
  const reached = holder.probes;
  expect(guard.state).toBe("stalled");

  doc.set("hidden");
  await pass(60_000);
  expect(holder.probes).toBe(reached);
  doc.set("visible");
  await pass(100);
  expect(holder.probes).toBe(reached + 1);
  await pass(2000);
  expect(holder.probes).toBe(reached + 2);
});

// t450 (t449 M13): a hide shorter than the running pause restarts the schedule too.
test("B1 (t443 rework 2): a page hidden only for a moment probes at once and starts the backoff again from 2 s", async () => {
  const { holder, guard, doc } = await setup();
  // The probe of 60 s has timed out; the pause before the next one runs until 90 s.
  await pass(63_000);
  const reached = holder.probes;
  expect(guard.state).toBe("stalled");

  doc.set("hidden");
  await pass(1000);
  doc.set("visible");
  await pass(100);
  expect(holder.probes).toBe(reached + 1);
  await pass(2000);
  expect(holder.probes).toBe(reached + 2);
});

test("B1 (t443 rework 2): no probe starts after the stop", async () => {
  const { holder, guard, stop } = await setup();
  await pass(2500);
  stop();
  const reached = holder.probes;
  holder.release();
  await pass(60_000);
  expect(holder.probes).toBe(reached);
  expect(guard.state).toBe("stalled");
});
