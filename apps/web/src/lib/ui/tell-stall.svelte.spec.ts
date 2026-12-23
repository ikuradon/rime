// t542: how often a waiting page asks a storage that does not answer (t544 replaces the connection of an ended question).
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, holdReadwrites, type TransactionStall } from "../storage/test-support.ts";
import { tellStall } from "./storage-stall.ts";

let stall: TransactionStall;
let factory: IDBFactory;

beforeEach(() => {
  factory = freshFactory();
  vi.stubGlobal("indexedDB", factory);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  stall = holdReadwrites("rime");
});
afterEach(() => {
  stall.restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The fake database works in turns of the real event loop, which the fake timers alone never give it. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- time and turns alternate
    await vi.advanceTimersByTimeAsync(Math.min(500, left));
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    for (let turn = 0; turn < 5; turn += 1) await immediate();
  }
}

function turn(state: DocumentVisibilityState): void {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

test("a storage without an answer is asked once in a minute, and the page says so all the time", async () => {
  const opened = vi.spyOn(factory, "open");
  const work = Promise.withResolvers<string>();
  const show = vi.fn<(stalled: boolean) => void>();
  const told = tellStall(work.promise, show);
  await pass(60_000);
  expect([stall.stalled, opened.mock.calls.length]).toEqual([1, 1]);
  expect(show.mock.calls).toEqual([[true]]);

  work.resolve("read");
  await expect(told).resolves.toBe("read");
  expect(show).toHaveBeenLastCalledWith(false);
  await pass(1000);
  expect(stall.aborts).toBe(1);
});

test("a hidden page withdraws its question, asks nothing, and asks again once it is back", async () => {
  const work = Promise.withResolvers<void>();
  const show = vi.fn<(stalled: boolean) => void>();
  void tellStall(work.promise, show);
  // Hidden before the question has timed out: that says nothing about the storage.
  await pass(5000);
  turn("hidden");
  await pass(30_000);
  expect([stall.stalled, stall.aborts]).toEqual([1, 1]);
  expect(show).not.toHaveBeenCalled();

  turn("visible");
  await pass(30_000);
  expect(stall.stalled).toBe(2);
  expect(show.mock.calls).toEqual([[true]]);
  work.resolve();
});
