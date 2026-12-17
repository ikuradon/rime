// B1 (t477 Q1, t478): the registration claim is a readwrite of the main database. While another client holds a
// readwrite there (WebKit's rule), the claim never settles, and its bounds (pagehide, `MAX_REGISTRATION_MS`, the
// caller's signal) only call `tx.abort()`, which a stuck transaction ignores. A second offer still gets
// `RegistrationBusy` at once, because the lock is taken before the claim.
import { locks } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { probeMainDatabase } from "./main-db-probe.ts";
import { acquireRegistration, RegistrationBusy } from "./ownership.ts";
import { DB_NAME } from "./schema.ts";
import { freshFactory, holdReadwrites, tab, type TransactionStall } from "./test-support.ts";

const origin = "https://rime.example";
let stall: TransactionStall | undefined;

beforeEach(() => {
  vi.stubGlobal("navigator", { locks });
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  vi.unstubAllGlobals();
});

function settledWithin<T>(work: Promise<T>, ms: number): Promise<"settled" | "pending"> {
  return Promise.race([
    work.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    new Promise<"pending">((resolve) => {
      setTimeout(() => {
        resolve("pending");
      }, ms);
    }),
  ]);
}

test("the claim of an offer does not settle while the main database holds a readwrite, and abort() does not free it", async () => {
  const db = tab(freshFactory());
  // Control: without the hold the claim settles.
  const control = await acquireRegistration(db, { kind: "offer", origin });
  await control.end();

  stall = holdReadwrites(DB_NAME);
  const abort = new AbortController();
  const claim = acquireRegistration(db, { kind: "offer", origin, signal: abort.signal });
  expect(await settledWithin(claim, 300)).toBe("pending");
  abort.abort();
  expect(await settledWithin(claim, 300)).toBe("pending");
  // The held transaction ignored the abort.
  expect(stall.stalled).toBeGreaterThan(0);
  expect(stall.aborts).toBeGreaterThan(0);
  void claim.catch(() => {});
  db.close();
});

test("while the claim is stuck, a second offer gets RegistrationBusy at once, and the probe times out within its bound", async () => {
  const db = tab(freshFactory());
  stall = holdReadwrites(DB_NAME);
  const first = acquireRegistration(db, { kind: "offer", origin });
  void first.catch(() => {});
  expect(await settledWithin(first, 100)).toBe("pending");

  const held = stall.stalled;
  await expect(acquireRegistration(db, { kind: "offer", origin })).rejects.toBeInstanceOf(
    RegistrationBusy,
  );
  // No second claim: the busy offer opened no transaction.
  expect(stall.stalled).toBe(held);

  const started = Date.now();
  const probe = await probeMainDatabase(db);
  expect(probe.result).toBe("timeout");
  expect(Date.now() - started).toBeLessThan(3000);
  db.close();
});
