// t511: the write marks only listen. A lock manager that fails must never cost the app its write.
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
