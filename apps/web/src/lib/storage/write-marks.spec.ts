// t511: the write marks only listen. A lock manager that fails must never cost the app its write, and a write that is
// still queued is already marked: its context may stop and be given the database later.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "./connection.ts";
import { DB_NAME, STORES } from "./schema.ts";
import { freshFactory, rawDb, tab } from "./test-support.ts";
import { startWriteMarks } from "./write-marks.ts";
import { writeSnapshot, type Waited } from "./write-snapshot.ts";

vi.mock("./write-snapshot.ts", () => ({ writeSnapshot: vi.fn<typeof writeSnapshot>() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a lock manager that throws does not abort the transaction", async () => {
  const db = await rawDb(tab(freshFactory()));
  const request = vi.fn<() => Promise<void>>(() => {
    throw new Error("no lock");
  });
  vi.stubGlobal("navigator", { locks: { request } });
  startWriteMarks(new Connection(), "page", crypto.randomUUID());

  const outcome = await new Promise<string>((resolve) => {
    const tx = db.transaction(STORES.meta, "readwrite");
    tx.addEventListener("complete", () => {
      resolve("complete");
    });
    tx.addEventListener("abort", () => {
      resolve("abort");
    });
    tx.objectStore(STORES.meta).get("t511");
  });
  expect(outcome).toBe("complete");
  expect(request).toHaveBeenCalled();
});

test("a write is marked as waiting as soon as it is asked for, and as started once it starts", async () => {
  Reflect.deleteProperty(globalThis, Symbol.for("rime.write-marks"));
  const db = await rawDb(tab(freshFactory()));
  const names: string[] = [];
  vi.stubGlobal("navigator", {
    locks: {
      request: (name: string) => {
        names.push(...name.split(":").slice(1, 2));
        return Promise.resolve();
      },
    },
  });
  startWriteMarks(new Connection(), "page", crypto.randomUUID());

  const tx = db.transaction(STORES.meta, "readwrite");
  expect(names).toEqual(["waiting"]);
  await new Promise<void>((resolve) => {
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.objectStore(STORES.meta).get("t511");
  });
  expect(names).toEqual(["waiting", "started"]);
});

/** The transactions a context asks for; none starts, as behind a stopped holder. */
function queuedWrites() {
  vi.useFakeTimers();
  Reflect.deleteProperty(globalThis, Symbol.for("rime.write-marks"));
  class Database {
    name = DB_NAME;
    transaction(stores: string): EventTarget {
      return Object.assign(new EventTarget(), { stores, mode: "readwrite" });
    }
  }
  vi.stubGlobal("IDBDatabase", Database);
  vi.stubGlobal("navigator", { locks: { request: () => Promise.resolve() } });
  const waited = vi.fn<Waited>();
  vi.mocked(writeSnapshot).mockReturnValue(() => waited);
  startWriteMarks(new Connection(), "sw", crypto.randomUUID());
  return { ask: () => new Database().transaction(STORES.meta), waited };
}

/** The context is suspended: the clock goes on, and its timers run only afterwards. */
const sleep = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

test("t556: a wait tells how much of it the context slept, before and after it was recorded", () => {
  const { ask, waited } = queuedWrites();
  const early = ask();
  sleep(160_000);
  vi.advanceTimersByTime(2050);
  early.dispatchEvent(new Event("abort"));
  expect(waited).toHaveBeenLastCalledWith(false, 162_050, 160_000);

  const late = ask();
  vi.advanceTimersByTime(3050);
  sleep(30_000);
  late.dispatchEvent(new Event("abort"));
  expect(waited).toHaveBeenLastCalledWith(false, 33_050, 29_000);

  const awake = ask();
  vi.advanceTimersByTime(20_000);
  awake.dispatchEvent(new Event("abort"));
  expect(waited).toHaveBeenLastCalledWith(false, 20_000, 0);
});
