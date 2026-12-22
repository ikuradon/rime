// t511: the write marks only listen. A lock manager that fails must never cost the app its write, and a write that is
// still queued is already marked: its context may stop and be given the database later.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "./connection.ts";
import { STORES } from "./schema.ts";
import { freshFactory, rawDb, tab } from "./test-support.ts";
import { startWriteMarks } from "./write-marks.ts";

afterEach(() => vi.unstubAllGlobals());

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
