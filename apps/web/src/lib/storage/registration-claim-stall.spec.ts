// B1 (t477 Q1, t478): the registration claim is a readwrite of the main database. While another client holds a
// readwrite there (WebKit's rule), the claim does not settle by itself. Its bounds (pagehide, `MAX_REGISTRATION_MS`,
// the caller's signal) end it (t544), unless its commit is on the way: then it keeps the lock until the outcome is
// known. A second offer gets `RegistrationBusy` at once meanwhile, because the lock is taken before the claim.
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

/** How a claim ended, or that it did not. */
function outcome(work: Promise<unknown>): Promise<string> {
  return Promise.race([
    work.then(
      () => "claimed",
      (error: unknown) => (error instanceof RegistrationBusy ? "busy" : String(error)),
    ),
    new Promise<string>((resolve) => {
      setTimeout(() => {
        resolve("pending");
      }, 300);
    }),
  ]);
}

test.each([
  // It could still be stopped: nothing of it is stored, and the next one may try.
  ["never", "Error: left", "pending"],
  // Its commit is on the way: nobody else may register until the outcome is known.
  ["committing", "pending", "busy"],
] as const)(
  "the claim of an offer waits behind a held readwrite; an abort of the %s one leaves it: %s, the next one: %s",
  async (kind, after, next) => {
    const db = tab(freshFactory());
    // Control: without the hold the claim settles.
    const control = await acquireRegistration(db, { kind: "offer", origin });
    await control.end();

    stall = holdReadwrites(DB_NAME, kind);
    const abort = new AbortController();
    const claim = acquireRegistration(db, { kind: "offer", origin, signal: abort.signal });
    expect(await outcome(claim)).toBe("pending");
    abort.abort(new Error("left"));
    expect(await outcome(claim)).toBe(after);
    expect(stall.aborts).toBeGreaterThan(0);
    expect(await outcome(acquireRegistration(db, { kind: "offer", origin }))).toBe(next);
    db.close();
  },
);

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
