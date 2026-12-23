import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { StorageStalledError } from "../storage/index.ts";
import { WAIT_CHECK_MS, whileAnswering } from "./storage-stall.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("a wait ends with the stall once the main database does not answer", async () => {
  const waiting = whileAnswering(new Promise<string>(() => {}), () => Promise.resolve(false));
  const ended = expect(waiting).rejects.toBeInstanceOf(StorageStalledError);
  await vi.advanceTimersByTimeAsync(WAIT_CHECK_MS);
  await ended;
});

test("a slow wait goes on while the main database answers", async () => {
  const work = Promise.withResolvers<string>();
  const answers = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const waiting = whileAnswering(work.promise, answers);
  await vi.advanceTimersByTimeAsync(WAIT_CHECK_MS * 3);
  expect(answers).toHaveBeenCalledTimes(3);
  work.resolve("done");
  await expect(waiting).resolves.toBe("done");
});
